import type { ApiOccurrence, ApiReminder } from '@/api/types';
import {
  applyServerReminder,
  replaceOccurrenceWindow,
  setKv,
  getKv,
  listItems,
  applyServerOccurrence,
} from '@/db/repo';
import type { Db } from '@/db/types';
import { ReminderService } from '@/domain/reminderService';
import {
  planNotifications,
  diffSchedule,
  notificationId,
  CHANNEL_SILENT,
} from '@/notifications/planner';
import { Reconciler } from '@/notifications/reconciler';
import { updateSettings } from '@/settings';
import { FakePort, T0, makeClock, makeDb, occSnap, reminderSnap, uid } from './helpers/env';

let db: Db;
let port: FakePort;
let clock = makeClock();
let service: ReminderService;
let reconciler: Reconciler;
let changes = 0;

beforeEach(async () => {
  db = await makeDb();
  port = new FakePort();
  clock = makeClock();
  changes = 0;
  service = new ReminderService(db, clock, { afterLocalChange: () => void changes++ });
  reconciler = new Reconciler(db, port, clock);
});

const server = (snap: ApiReminder) => db.transaction((tx) => applyServerReminder(tx, snap));
const feed = (items: ApiOccurrence[]) =>
  db.transaction((tx) =>
    replaceOccurrenceWindow(tx, items, '2030-01-19T00:00:00Z', '2030-02-20T00:00:00Z'),
  );

async function seedSeries(days: number[], over: Partial<ApiReminder> = {}) {
  const series = reminderSnap({
    title: 'Water plants',
    due_at: '2030-01-18T03:30:00Z',
    recurrence: { rrule: 'FREQ=DAILY', exdates: [] },
    series_id: 'self',
    ...over,
  });
  series.series_id = series.id;
  await server(series);
  const occs = days.map((d) => occSnap(series.id, d));
  await feed(occs);
  return { series, occs };
}

describe('planner (pure)', () => {
  const base = { nowMs: T0, horizonDays: 14, maxScheduled: 60, privacy: false, soundEnabled: true };
  const item = (over = {}) => ({
    occurrence_id: uid(),
    reminder_id: uid(),
    series_id: null,
    recurring: false,
    original_start: '',
    timezone: 'UTC',
    all_day: false,
    scheduled_at: '2030-01-22T09:00:00Z',
    effective_at: '2030-01-22T09:00:00Z',
    overdue_at: '2030-01-22T09:00:00Z',
    snoozed_until: null,
    status: 'active' as const,
    completed_at: null,
    title: 'T',
    description: '',
    category: '',
    priority: 1,
    kind: 'reminder' as const,
    details: {} as Record<string, unknown>,
    enabled: true,
    base_revision: 1,
    reminder_revision: 1,
    pending: false,
    ...over,
  });

  test('includes only active items inside (now, now+horizon], soonest first, capped', () => {
    const items = [
      item({ effective_at: '2030-01-19T00:00:00Z' }), // past
      item({ effective_at: '2030-01-20T12:00:02Z' }), // inside min lead
      item({ effective_at: '2030-01-25T00:00:00Z' }),
      item({ effective_at: '2030-01-22T00:00:00Z' }),
      item({ effective_at: '2030-03-01T00:00:00Z' }), // beyond horizon
      item({ effective_at: '2030-01-23T00:00:00Z', status: 'skipped' }),
      item({ effective_at: '2030-01-24T00:00:00Z', status: 'completed' }),
    ];
    const out = planNotifications({ ...base, items });
    expect(out.map((o) => new Date(o.fireAt).toISOString())).toEqual([
      '2030-01-22T00:00:00.000Z',
      '2030-01-25T00:00:00.000Z',
    ]);
    expect(planNotifications({ ...base, items, maxScheduled: 1 })).toHaveLength(1);
  });

  test('identifier is derived from the occurrence id; duplicates in input collapse', () => {
    const a = item();
    const out = planNotifications({ ...base, items: [a, { ...a }] });
    expect(out).toHaveLength(1);
    expect(out[0].identifier).toBe(notificationId(a.occurrence_id));
  });

  test('privacy mode hides title and description; sound off uses the silent channel', () => {
    const out = planNotifications({
      ...base,
      items: [item({ title: 'Secret meds', description: 'private' })],
      privacy: true,
      soundEnabled: false,
    });
    expect(JSON.stringify(out[0])).not.toMatch(/Secret|private/);
    expect(out[0].channelId).toBe(CHANNEL_SILENT);
  });

  test('diff: never touches foreign notifications; replaced identifiers are re-scheduled once', () => {
    const d = planNotifications({ ...base, items: [item()] });
    const diff = diffSchedule(d, [
      { identifier: 'someone-else', fingerprint: null },
      { identifier: d[0].identifier, fingerprint: 'old' },
      { identifier: 'occ:gone', fingerprint: 'x' },
    ]);
    expect(diff.toCancel).toEqual(['occ:gone']);
    expect(diff.toSchedule).toHaveLength(1);
  });
});

