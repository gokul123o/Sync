import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DEFAULTS } from '@/config';
import { migrate } from '@/db/migrations';
import { listOutbox } from '@/db/repo';
import type { Db } from '@/db/types';
import {
  backoffMs,
  discardOp,
  enqueue,
  markApplied,
  markConflict,
  markRejected,
  markRetry,
  nextBatch,
  reissueOp,
} from '@/sync/outbox';
import { makeClock, makeDb, uid } from './helpers/env';
import { createNodeDb } from './helpers/nodeDb';

let db: Db;
const clock = makeClock();
beforeEach(async () => {
  db = await makeDb();
});

const upd = (id: string, data: Record<string, unknown>, base: number | null = 1) => ({
  entity_type: 'reminder' as const,
  entity_id: id,
  op_type: 'update' as const,
  base_revision: base,
  data,
});

test('enqueue persists the operation with stable ids', async () => {
  const id = uid();
  const op = await db.transaction((tx) => enqueue(tx, upd(id, { title: 'A' }), clock));
  const rows = await listOutbox(db);
  expect(rows).toHaveLength(1);
  expect(rows[0].op_id).toBe(op.op_id);
  expect(rows[0].idempotency_key).toBe(op.op_id);
  expect(rows[0]).toMatchObject({
    state: 'pending',
    attempts: 0,
    base_revision: 1,
    depends_on: null,
  });
});

test('queue survives a restart: reopening the database file still holds the pending ops and attempts', async () => {
  const file = join(mkdtempSync(join(tmpdir(), 'lifesync-')), 'app.db');
  const first = createNodeDb(file);
  await migrate(first);
  const id = uid();
  const op = await first.transaction((tx) => enqueue(tx, upd(id, { title: 'A' }), clock));
  await first.transaction((tx) => markRetry(tx, [op.op_id], clock, 'offline'));
  first.close(); // process dies

  const second = createNodeDb(file); // process restarts
  await migrate(second); // idempotent
  const rows = await listOutbox(second);
  expect(rows).toHaveLength(1);
  expect(rows[0]).toMatchObject({
    op_id: op.op_id,
    idempotency_key: op.idempotency_key,
    attempts: 1,
    state: 'pending',
  });
  expect(rows[0].data).toEqual({ title: 'A' });
  second.close();
});

test('unsent updates to the same entity are merged into one op', async () => {
  const id = uid();
  const a = await db.transaction((tx) => enqueue(tx, upd(id, { title: 'A' }), clock));
  const b = await db.transaction((tx) => enqueue(tx, upd(id, { priority: 3 }), clock));
  expect(b.op_id).toBe(a.op_id);
  const rows = await listOutbox(db);
  expect(rows).toHaveLength(1);
  expect(rows[0].data).toEqual({ title: 'A', priority: 3 });
});

test('unsent update merges into an unsent create', async () => {
  const id = uid();
  await db.transaction((tx) =>
    enqueue(
      tx,
      {
        entity_type: 'reminder',
        entity_id: id,
        op_type: 'create',
        base_revision: null,
        data: { title: 'New' },
      },
      clock,
    ),
  );
  await db.transaction((tx) => enqueue(tx, upd(id, { category: 'Home' }, 0), clock));
  const rows = await listOutbox(db);
  expect(rows).toHaveLength(1);
  expect(rows[0].op_type).toBe('create');
  expect(rows[0].data).toEqual({ title: 'New', category: 'Home' });
});

test('an op that was already attempted is never merged: its op id is frozen', async () => {
  const id = uid();
  const first = await db.transaction((tx) => enqueue(tx, upd(id, { title: 'A' }), clock));
  await db.transaction((tx) => markRetry(tx, [first.op_id], clock, 'offline'));
  const second = await db.transaction((tx) => enqueue(tx, upd(id, { priority: 2 }), clock));
  expect(second.op_id).not.toBe(first.op_id);
  expect(second.depends_on).toBe(first.op_id);
  expect(second.base_revision).toBeNull();
  const rows = await listOutbox(db);
  expect(rows[0].data).toEqual({ title: 'A' }); // untouched
});

test('chained ops wait for the predecessor and inherit its result revision', async () => {
  const id = uid();
  const first = await db.transaction((tx) => enqueue(tx, upd(id, { title: 'A' }), clock));
  await db.transaction((tx) => markRetry(tx, [first.op_id], clock, 'x'));
  await db.transaction((tx) => enqueue(tx, upd(id, { priority: 2 }), clock));
  clock.advance(10 * 60_000);
  let batch = await nextBatch(db, clock.now());
  expect(batch.map((o) => o.op_id)).toEqual([first.op_id]); // dependent is held back
  await db.transaction((tx) => markApplied(tx, first.op_id, 5));
  batch = await nextBatch(db, clock.now());
  expect(batch).toHaveLength(1);
  expect(batch[0]).toMatchObject({ base_revision: 5, depends_on: null });
});

