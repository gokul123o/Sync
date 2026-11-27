import { ApiError, createHttp, NetworkError, SessionExpiredError } from '@/api/http';
import type { PullResponse, PushResponse, PushResult } from '@/api/types';
import { applyServerReminder, getKv, getReminder, listItems, listOutbox, setKv } from '@/db/repo';
import type { Db } from '@/db/types';
import { ReminderService } from '@/domain/reminderService';
import { SyncEngine } from '@/sync/engine';
import { retryNow } from '@/sync/outbox';
import { makeClock, makeDb, occSnap, reminderSnap, uid } from './helpers/env';

type Handler = (
  url: URL,
  init: { method: string; body: unknown },
) => { status?: number; body?: unknown } | 'offline';

function harness(db: Db, handler: Handler, clock = makeClock()) {
  const requests: { path: string; method: string; body: any }[] = [];
  const fetchImpl = (async (input: string, init: RequestInit) => {
    const url = new URL(input);
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    requests.push({ path: url.pathname + url.search, method: String(init.method), body });
    const out = handler(url, { method: String(init.method), body });
    if (out === 'offline') throw new TypeError('Network request failed');
    const status = out.status ?? 200;
    return new Response(status === 204 ? null : JSON.stringify(out.body ?? {}), {
      status,
      headers: { 'Content-Type': 'application/json' },
    });
  }) as unknown as typeof fetch;
  const http = createHttp({
    baseUrl: 'http://x',
    fetchImpl,
    getAccessToken: async () => 't',
    refreshAccessToken: async () => 't',
  });
  let reconciles = 0;
  const engine = new SyncEngine({
    db,
    http,
    getDeviceId: async () => 'dev-1',
    clock,
    onDataChanged: () => undefined,
    reconcile: async () => void reconciles++,
  });
  const service = new ReminderService(db, clock, { afterLocalChange: () => undefined });
  return { engine, service, requests, clock, reconciles: () => reconciles };
}

const emptyPull = (cursor = 0): PullResponse => ({
  changes: [],
  next_cursor: cursor,
  has_more: false,
  server_cursor: cursor,
});
const applied = (index: number, entity: any, revision = entity.revision): PushResult => ({
  index,
  op_id: null,
  entity_id: entity.id,
  status: 'applied',
  revision,
  change_seq: 1,
  entity,
  auto_merged: false,
  error: null,
  conflict: null,
});

let db: Db;
beforeEach(async () => {
  db = await makeDb();
});

test('offline create is queued durably, then pushed and confirmed when connectivity returns', async () => {
  let online = false;
  let pushedBody: any;
  const h = harness(db, (url, init) => {
    if (!online) return 'offline';
    if (url.pathname.endsWith('/sync/push/')) {
      pushedBody = init.body;
      const op = (init.body as any).operations[0];
      const snap = reminderSnap({ id: op.entity_id, title: op.data.title, revision: 1 });
      return { body: { results: [applied(0, snap)], server_cursor: 1 } as PushResponse };
    }
    if (url.pathname.endsWith('/sync/pull/')) return { body: emptyPull(1) };
    return { body: {} };
  });
  const id = await h.service.create({
    title: 'Buy milk',
    due_at: '2030-01-22T03:30:00Z',
    timezone: 'UTC',
  });
  // Persisted and visible locally before any network:
  expect((await getReminder(db, id))?.local_only).toBe(true);
  expect(await listOutbox(db)).toHaveLength(1);

  const off = await h.engine.syncNow('offline');
  expect(off.ok).toBe(false);
  expect(await listOutbox(db)).toHaveLength(1); // not lost
  const first = (await listOutbox(db))[0];
  expect(first.attempts).toBe(1);

  online = true;
  await retryNow(db);
  const res = await h.engine.syncNow('back-online');
  expect(res.ok).toBe(true);
  expect(pushedBody.operations[0]).toMatchObject({
    op_id: first.op_id,
    idempotency_key: first.idempotency_key,
    type: 'create',
    entity_id: id,
  });
  expect(await listOutbox(db)).toHaveLength(0);
  const row = await getReminder(db, id);
  expect(row).toMatchObject({ local_only: false, revision: 1, title: 'Buy milk' });
  expect(await getKv(db, 'last_sync_error')).toBeNull();
  expect(await getKv(db, 'last_sync_at')).not.toBeNull();
  expect(h.reconciles()).toBeGreaterThanOrEqual(2);
});

