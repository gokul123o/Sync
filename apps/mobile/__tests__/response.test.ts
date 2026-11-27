import {
  applyServerOccurrence,
  applyServerReminder,
  listItems,
  listOutbox,
  getItem,
} from '@/db/repo';
import type { Db } from '@/db/types';
import { ReminderService } from '@/domain/reminderService';
import { ACTION_COMPLETE, ACTION_SNOOZE } from '@/notifications/planner';
import {
  DEFAULT_ACTION,
  deterministicUuid,
  handleNotificationResponse,
  routeForOutcome,
  type ResponseLike,
} from '@/notifications/response';
import { Reconciler } from '@/notifications/reconciler';
import { FakePort, makeClock, makeDb, occSnap, reminderSnap, uid } from './helpers/env';

let db: Db;
let service: ReminderService;
const clock = makeClock();
let port: FakePort;
let reconciler: Reconciler;

beforeEach(async () => {
  db = await makeDb();
  port = new FakePort();
  reconciler = new Reconciler(db, port, clock);
  service = new ReminderService(db, clock, {
    afterLocalChange: () => void reconciler.request('local'),
  });
});

const deps = () => ({ db, service, now: clock.now, snoozeMinutes: async () => 10 });

function response(
  action: string,
  payload: Record<string, unknown>,
  date = clock.now(),
  identifier = 'occ:x',
): ResponseLike {
  return {
    actionIdentifier: action,
    notification: { date, request: { identifier, content: { data: payload } } },
  };
}

const payloadFor = (occurrenceId: string, reminderId: string, seriesId: string | null = null) => ({
  v: 1,
  occurrenceId,
  reminderId,
  seriesId,
  recurring: seriesId !== null,
  fireAt: clock.now(),
  fp: 'x',
});

async function oneTime() {
  const r = reminderSnap({ due_at: '2030-01-22T03:30:00Z', revision: 3 });
  await db.transaction((tx) => applyServerReminder(tx, r));
  await reconciler.request('seed');
  return r;
}

async function series() {
  const s = reminderSnap({
    recurrence: { rrule: 'FREQ=DAILY', exdates: [] },
    due_at: '2030-01-18T03:30:00Z',
  });
  s.series_id = s.id;
  await db.transaction((tx) => applyServerReminder(tx, s));
  const occs = [21, 22, 23].map((d) => occSnap(s.id, d, { override_revision: 0 }));
  for (const o of occs) await db.transaction((tx) => applyServerOccurrence(tx, o));
  await reconciler.request('seed');
  return { s, occs };
}

test('tap opens the correct reminder and occurrence', async () => {
  const r = await oneTime();
  const out = await handleNotificationResponse(
    response(DEFAULT_ACTION, payloadFor(r.id, r.id)),
    deps(),
  );
  expect(out).toEqual({ kind: 'open', reminderId: r.id, occurrenceId: r.id });
  expect(routeForOutcome(out as any)).toBe(`/reminder/${r.id}?occ=${r.id}`);
  expect(await listOutbox(db)).toHaveLength(0); // opening changes nothing
});

test('snooze on a one-time reminder queues a durable op, moves only its notification', async () => {
  const r = await oneTime();
  const out = await handleNotificationResponse(
    response(ACTION_SNOOZE, payloadFor(r.id, r.id)),
    deps(),
  );
  expect(out).toMatchObject({
    kind: 'snoozed',
    untilIso: new Date(clock.now() + 10 * 60_000).toISOString().replace('.000Z', 'Z'),
  });
  const [op] = await listOutbox(db);
  expect(op).toMatchObject({
    entity_type: 'reminder',
    entity_id: r.id,
    op_type: 'update',
    base_revision: 3,
    state: 'pending',
  });
  expect(op.data).toEqual({
    snoozed_until: new Date(clock.now() + 10 * 60_000).toISOString().replace('.000Z', 'Z'),
  });
  await reconciler.request('after');
  expect(new Date(port.scheduled.get(`occ:${r.id}`)!.fireAt).toISOString()).toBe(
    new Date(clock.now() + 10 * 60_000).toISOString(),
  );
});

test('snooze on a recurring occurrence targets exactly that occurrence and never the series', async () => {
  const { s, occs } = await series();
  const target = occs[1];
  const out = await handleNotificationResponse(
    response(ACTION_SNOOZE, payloadFor(target.occurrence_id, s.id, s.id)),
    deps(),
  );
  expect(out.kind).toBe('snoozed');
  const ops = await listOutbox(db);
  expect(ops).toHaveLength(1);
  expect(ops[0]).toMatchObject({
    entity_type: 'occurrence',
    entity_id: target.occurrence_id,
    base_revision: 0,
  });
  expect(ops[0].data).toMatchObject({ series_id: s.id, original_start: target.original_start });
  expect(ops[0].data).not.toHaveProperty('due_at');
  const items = await listItems(db, { status: 'active' });
  expect(items.filter((i) => i.snoozed_until).map((i) => i.occurrence_id)).toEqual([
    target.occurrence_id,
  ]);
  expect((await getItem(db, occs[0].occurrence_id))?.snoozed_until).toBeNull();
});