test('retry keeps the same op id and idempotency key; backoff grows but is bounded', async () => {
  const id = uid();
  const op = await db.transaction((tx) => enqueue(tx, upd(id, { title: 'A' }), clock));
  const delays: number[] = [];
  for (let i = 0; i < 12; i++) {
    const before = clock.now();
    await db.transaction((tx) => markRetry(tx, [op.op_id], clock, 'offline'));
    const row = (await listOutbox(db))[0];
    expect(row.op_id).toBe(op.op_id);
    expect(row.idempotency_key).toBe(op.idempotency_key);
    expect(row.attempts).toBe(i + 1);
    delays.push(row.next_attempt_at - before);
  }
  expect(delays[1]).toBeGreaterThan(delays[0]);
  expect(Math.max(...delays)).toBeLessThanOrEqual(DEFAULTS.backoffMaxMs);
  expect(backoffMs(0, 0)).toBeGreaterThanOrEqual(DEFAULTS.backoffBaseMs / 2);
  expect(backoffMs(100, 1)).toBe(DEFAULTS.backoffMaxMs);
  // Never discarded by retries:
  expect(await listOutbox(db)).toHaveLength(1);
});

test('nextBatch respects the backoff clock and the Retry-After floor', async () => {
  const id = uid();
  const op = await db.transaction((tx) => enqueue(tx, upd(id, { title: 'A' }), clock));
  await db.transaction((tx) => markRetry(tx, [op.op_id], clock, 'rate limited', 120_000));
  expect(await nextBatch(db, clock.now())).toHaveLength(0);
  clock.advance(119_000);
  expect(await nextBatch(db, clock.now())).toHaveLength(0);
  clock.advance(2_000);
  expect(await nextBatch(db, clock.now())).toHaveLength(1);
});

test('conflict and rejection keep the op visible and block dependents; nothing is silently dropped', async () => {
  const id = uid();
  const a = await db.transaction((tx) => enqueue(tx, upd(id, { title: 'A' }), clock));
  await db.transaction((tx) => markRetry(tx, [a.op_id], clock, 'x'));
  const b = await db.transaction((tx) => enqueue(tx, upd(id, { priority: 2 }), clock));
  await db.transaction((tx) =>
    markConflict(tx, a.op_id, {
      reason: 'stale_revision',
      server_revision: 3,
      conflicting_fields: ['title'],
      server_entity: {},
    }),
  );
  let rows = await listOutbox(db);
  expect(rows.find((r) => r.op_id === a.op_id)).toMatchObject({ state: 'conflict' });
  expect(rows.find((r) => r.op_id === b.op_id)).toMatchObject({ state: 'blocked' });
  expect(await nextBatch(db, clock.now() + 1e9)).toHaveLength(0);
  await db.transaction((tx) => markRejected(tx, a.op_id, 'validation_error: title'));
  rows = await listOutbox(db);
  expect(rows.find((r) => r.op_id === a.op_id)).toMatchObject({
    state: 'rejected',
    last_error: 'validation_error: title',
  });
  expect(rows).toHaveLength(2);
});

test('keep-mine re-issues on the server revision with a new op id and unblocks dependents', async () => {
  const id = uid();
  const a = await db.transaction((tx) => enqueue(tx, upd(id, { title: 'A' }), clock));
  await db.transaction((tx) => markRetry(tx, [a.op_id], clock, 'x'));
  const b = await db.transaction((tx) => enqueue(tx, upd(id, { priority: 2 }), clock));
  await db.transaction((tx) => markConflict(tx, a.op_id, { server_revision: 7 }));
  const fresh = await db.transaction((tx) => reissueOp(tx, a.op_id, 7, clock));
  expect(fresh!.op_id).not.toBe(a.op_id);
  const rows = await listOutbox(db);
  expect(rows.map((r) => r.op_id)).toContain(fresh!.op_id);
  expect(rows.find((r) => r.op_id === a.op_id)).toBeUndefined();
  expect(rows.find((r) => r.op_id === b.op_id)).toMatchObject({
    state: 'pending',
    depends_on: fresh!.op_id,
  });
  expect(fresh).toMatchObject({ base_revision: 7, state: 'pending', attempts: 0 });
});

test('discard is explicit and removes the chain behind the op', async () => {
  const id = uid();
  const a = await db.transaction((tx) => enqueue(tx, upd(id, { title: 'A' }), clock));
  await db.transaction((tx) => markRetry(tx, [a.op_id], clock, 'x'));
  await db.transaction((tx) => enqueue(tx, upd(id, { priority: 2 }), clock));
  const removed = await db.transaction((tx) => discardOp(tx, a.op_id));
  expect(removed).toHaveLength(2);
  expect(await listOutbox(db)).toHaveLength(0);
});

test('deterministic op ids make duplicate triggers a no-op', async () => {
  const id = uid();
  const opId = uid();
  const a = await db.transaction((tx) =>
    enqueue(tx, { ...upd(id, { snoozed_until: 'x' }), op_id: opId }, clock),
  );
  const b = await db.transaction((tx) =>
    enqueue(tx, { ...upd(id, { snoozed_until: 'x' }), op_id: opId }, clock),
  );
  expect(a.op_id).toBe(b.op_id);
  expect(await listOutbox(db)).toHaveLength(1);
});

test('transaction rolls back the outbox row together with the local change on failure', async () => {
  const id = uid();
  await expect(
    db.transaction(async (tx) => {
      await enqueue(tx, upd(id, { title: 'A' }), clock);
      throw new Error('local apply failed');
    }),
  ).rejects.toThrow();
  expect(await listOutbox(db)).toHaveLength(0);
});
