import { DEFAULTS } from '@/config';
import type { EntityType, OpType } from '@/api/types';
import type { Db } from '@/db/types';
import type { OutboxOp } from '@/domain/ops';

export interface Clock {
  now: () => number;
  random: () => number;
  uuid: () => string;
}

export interface NewOp {
  entity_type: EntityType;
  entity_id: string;
  op_type: OpType;
  data: Record<string, unknown>;
  /** Revision the user edited from (0 for the first write of an occurrence override). Null for create. */
  base_revision: number | null;
  label?: string;
  /** Deterministic id (notification actions) so a duplicate event can never enqueue twice. */
  op_id?: string;
}

interface RawOp extends Omit<OutboxOp, 'data' | 'conflict'> {
  data: string;
  conflict_json: string | null;
}

function toOp(r: RawOp): OutboxOp {
  const { conflict_json, data, ...rest } = r;
  return {
    ...rest,
    data: JSON.parse(data),
    conflict: conflict_json ? JSON.parse(conflict_json) : null,
  };
}

/** Bounded exponential backoff with jitter: base*2^attempts capped at max, scaled into [50%,100%]. */
export function backoffMs(attempts: number, random: number): number {
  const raw = Math.min(DEFAULTS.backoffMaxMs, DEFAULTS.backoffBaseMs * 2 ** Math.min(attempts, 20));
  return Math.round(raw * (0.5 + random / 2));
}

/**
 * Persist an operation. MUST run inside the same transaction as the optimistic local change, so the
 * UI never reports "saved" for something the outbox does not hold.
 *
 * Rules (docs/sync-protocol.md section 9):
 *  - an UNSENT (attempts = 0) update is merged into the preceding unsent update/create of the same entity;
 *  - anything else that follows an unresolved op for the same entity is chained (`depends_on`) and its
 *    base revision is filled in from the predecessor's server result, so chained edits never self-conflict;
 *  - an op that was already attempted keeps its op_id/idempotency key forever (it may have applied).
 */
export async function enqueue(db: Db, op: NewOp, clock: Clock): Promise<OutboxOp> {
  const active = await db.get<RawOp>(
    `SELECT * FROM outbox WHERE entity_type = ? AND entity_id = ? AND state IN ('pending','blocked') ORDER BY seq DESC LIMIT 1`,
    [op.entity_type, op.entity_id],
  );

  if (op.op_id) {
    const dup = await db.get<RawOp>('SELECT * FROM outbox WHERE op_id = ?', [op.op_id]);
    if (dup) return toOp(dup); // duplicate trigger: already queued
  }

  if (active && active.attempts === 0 && active.state === 'pending' && op.op_type === 'update') {
    const canMerge =
      active.op_type === 'update' || (active.op_type === 'create' && op.entity_type === 'reminder');
    if (canMerge) {
      const merged = { ...JSON.parse(active.data), ...op.data };
      await db.run('UPDATE outbox SET data = ? WHERE seq = ?', [
        JSON.stringify(merged),
        active.seq,
      ]);
      return toOp({ ...active, data: JSON.stringify(merged) });
    }
  }

  const id = op.op_id ?? clock.uuid();
  const dependsOn = active ? active.op_id : null;
  await db.run(
    `INSERT INTO outbox (op_id, idempotency_key, entity_type, entity_id, op_type, base_revision, depends_on, data, state, attempts, next_attempt_at, label, created_at)
     VALUES (?,?,?,?,?,?,?,?, 'pending', 0, 0, ?, ?)`,
    [
      id,
      id,
      op.entity_type,
      op.entity_id,
      op.op_type,
      dependsOn ? null : op.base_revision,
      dependsOn,
      JSON.stringify(op.data),
      op.label ?? null,
      clock.now(),
    ],
  );
  return toOp((await db.get<RawOp>('SELECT * FROM outbox WHERE op_id = ?', [id]))!);
}

/** Ops ready to send now: pending, no unresolved predecessor, backoff elapsed. */
export async function nextBatch(
  db: Db,
  nowMs: number,
  limit = DEFAULTS.pushBatchSize,
): Promise<OutboxOp[]> {
  const rows = await db.all<RawOp>(
    `SELECT * FROM outbox WHERE state = 'pending' AND depends_on IS NULL AND next_attempt_at <= ? AND (base_revision IS NOT NULL OR op_type = 'create') ORDER BY seq LIMIT ?`,
    [nowMs, limit],
  );
  return rows.map(toOp);
}

export async function nextRetryAt(db: Db): Promise<number | null> {
  const r = await db.get<{ t: number | null }>(
    `SELECT MIN(next_attempt_at) AS t FROM outbox WHERE state = 'pending' AND depends_on IS NULL`,
  );
  return r?.t ?? null;
}