test('complete on an occurrence completes only that occurrence and removes its notification', async () => {
  const { s, occs } = await series();
  expect(port.scheduled.size).toBe(3);
  const out = await handleNotificationResponse(
    response(ACTION_COMPLETE, payloadFor(occs[0].occurrence_id, s.id, s.id)),
    deps(),
  );
  expect(out).toEqual({ kind: 'completed' });
  await reconciler.request('after');
  expect(port.scheduled.size).toBe(2);
  expect(port.scheduled.has(`occ:${occs[0].occurrence_id}`)).toBe(false);
  expect((await listOutbox(db))[0].data).toMatchObject({ status: 'completed' });
});

test('repeated delivery of the same action (double tap, replay on restart) creates exactly one operation', async () => {
  const r = await oneTime();
  const evt = response(ACTION_SNOOZE, payloadFor(r.id, r.id), 1234, `occ:${r.id}`);
  const results = [];
  for (let i = 0; i < 4; i++) {
    clock.advance(30_000); // the replays happen later: snooze target must not drift or duplicate
    results.push(await handleNotificationResponse(evt, deps()));
  }
  expect(results[0].kind).toBe('snoozed');
  expect(results.slice(1).every((x) => x.kind === 'ignored')).toBe(true);
  expect(await listOutbox(db)).toHaveLength(1);
});

test('even if the action log is lost, the deterministic op id collapses the duplicate', async () => {
  const r = await oneTime();
  const evt = response(ACTION_COMPLETE, payloadFor(r.id, r.id), 99, `occ:${r.id}`);
  await handleNotificationResponse(evt, deps());
  await db.run('DELETE FROM action_log');
  const [item] = await listItems(db, { status: 'completed' });
  // The item is now completed locally, so a replay is a no-op rather than a second operation.
  const again = await handleNotificationResponse(evt, deps());
  expect(['ignored', 'completed']).toContain(again.kind);
  expect(item).toBeDefined();
  expect(await listOutbox(db)).toHaveLength(1);
});

test('dismissing (or an unknown action) never completes anything', async () => {
  const r = await oneTime();
  const out = await handleNotificationResponse(
    response('expo.modules.notifications.actions.DISMISS', payloadFor(r.id, r.id)),
    deps(),
  );
  expect(out.kind).toBe('ignored');
  expect(await listOutbox(db)).toHaveLength(0);
  expect((await listItems(db, {}))[0].status).toBe('active');
});

test('malformed or forged payloads are ignored before any navigation or mutation', async () => {
  const r = await oneTime();
  const bad = [
    {},
    { v: 2 },
    payloadFor('not-a-uuid', r.id),
    { ...payloadFor(r.id, r.id), reminderId: '../../etc/passwd' },
    { ...payloadFor(r.id, r.id), recurring: 'yes' },
  ];
  for (const p of bad)
    expect(
      (await handleNotificationResponse(response(DEFAULT_ACTION, p as any), deps())).kind,
    ).toBe('ignored');
  expect(
    (
      await handleNotificationResponse(
        {
          actionIdentifier: ACTION_SNOOZE,
          notification: { date: 1, request: { identifier: 'x', content: { data: null } } },
        },
        deps(),
      )
    ).kind,
  ).toBe('ignored');
});

test('stale notification for a reminder that no longer exists, or a mismatched reminder id, is ignored', async () => {
  const gone = await handleNotificationResponse(
    response(ACTION_COMPLETE, payloadFor(uid(), uid())),
    deps(),
  );
  expect(gone).toEqual({ kind: 'ignored', reason: 'stale_notification' });
  const r = await oneTime();
  const mismatch = await handleNotificationResponse(
    response(ACTION_COMPLETE, payloadFor(r.id, uid())),
    deps(),
  );
  expect(mismatch.kind).toBe('ignored');
  expect(await listOutbox(db)).toHaveLength(0);
});

test('actions work offline: the op is durable before the UI is told it succeeded', async () => {
  const r = await oneTime();
  const out = await handleNotificationResponse(
    response(ACTION_COMPLETE, payloadFor(r.id, r.id)),
    deps(),
  );
  expect(out.kind).toBe('completed');
  const [op] = await listOutbox(db); // already in SQLite when the handler returned
  expect(op.state).toBe('pending');
  expect((await getItem(db, r.id))?.pending).toBe(true); // UI can show "waiting to sync"
});

test('deterministicUuid is stable, uuid-shaped and input-sensitive', () => {
  const a = deterministicUuid('x|snooze|1');
  expect(a).toBe(deterministicUuid('x|snooze|1'));
  expect(a).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-8[0-9a-f]{3}-[0-9a-f]{12}$/);
  expect(a).not.toBe(deterministicUuid('x|snooze|2'));
});