describe('reconciler', () => {
  test('schedules a one-time reminder at its due time', async () => {
    const r = reminderSnap({ due_at: '2030-01-22T03:30:00Z', title: 'Pay rent' });
    await server(r);
    const res = await reconciler.request('test');
    expect(res.errors).toEqual([]);
    expect(port.ids()).toEqual([`occ:${r.id}`]);
    const n = port.scheduled.get(`occ:${r.id}`)!;
    expect(new Date(n.fireAt).toISOString()).toBe('2030-01-22T03:30:00.000Z');
    expect(n.title).toBe('Pay rent');
    expect(n.data).toMatchObject({ reminderId: r.id, occurrenceId: r.id, recurring: false });
    expect(await getKv(db, 'sched_count')).toBe('1');
  });

  test('re-running reconciliation is idempotent: no duplicates and no redundant OS calls', async () => {
    await server(reminderSnap());
    await reconciler.request('a');
    const calls = port.scheduleCalls;
    for (let i = 0; i < 3; i++) await reconciler.request('again');
    expect(port.scheduleCalls).toBe(calls);
    expect(port.cancelCalls).toBe(0);
    expect(port.scheduled.size).toBe(1);
  });

  test('concurrent requests coalesce instead of racing', async () => {
    await server(reminderSnap());
    await Promise.all(Array.from({ length: 8 }, (_, i) => reconciler.request(`c${i}`)));
    expect(port.scheduled.size).toBe(1);
    expect(port.scheduleCalls).toBe(1);
  });

  test('rescheduling updates the SAME notification (replace, not add)', async () => {
    const r = reminderSnap({ due_at: '2030-01-22T03:30:00Z' });
    await server(r);
    await reconciler.request('a');
    await service.reschedule(r.id, { due_at: '2030-01-23T10:00:00Z' });
    await reconciler.request('b');
    expect(port.scheduled.size).toBe(1);
    expect(new Date(port.scheduled.get(`occ:${r.id}`)!.fireAt).toISOString()).toBe(
      '2030-01-23T10:00:00.000Z',
    );
  });

  test('deleting cancels the notification immediately, before any sync', async () => {
    const r = reminderSnap();
    await server(r);
    await reconciler.request('a');
    await service.remove(r.id);
    await reconciler.request('b');
    expect(port.scheduled.size).toBe(0);
  });

  test('completing offline cancels; reopening schedules again', async () => {
    const r = reminderSnap();
    await server(r);
    await reconciler.request('a');
    const [item] = await listItems(db, {});
    await service.complete(item);
    await reconciler.request('b');
    expect(port.scheduled.size).toBe(0);
    const [done] = await listItems(db, { status: 'completed' });
    await service.reopen(done);
    await reconciler.request('c');
    expect(port.scheduled.size).toBe(1);
  });

  test('snoozing a one-time reminder moves its notification to the snooze time', async () => {
    const r = reminderSnap({ due_at: '2030-01-22T03:30:00Z' });
    await server(r);
    await reconciler.request('a');
    const [item] = await listItems(db, {});
    await service.snooze(item, '2030-01-21T08:00:00Z');
    await reconciler.request('b');
    expect(new Date(port.scheduled.get(`occ:${r.id}`)!.fireAt).toISOString()).toBe(
      '2030-01-21T08:00:00.000Z',
    );
  });

  test('recurring series: each upcoming occurrence gets its own stable notification', async () => {
    const { occs } = await seedSeries([21, 22, 23, 24]);
    await reconciler.request('a');
    expect(port.ids()).toEqual(occs.map((o) => `occ:${o.occurrence_id}`).sort());
    const before = [...port.scheduled.values()].map((n) => n.fireAt).sort();
    await reconciler.request('again');
    expect([...port.scheduled.values()].map((n) => n.fireAt).sort()).toEqual(before);
  });

  test('skipping one occurrence cancels only that notification', async () => {
    const { occs } = await seedSeries([21, 22, 23]);
    await reconciler.request('a');
    const items = await listItems(db, { status: 'active' });
    const target = items.find((i) => i.occurrence_id === occs[1].occurrence_id)!;
    await service.skip(target);
    await reconciler.request('b');
    expect(port.ids()).toEqual([occs[0], occs[2]].map((o) => `occ:${o.occurrence_id}`).sort());
  });

  test('completing one occurrence cancels only that notification and not future ones', async () => {
    const { occs } = await seedSeries([21, 22, 23]);
    await reconciler.request('a');
    const items = await listItems(db, { status: 'active' });
    await service.complete(items.find((i) => i.occurrence_id === occs[0].occurrence_id)!);
    await reconciler.request('b');
    expect(port.scheduled.size).toBe(2);
    expect(port.scheduled.has(`occ:${occs[0].occurrence_id}`)).toBe(false);
  });

  test('snoozing one occurrence moves only that notification; the rest of the series is untouched', async () => {
    const { occs } = await seedSeries([21, 22, 23]);
    await reconciler.request('a');
    const items = await listItems(db, { status: 'active' });
    await service.snooze(
      items.find((i) => i.occurrence_id === occs[1].occurrence_id)!,
      '2030-01-22T20:00:00Z',
    );
    await reconciler.request('b');
    expect(new Date(port.scheduled.get(`occ:${occs[1].occurrence_id}`)!.fireAt).toISOString()).toBe(
      '2030-01-22T20:00:00.000Z',
    );
    expect(new Date(port.scheduled.get(`occ:${occs[0].occurrence_id}`)!.fireAt).toISOString()).toBe(
      '2030-01-21T03:30:00.000Z',
    );
    expect(new Date(port.scheduled.get(`occ:${occs[2].occurrence_id}`)!.fireAt).toISOString()).toBe(
      '2030-01-23T03:30:00.000Z',
    );
  });

  test('a changed recurrence rule invalidates old occurrence notifications until the new ones are fetched', async () => {
    const { series, occs } = await seedSeries([21, 22, 23]);
    await reconciler.request('a');
    expect(port.scheduled.size).toBe(3);
    // Another device changed the rule: the pulled series snapshot has a new rrule.
    await server({ ...series, revision: 2, recurrence: { rrule: 'FREQ=WEEKLY', exdates: [] } });
    expect(await getKv(db, 'occ_refresh_needed')).toBe('1');
    await reconciler.request('after-pull');
    expect(port.scheduled.size).toBe(0); // old occurrences are no longer trusted
    // The backend feed (authoritative expansion) arrives:
    const fresh = occSnap(series.id, 27, { series_revision: 2 });
    await feed([fresh]);
    await reconciler.request('after-refresh');
    expect(port.ids()).toEqual([`occ:${fresh.occurrence_id}`]);
    expect(occs.length).toBe(3);
  });

  test('another device edits a reminder: Android reschedules; another device deletes: Android cancels', async () => {
    const r = reminderSnap({ due_at: '2030-01-22T03:30:00Z' });
    await server(r);
    await reconciler.request('a');
    await server({ ...r, revision: 2, due_at: '2030-01-24T05:00:00Z', title: 'Edited elsewhere' });
    await reconciler.request('b');
    const n = port.scheduled.get(`occ:${r.id}`)!;
    expect(new Date(n.fireAt).toISOString()).toBe('2030-01-24T05:00:00.000Z');
    expect(n.title).toBe('Edited elsewhere');
    await server({ ...r, revision: 3, deleted_at: '2030-01-20T12:00:00Z' });
    await reconciler.request('c');
    expect(port.scheduled.size).toBe(0);
  });

  test('permission denied: nothing scheduled, the failure is reported; granting later recovers', async () => {
    await server(reminderSnap());
    port.permission = { status: 'denied', canAskAgain: false };
    const res = await reconciler.request('a');
    expect(res.permission).toBe('denied');
    expect(res.errors[0]).toMatch(/permission/i);
    expect(port.scheduleCalls).toBe(0);
    expect(await getKv(db, 'perm_status')).toBe('denied');
    expect(await getKv(db, 'last_sched_error')).toMatch(/permission/i);
    port.permission = { status: 'granted', canAskAgain: true };
    const ok = await reconciler.request('b');
    expect(ok.errors).toEqual([]);
    expect(port.scheduled.size).toBe(1);
    expect(await getKv(db, 'last_sched_error')).toBeNull();
  });

  test('scheduling failure is recorded, does not throw, and the next run retries', async () => {
    await server(reminderSnap());
    port.failSchedule = true;
    const res = await reconciler.request('a');
    expect(res.errors[0]).toMatch(/schedule failed/);
    expect(await getKv(db, 'last_sched_error')).toMatch(/schedule failed/);
    port.failSchedule = false;
    await reconciler.request('b');
    expect(port.scheduled.size).toBe(1);
  });

  test('stale metadata: SQLite says scheduled but the OS lost it (e.g. force-stop/clear) -> rescheduled', async () => {
    const r = reminderSnap();
    await server(r);
    await reconciler.request('a');
    expect((await db.all('SELECT * FROM notif_map')).length).toBe(1);
    port.scheduled.clear(); // OS forgot, notif_map still claims it exists
    await reconciler.request('b');
    expect(port.scheduled.has(`occ:${r.id}`)).toBe(true);
  });

  test('stale metadata the other way: an orphan native notification of ours is cancelled, foreign ones are not', async () => {
    await server(reminderSnap());
    port.addForeign('occ:orphaned-id');
    port.addForeign('other-app-notification');
    await reconciler.request('a');
    expect(port.scheduled.has('occ:orphaned-id')).toBe(false);
    expect(port.scheduled.has('other-app-notification')).toBe(true);
  });

  test('scheduling is bounded by horizon and cap, and advances as time moves', async () => {
    const days = Array.from({ length: 28 }, (_, i) => i + 21);
    const { occs } = await seedSeries(days.filter((d) => d <= 31));
    await updateSettings(db, { horizonDays: 7, maxScheduled: 4 });
    await reconciler.request('a');
    expect(port.scheduled.size).toBe(4);
    await updateSettings(db, { maxScheduled: 60 });
    await reconciler.request('b');
    expect(port.scheduled.size).toBe(7); // Jan 21..27 inside 7 days of Jan 20 12:00Z
    clock.set(Date.parse('2030-01-25T12:00:00Z'));
    await reconciler.request('later');
    const fire = [...port.scheduled.values()]
      .map((n) => new Date(n.fireAt).toISOString().slice(0, 10))
      .sort();
    expect(fire[0]).toBe('2030-01-26');
    expect(occs.length).toBeGreaterThan(7);
  });

  test('toggling privacy changes already scheduled content', async () => {
    await server(reminderSnap({ title: 'Secret' }));
    await reconciler.request('a');
    await updateSettings(db, { privacyMode: true });
    await reconciler.request('b');
    expect(JSON.stringify([...port.scheduled.values()])).not.toContain('Secret');
    expect(port.scheduled.size).toBe(1);
  });

  test('overdue items are not re-notified', async () => {
    await server(reminderSnap({ due_at: '2030-01-19T03:30:00Z' }));
    await reconciler.request('a');
    expect(port.scheduled.size).toBe(0);
  });

  test('pending offline changes are folded into the plan (rebuild from local state, not from stale rows)', async () => {
    const r = reminderSnap({ due_at: '2030-01-22T03:30:00Z' });
    await server(r);
    await service.reschedule(r.id, { due_at: '2030-01-25T07:00:00Z' }); // queued, not synced
    await setKv(db, 'cursor', '0'); // irrelevant to scheduling
    await reconciler.request('a');
    expect(new Date(port.scheduled.get(`occ:${r.id}`)!.fireAt).toISOString()).toBe(
      '2030-01-25T07:00:00.000Z',
    );
    expect(changes).toBeGreaterThan(0);
  });

  test('a snapshot older than local knowledge never regresses the schedule', async () => {
    const { occs } = await seedSeries([21]);
    const newer = {
      ...occs[0],
      snoozed_until: '2030-01-21T09:00:00Z',
      effective_at: '2030-01-21T09:00:00Z',
      override_revision: 2,
      revision: 2,
    };
    await db.transaction((tx) => applyServerOccurrence(tx, newer));
    await db.transaction((tx) =>
      applyServerOccurrence(tx, { ...occs[0], override_revision: 1, revision: 1 }),
    );
    await reconciler.request('a');
    expect(new Date([...port.scheduled.values()][0].fireAt).toISOString()).toBe(
      '2030-01-21T09:00:00.000Z',
    );
  });
});