/** Transport/server failure: keep every op, push the retry time out. Never discards. */
export async function markRetry(
  db: Db,
  opIds: string[],
  clock: Clock,
  error: string,
  minDelayMs = 0,
): Promise<void> {
  for (const id of opIds) {
    const row = await db.get<{ attempts: number }>('SELECT attempts FROM outbox WHERE op_id = ?', [
      id,
    ]);
    if (!row) continue;
    const delay = Math.max(minDelayMs, backoffMs(row.attempts, clock.random()));
    await db.run(
      'UPDATE outbox SET attempts = attempts + 1, next_attempt_at = ?, last_error = ? WHERE op_id = ?',
      [clock.now() + delay, error, id],
    );
  }
}

/** The server confirmed the op (applied / already_applied): drop it and release its dependents. */
export async function markApplied(
  db: Db,
  opId: string,
  resultRevision: number | null,
): Promise<void> {
  await db.run('DELETE FROM outbox WHERE op_id = ?', [opId]);
  await db.run(
    `UPDATE outbox SET depends_on = NULL, base_revision = COALESCE(?, base_revision) WHERE depends_on = ?`,
    [resultRevision, opId],
  );
}

async function blockDependents(db: Db, opId: string): Promise<void> {
  const deps = await db.all<{ op_id: string }>('SELECT op_id FROM outbox WHERE depends_on = ?', [
    opId,
  ]);
  for (const d of deps) {
    await db.run(`UPDATE outbox SET state = 'blocked' WHERE op_id = ?`, [d.op_id]);
    await blockDependents(db, d.op_id);
  }
}

export async function markConflict(db: Db, opId: string, conflict: unknown): Promise<void> {
  await db.run(
    `UPDATE outbox SET state = 'conflict', conflict_json = ?, last_error = ? WHERE op_id = ?`,
    [JSON.stringify(conflict), 'Changed on another device', opId],
  );
  await blockDependents(db, opId);
}

export async function markRejected(db: Db, opId: string, message: string): Promise<void> {
  await db.run(`UPDATE outbox SET state = 'rejected', last_error = ? WHERE op_id = ?`, [
    message,
    opId,
  ]);
  await blockDependents(db, opId);
}

/** Explicit user action: delete an op and everything chained behind it. Returns the removed ops. */
export async function discardOp(db: Db, opId: string): Promise<OutboxOp[]> {
  const removed: OutboxOp[] = [];
  const queue = [opId];
  while (queue.length) {
    const id = queue.shift()!;
    const row = await db.get<RawOp>('SELECT * FROM outbox WHERE op_id = ?', [id]);
    if (!row) continue;
    removed.push(toOp(row));
    for (const d of await db.all<{ op_id: string }>(
      'SELECT op_id FROM outbox WHERE depends_on = ?',
      [id],
    )) {
      queue.push(d.op_id);
    }
    await db.run('DELETE FROM outbox WHERE op_id = ?', [id]);
  }
  return removed;
}

/**
 * "Keep my change": re-issue a conflicted/rejected op on top of the server version with a NEW op id,
 * re-pointing anything chained behind it. Returns the new op.
 */
export async function reissueOp(
  db: Db,
  opId: string,
  baseRevision: number,
  clock: Clock,
): Promise<OutboxOp | null> {
  const row = await db.get<RawOp>('SELECT * FROM outbox WHERE op_id = ?', [opId]);
  if (!row) return null;
  const id = clock.uuid();
  await db.run(
    `INSERT INTO outbox (op_id, idempotency_key, entity_type, entity_id, op_type, base_revision, depends_on, data, state, attempts, next_attempt_at, label, created_at)
     VALUES (?,?,?,?,?,?,NULL,?, 'pending', 0, 0, ?, ?)`,
    [
      id,
      id,
      row.entity_type,
      row.entity_id,
      row.op_type,
      baseRevision,
      row.data,
      row.label,
      clock.now(),
    ],
  );
  await db.run(`UPDATE outbox SET depends_on = ?, state = 'pending' WHERE depends_on = ?`, [
    id,
    opId,
  ]);
  await db.run('DELETE FROM outbox WHERE op_id = ?', [opId]);
  return toOp((await db.get<RawOp>('SELECT * FROM outbox WHERE op_id = ?', [id]))!);
}

/** "Retry now": clear the backoff of everything pending. */
export async function retryNow(db: Db): Promise<void> {
  await db.run(`UPDATE outbox SET next_attempt_at = 0 WHERE state = 'pending'`);
}