test('retries reuse the identical operation id and idempotency key', async () => {
  const seen: string[] = [];
  let fail = 2;
  const h = harness(db, (url, init) => {
    if (url.pathname.endsWith('/sync/push/')) {
      const op = (init.body as any).operations[0];
      seen.push(`${op.op_id}|${op.idempotency_key}`);
      if (fail-- > 0)
        return { status: 503, body: { error: { code: 'unavailable', message: 'down' } } };
      return {
        body: { results: [applied(0, reminderSnap({ id: op.entity_id }))], server_cursor: 1 },
      };
    }
    return { body: emptyPull(1) };
  });
  await h.service.create({ title: 'x', due_at: '2030-01-22T03:30:00Z', timezone: 'UTC' });
  for (let i = 0; i < 3; i++) {
    h.clock.advance(20 * 60_000);
    await h.engine.syncNow(`try${i}`);
  }
  expect(seen).toHaveLength(3);
  expect(new Set(seen).size).toBe(1);
  expect(await listOutbox(db)).toHaveLength(0);
});

test('5xx and 429 keep ops with backoff; Retry-After is honoured', async () => {
  const h = harness(db, (url) =>
    url.pathname.endsWith('/sync/push/')
      ? {
          status: 429,
          body: {
            error: { code: 'throttled', message: 'slow down', details: { retry_after: 300 } },
          },
        }
      : { body: emptyPull() },
  );
  await h.service.create({ title: 'x', due_at: '2030-01-22T03:30:00Z', timezone: 'UTC' });
  const out = await h.engine.syncNow('t');
  expect(out.ok).toBe(false);
  const [op] = await listOutbox(db);
  expect(op.next_attempt_at - h.clock.now()).toBeGreaterThanOrEqual(300_000);
  expect(op.state).toBe('pending');
});

test('revision conflict: server version wins locally, the user change stays queued as a visible conflict', async () => {
  const r = reminderSnap({ title: 'Original', revision: 1 });
  const serverVersion = { ...r, title: 'Changed on laptop', revision: 2 };
  const h = harness(db, (url, init) => {
    if (url.pathname.endsWith('/sync/push/')) {
      const op = (init.body as any).operations[0];
      expect(op.base_revision).toBe(1);
      return {
        body: {
          results: [
            {
              index: 0,
              op_id: op.op_id,
              entity_id: r.id,
              status: 'conflict',
              revision: 2,
              change_seq: null,
              entity: null,
              auto_merged: false,
              error: null,
              conflict: {
                reason: 'stale_revision',
                base_revision: 1,
                server_revision: 2,
                conflicting_fields: ['title'],
                server_entity: serverVersion,
              },
            },
          ],
          server_cursor: 2,
        },
      };
    }
    return { body: emptyPull(2) };
  });
  await db.transaction((tx) => applyServerReminder(tx, r));
  await h.service.update(r.id, { title: 'Mine' });
  expect((await getReminder(db, r.id))?.title).toBe('Mine'); // optimistic
  await h.engine.syncNow('t');
  const row = await getReminder(db, r.id);
  expect(row).toMatchObject({ title: 'Changed on laptop', revision: 2 }); // authoritative
  const [op] = await listOutbox(db);
  expect(op).toMatchObject({ state: 'conflict', data: { title: 'Mine' } });
  expect(op.conflict).toMatchObject({ server_revision: 2, conflicting_fields: ['title'] });
});

test('a rejected operation stays visible with the server reason and the optimistic change is rolled back', async () => {
  const r = reminderSnap({ revision: 1 });
  const h = harness(db, (url, init) =>
    url.pathname.endsWith('/sync/push/')
      ? {
          body: {
            results: [
              {
                index: 0,
                op_id: (init.body as any).operations[0].op_id,
                entity_id: r.id,
                status: 'rejected',
                revision: null,
                change_seq: null,
                entity: null,
                auto_merged: false,
                error: {
                  code: 'validation_error',
                  message: 'Invalid entity data.',
                  fields: { title: ['blank'] },
                  retryable: false,
                },
                conflict: null,
              },
            ],
            server_cursor: 1,
          },
        }
      : { body: emptyPull(1) },
  );
  await db.transaction((tx) => applyServerReminder(tx, r));
  await h.service.update(r.id, { title: 'Bad' });
  await h.engine.syncNow('t');
  const [op] = await listOutbox(db);
  expect(op).toMatchObject({ state: 'rejected' });
  expect(op.last_error).toContain('validation_error');
  expect((await getReminder(db, r.id))?.title).toBe(r.title); // back to server truth
});

test('request-level 400 does not drop operations: they become visible rejections', async () => {
  const h = harness(db, (url) =>
    url.pathname.endsWith('/sync/push/')
      ? { status: 400, body: { error: { code: 'validation_error', message: 'bad envelope' } } }
      : { body: emptyPull() },
  );
  await h.service.create({ title: 'x', due_at: '2030-01-22T03:30:00Z', timezone: 'UTC' });
  await h.engine.syncNow('t');
  const rows = await listOutbox(db);
  expect(rows).toHaveLength(1);
  expect(rows[0].state).toBe('rejected');
});

test('pull applies other devices changes page by page, persists the cursor and acks', async () => {
  const a = reminderSnap({ title: 'A' });
  const b = reminderSnap({ title: 'B' });
  const pages: PullResponse[] = [
    {
      changes: [
        {
          seq: 1,
          entity_type: 'reminder',
          entity_id: a.id,
          operation: 'create',
          revision: 1,
          changed_at: '',
          origin_device_id: 'other',
          entity: a,
        },
      ],
      next_cursor: 1,
      has_more: true,
      server_cursor: 2,
    },
    {
      changes: [
        {
          seq: 2,
          entity_type: 'reminder',
          entity_id: b.id,
          operation: 'create',
          revision: 1,
          changed_at: '',
          origin_device_id: 'other',
          entity: b,
        },
      ],
      next_cursor: 2,
      has_more: false,
      server_cursor: 2,
    },
  ];
  const cursors: string[] = [];
  const h = harness(db, (url) => {
    if (url.pathname.endsWith('/sync/pull/')) {
      cursors.push(url.searchParams.get('cursor')!);
      return { body: pages.shift()! };
    }
    return { body: {} };
  });
  const out = await h.engine.syncNow('t');
  expect(out).toMatchObject({ ok: true, pulled: 2 });
  expect(cursors).toEqual(['0', '1']);
  expect(await getKv(db, 'cursor')).toBe('2');
  expect((await listItems(db, {})).map((i) => i.title).sort()).toEqual(['A', 'B']);
  expect(h.requests.some((r) => r.path.endsWith('/sync/ack/') && r.body.cursor === 2)).toBe(true);
});

test('a tombstone from another device removes the reminder locally', async () => {
  const r = reminderSnap();
  await db.transaction((tx) => applyServerReminder(tx, r));
  const h = harness(db, (url) =>
    url.pathname.endsWith('/sync/pull/')
      ? {
          body: {
            changes: [
              {
                seq: 5,
                entity_type: 'reminder',
                entity_id: r.id,
                operation: 'delete',
                revision: 2,
                changed_at: '',
                origin_device_id: 'x',
                entity: { ...r, revision: 2, deleted_at: '2030-01-20T00:00:00Z' },
              },
            ],
            next_cursor: 5,
            has_more: false,
            server_cursor: 5,
          },
        }
      : { body: {} },
  );
  await h.engine.syncNow('t');
  expect(await getReminder(db, r.id)).toBeUndefined();
});

test('cursor_expired (410): mirror is reset and refetched from 0, pending operations survive', async () => {
  const server = reminderSnap({ title: 'From server' });
  let calls = 0;
  const seenCursors: string[] = [];
  const h = harness(db, (url) => {
    if (url.pathname.endsWith('/sync/pull/')) {
      seenCursors.push(url.searchParams.get('cursor')!);
      if (calls++ === 0)
        return {
          status: 410,
          body: {
            error: { code: 'cursor_expired', message: 'old', details: { compacted_through: 9 } },
          },
        };
      return {
        body: {
          changes: [
            {
              seq: 10,
              entity_type: 'reminder',
              entity_id: server.id,
              operation: 'create',
              revision: 1,
              changed_at: '',
              origin_device: null,
              origin_device_id: null,
              entity: server,
            },
          ],
          next_cursor: 10,
          has_more: false,
          server_cursor: 10,
        },
      };
    }
    return { body: {} };
  });
  await setKv(db, 'cursor', '3');
  const stale = reminderSnap({ title: 'Stale mirror row' });
  await db.transaction((tx) => applyServerReminder(tx, stale));
  const localId = await h.service.create({
    title: 'Offline local',
    due_at: '2030-01-22T03:30:00Z',
    timezone: 'UTC',
  });
  await db.run('UPDATE outbox SET next_attempt_at = ?', [h.clock.now() + 3_600_000]); // backing off: only the pull runs
  const out = await h.engine.syncNow('t');
  expect(out.ok).toBe(true);
  expect(seenCursors).toEqual(['3', '0']); // expired cursor, then full resync from zero
  expect(await getKv(db, 'cursor')).toBe('10');
  expect(await getReminder(db, stale.id)).toBeUndefined(); // mirror was rebuilt from the server
  expect((await getReminder(db, server.id))?.title).toBe('From server');
  expect((await getReminder(db, localId))?.title).toBe('Offline local'); // restored from its pending create
  expect(await listOutbox(db)).toHaveLength(1); // the queue was never touched
});

test('expired session aborts the round without touching the queue', async () => {
  const fetchImpl = (async () => new Response('{}', { status: 401 })) as unknown as typeof fetch;
  const http = createHttp({
    baseUrl: 'http://x',
    fetchImpl,
    getAccessToken: async () => 't',
    refreshAccessToken: async () => {
      throw new SessionExpiredError();
    },
  });
  const engine = new SyncEngine({
    db,
    http,
    getDeviceId: async () => 'd',
    clock: makeClock(),
    onDataChanged: () => undefined,
    reconcile: async () => undefined,
  });
  const service = new ReminderService(db, makeClock(), { afterLocalChange: () => undefined });
  await service.create({ title: 'x', due_at: '2030-01-22T03:30:00Z', timezone: 'UTC' });
  const out = await engine.syncNow('t');
  expect(out).toMatchObject({ ok: false, sessionExpired: true });
  const [op] = await listOutbox(db);
  expect(op).toMatchObject({ state: 'pending', attempts: 0 }); // not blamed on the op
});

test('revoked device stops syncing and says so', async () => {
  const h = harness(db, () => ({
    status: 403,
    body: { error: { code: 'device_revoked', message: 'This device has been revoked.' } },
  }));
  await h.service.create({ title: 'x', due_at: '2030-01-22T03:30:00Z', timezone: 'UTC' });
  const out = await h.engine.syncNow('t');
  expect(out.ok).toBe(false);
  expect(await getKv(db, 'device_revoked')).toBe('1');
  const again = await h.engine.syncNow('t2');
  expect(again.error).toMatch(/revoked/i);
  expect(await listOutbox(db)).toHaveLength(1);
});

test('chained offline edits send one op per round with the revision returned by the previous one', async () => {
  const r = reminderSnap({ revision: 1 });
  const bases: (number | undefined)[] = [];
  let rev = 1;
  const h = harness(db, (url, init) => {
    if (url.pathname.endsWith('/sync/push/')) {
      const op = (init.body as any).operations[0];
      bases.push(op.base_revision);
      rev++;
      return {
        body: {
          results: [applied(0, { ...r, revision: rev, title: op.data.title ?? r.title })],
          server_cursor: rev,
        },
      };
    }
    return { body: emptyPull(rev) };
  });
  await db.transaction((tx) => applyServerReminder(tx, r));
  await h.service.update(r.id, { title: 'one' });
  await db.run('UPDATE outbox SET attempts = 1'); // pretend the first op was already attempted (response lost)
  await h.service.update(r.id, { priority: 3 });
  await h.engine.syncNow('t');
  expect(bases).toEqual([1, 2]);
  expect(await listOutbox(db)).toHaveLength(0);
});

test('occurrence cache is refreshed from the backend feed (not computed locally) and replaced per window', async () => {
  const series = {
    ...reminderSnap({
      due_at: '2030-01-18T03:30:00Z',
      recurrence: { rrule: 'FREQ=DAILY', exdates: [] },
    }),
  };
  series.series_id = series.id;
  const occs = [21, 22].map((d) => occSnap(series.id, d));
  const h = harness(db, (url) => {
    if (url.pathname.endsWith('/sync/pull/')) {
      return {
        body: {
          changes: [
            {
              seq: 1,
              entity_type: 'reminder',
              entity_id: series.id,
              operation: 'create',
              revision: 1,
              changed_at: '',
              origin_device_id: null,
              entity: series,
            },
          ],
          next_cursor: 1,
          has_more: false,
          server_cursor: 1,
        },
      };
    }
    if (url.pathname.endsWith('/reminders/occurrences/')) {
      const view = url.searchParams.get('view');
      return {
        body: { count: 2, next: null, previous: null, results: view === 'window' ? occs : [] },
      };
    }
    return { body: {} };
  });
  const out = await h.engine.syncNow('t');
  expect(out.ok).toBe(true);
  const items = await listItems(db, { status: 'active' });
  expect(items.map((i) => i.occurrence_id).sort()).toEqual(occs.map((o) => o.occurrence_id).sort());
  const views = h.requests
    .filter((r) => r.path.includes('/occurrences/'))
    .map((r) => new URL('http://x' + r.path).searchParams.get('view'));
  expect(views).toEqual(expect.arrayContaining(['window', 'overdue', 'completed']));
  expect(await getKv(db, 'occ_refresh_needed')).toBeNull();
});

test('NetworkError / ApiError classes behave as documented', () => {
  expect(new ApiError(503, 'x', 'm').retryable).toBe(true);
  expect(new ApiError(400, 'x', 'm').retryable).toBe(false);
  expect(new NetworkError('x').name).toBe('NetworkError');
  expect(uid()).toMatch(/^[0-9a-f-]{36}$/);
});
