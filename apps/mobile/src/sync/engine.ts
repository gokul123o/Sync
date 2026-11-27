import { API_PREFIX, DEFAULTS } from '@/config';
import { ApiError, Http, NetworkError, SessionExpiredError, isRetryable } from '@/api/http';
import type {
  ApiAdherence,
  ApiOccurrence,
  ApiReminder,
  Page,
  PullResponse,
  PushOperation,
  PushResponse,
  PushResult,
  SyncChange,
} from '@/api/types';
import {
  OCC_REFRESH_KEY,
  applyServerAdherence,
  applyServerOccurrence,
  applyServerReminder,
  delKv,
  getKv,
  reapplyAdherence,
  reapplyOccurrence,
  reapplyReminder,
  replaceOccurrenceWindow,
  setKv,
} from '@/db/repo';
import type { Db } from '@/db/types';
import type { OutboxOp } from '@/domain/ops';
import { Clock, markApplied, markConflict, markRejected, markRetry, nextBatch } from './outbox';

export interface EngineDeps {
  db: Db;
  http: Http;
  getDeviceId: () => Promise<string | null>;
  clock: Clock;
  /** Called after local data changed so UI queries refresh. */
  onDataChanged: () => void;
  /** Rebuild OS notifications from local data. */
  reconcile: (reason: string) => Promise<void>;
}

export interface SyncOutcome {
  ok: boolean;
  /** Human-readable failure (never contains tokens or reminder text). */
  error?: string;
  pushed: number;
  pulled: number;
  sessionExpired?: boolean;
}

const MAX_WAVES = 10;
const MAX_PAGES = 100;

export class SyncEngine {
  private running: Promise<SyncOutcome> | null = null;
  private rerun = false;

  constructor(private d: EngineDeps) {}

  /** Single-flight: concurrent callers share the run; a request during a run triggers one more pass. */
  syncNow(reason: string): Promise<SyncOutcome> {
    if (this.running) {
      this.rerun = true;
      return this.running;
    }
    this.running = (async () => {
      let out = await this.runOnce(reason);
      while (this.rerun && out.ok) {
        this.rerun = false;
        out = await this.runOnce(`${reason}:again`);
      }
      return out;
    })().finally(() => {
      this.running = null;
      this.rerun = false;
    });
    return this.running;
  }

  isRunning(): boolean {
    return this.running !== null;
  }

  private async runOnce(reason: string): Promise<SyncOutcome> {
    const { db, clock } = this.d;
    const outcome: SyncOutcome = { ok: false, pushed: 0, pulled: 0 };
    try {
      const deviceId = await this.d.getDeviceId();
      if (!deviceId)
        throw new ApiError(0, 'no_device', 'This device is not registered yet. Sign in again.');
      if ((await getKv(db, 'device_revoked')) === '1') {
        throw new ApiError(403, 'device_revoked', 'This device was revoked. Sign in again.');
      }
      outcome.pushed = await this.pushAll(deviceId);
      outcome.pulled = await this.pullAll(deviceId);
      await this.refreshOccurrences(clock.now());
      await setKv(db, 'last_sync_at', String(clock.now()));
      await delKv(db, 'last_sync_error');
      outcome.ok = true;
    } catch (e) {
      outcome.error = describe(e);
      if (e instanceof SessionExpiredError) outcome.sessionExpired = true;
      if (e instanceof ApiError && e.code === 'device_revoked')
        await setKv(db, 'device_revoked', '1');
      await setKv(db, 'last_sync_error', outcome.error);
    }
    this.d.onDataChanged();
    // Reconcile even after failures: pending local ops and cached data are still valid inputs.
    try {
      await this.d.reconcile(`sync:${reason}`);
    } catch (e) {
      await setKv(db, 'last_sched_error', describe(e));
    }
    return outcome;
  }

  // ------------------------------------------------------------------ push

  private async pushAll(deviceId: string): Promise<number> {
    let sent = 0;
    for (let wave = 0; wave < MAX_WAVES; wave++) {
      const batch = await nextBatch(this.d.db, this.d.clock.now());
      if (batch.length === 0) break;
      const ok = await this.pushBatch(deviceId, batch);
      sent += batch.length;
      if (!ok) break;
    }
    return sent;
  }

  /** Returns false when the batch could not be delivered (ops stay queued with backoff). */
  private async pushBatch(deviceId: string, ops: OutboxOp[]): Promise<boolean> {
    const { db, http, clock } = this.d;
    const operations: PushOperation[] = ops.map((o) => ({
      op_id: o.op_id,
      idempotency_key: o.idempotency_key,
      entity_type: o.entity_type,
      entity_id: o.entity_id,
      type: o.op_type,
      ...(o.base_revision !== null ? { base_revision: o.base_revision } : {}),
      ...(o.op_type !== 'delete' ? { data: o.data } : {}),
    }));
    let res: PushResponse;
    try {
      res = await http.post<PushResponse>(`${API_PREFIX}/sync/push/`, {
        device_id: deviceId,
        operations,
      });
    } catch (e) {
      if (e instanceof SessionExpiredError) throw e;
      if (e instanceof ApiError && e.code === 'device_revoked') throw e;
      if (isRetryable(e)) {
        const retry = e instanceof ApiError && e.retryAfter ? e.retryAfter * 1000 : 0;
        await markRetry(
          db,
          ops.map((o) => o.op_id),
          clock,
          describe(e),
          retry,
        );
        throw e;
      }
      // Permanent request-level failure (e.g. 400/413): surface on every op, keep them.
      await db.transaction(async (tx) => {
        for (const o of ops) await markRejected(tx, o.op_id, describe(e));
      });
      await this.reapplyEntities(ops);
      return true;
    }
    if (!Array.isArray(res.results) || res.results.length !== ops.length) {
      await markRetry(
        db,
        ops.map((o) => o.op_id),
        clock,
        'Unexpected server response',
      );
      throw new ApiError(502, 'bad_response', 'Unexpected server response.');
    }
    await db.transaction(async (tx) => {
      for (const r of res.results) {
        const op = ops[r.index];
        if (op) await this.applyResult(tx, op, r);
      }
    });
    return true;
  }

  private async applyResult(tx: Db, op: OutboxOp, r: PushResult): Promise<void> {
    if (r.status === 'applied' || r.status === 'already_applied') {
      await markApplied(tx, op.op_id, r.revision);
      if (r.entity) await this.applyEntity(tx, op.entity_type, r.entity, op.entity_id);
      await this.reapply(tx, op);
    } else if (r.status === 'conflict' && r.conflict) {
      await markConflict(tx, op.op_id, {
        reason: r.conflict.reason,
        server_revision: r.conflict.server_revision,
        conflicting_fields: r.conflict.conflicting_fields,
        server_entity: r.conflict.server_entity,
      });
      await this.applyEntity(tx, op.entity_type, r.conflict.server_entity);
      await this.reapply(tx, op);
    } else {
      const err = r.error;
      await markRejected(
        tx,
        op.op_id,
        err ? `${err.code}: ${err.message}` : 'Rejected by the server',
      );
      await this.reapply(tx, op);
    }
  }

  private async applyEntity(
    tx: Db,
    type: string,
    entity: ApiReminder | ApiOccurrence | ApiAdherence,
    opEntityId?: string,
  ): Promise<void> {
    if (type === 'adherence') await applyServerAdherence(tx, entity as ApiAdherence, opEntityId);
    else if (type === 'occurrence') await applyServerOccurrence(tx, entity as ApiOccurrence);
    else await applyServerReminder(tx, entity as ApiReminder);
  }

  private async reapply(tx: Db, op: OutboxOp): Promise<void> {
    if (op.entity_type === 'adherence') await reapplyAdherence(tx, op.entity_id);
    else if (op.entity_type === 'occurrence') await reapplyOccurrence(tx, op.entity_id);
    else await reapplyReminder(tx, op.entity_id);
  }

  private async reapplyEntities(ops: OutboxOp[]): Promise<void> {
    await this.d.db.transaction(async (tx) => {
      for (const o of ops) await this.reapply(tx, o);
    });
  }

  // ------------------------------------------------------------------ pull

  private async pullAll(deviceId: string): Promise<number> {
    const { db, http } = this.d;
    let total = 0;
    let resets = 0;
    for (let page = 0; page < MAX_PAGES; page++) {
      const cursor = Number((await getKv(db, 'cursor')) ?? '0');
      let res: PullResponse;
      try {
        res = await http.get<PullResponse>(`${API_PREFIX}/sync/pull/`, {
          query: { cursor, limit: DEFAULTS.pullPageSize, device_id: deviceId },
        });
      } catch (e) {
        // History compacted (410) or server restored behind us (400 invalid_cursor): resync from 0, keep the outbox.
        if (
          e instanceof ApiError &&
          (e.code === 'cursor_expired' || e.code === 'invalid_cursor') &&
          resets < 2
        ) {
          resets++;
          await this.resetMirror();
          continue;
        }
        throw e;
      }
      await db.transaction(async (tx) => {
        for (const c of res.changes) await this.applyChange(tx, c);
        await setKv(tx, 'cursor', String(res.next_cursor));
      });
      total += res.changes.length;
      if (res.changes.length > 0) this.d.onDataChanged();
      if (!res.has_more) {
        await http
          .post(`${API_PREFIX}/sync/ack/`, { device_id: deviceId, cursor: res.next_cursor })
          .catch(() => undefined); // ack only enables tombstone purging; never fail the sync for it
        break;
      }
    }
    if (resets > 0) await this.rebuildPendingEntities();
    return total;
  }

  private async applyChange(tx: Db, c: SyncChange): Promise<void> {
    if (c.entity_type === 'adherence') {
      if (c.entity) await applyServerAdherence(tx, c.entity as ApiAdherence);
      return; // history is append-only: there is no tombstone to apply
    }
    if (c.entity_type === 'occurrence') {
      if (c.entity) await applyServerOccurrence(tx, c.entity as ApiOccurrence);
      return;
    }
    if (c.entity) await applyServerReminder(tx, c.entity as ApiReminder);
    else await tx.run('DELETE FROM reminders WHERE id = ?', [c.entity_id]); // purged tombstone
  }

  /** Full resync support: drop the authoritative mirror but NEVER the pending operations. */
  async resetMirror(): Promise<void> {
    await this.d.db.transaction(async (tx) => {
      await tx.run('DELETE FROM reminders');
      await tx.run('DELETE FROM occurrences');
      await tx.run('DELETE FROM adherence WHERE local_only = 0'); // pending local events stay
      await setKv(tx, 'cursor', '0');
      await setKv(tx, OCC_REFRESH_KEY, '1');
    });
  }

  /** After a reset, locally created reminders must reappear from their create ops. */
  async rebuildPendingEntities(): Promise<void> {
    const { db } = this.d;
    await db.transaction(async (tx) => {
      const ids = await tx.all<{ entity_id: string }>(
        `SELECT DISTINCT entity_id FROM outbox WHERE entity_type = 'reminder' AND state IN ('pending','blocked')`,
      );
      for (const r of ids) await reapplyReminder(tx, r.entity_id);
      const adh = await tx.all<{ entity_id: string }>(
        `SELECT DISTINCT entity_id FROM outbox WHERE entity_type = 'adherence' AND state IN ('pending','blocked')`,
      );
      for (const r of adh) await reapplyAdherence(tx, r.entity_id);
    });
  }

  // ------------------------------------------------------------------ occurrence cache

  private async fetchAll<T>(path: string, query: Record<string, string | number>): Promise<T[]> {
    const out: T[] = [];
    for (let offset = 0, i = 0; i < 40; i++, offset += 200) {
      const page = await this.d.http.get<Page<T>>(path, {
        query: { ...query, limit: 200, offset },
      });
      out.push(...page.results);
      if (!page.next) break;
    }
    return out;
  }

  /**
   * Cache recurring occurrences from the backend (authoritative: this app never expands rules itself).
   * Refreshed when flagged (series changed), when stale, or on first run.
   */
  async refreshOccurrences(nowMs: number, force = false): Promise<void> {
    const { db } = this.d;
    const last = Number((await getKv(db, 'last_occ_refresh')) ?? '0');
    const flagged = (await getKv(db, OCC_REFRESH_KEY)) === '1';
    const hasSeries = await db.get(
      'SELECT 1 AS x FROM reminders WHERE recurrence IS NOT NULL LIMIT 1',
    );
    if (!hasSeries) {
      await setKv(db, 'last_occ_refresh', String(nowMs));
      await delKv(db, OCC_REFRESH_KEY);
      return;
    }
    if (!force && !flagged && nowMs - last < DEFAULTS.occurrenceRefreshMs) return;
    const from = new Date(nowMs - 24 * 3600_000).toISOString();
    const to = new Date(nowMs + DEFAULTS.cacheWindowDays * 24 * 3600_000).toISOString();
    const base = `${API_PREFIX}/reminders/occurrences/`;
    const [windowItems, overdueItems, doneItems] = await Promise.all([
      this.fetchAll<ApiOccurrence>(base, { view: 'window', from, to }),
      this.fetchAll<ApiOccurrence>(base, {
        view: 'overdue',
        lookback_days: DEFAULTS.overdueLookbackDays,
      }),
      this.d.http
        .get<Page<ApiOccurrence>>(base, { query: { view: 'completed', limit: 100 } })
        .then((p) => p.results),
    ]);
    await db.transaction(async (tx) => {
      await replaceOccurrenceWindow(tx, windowItems, from, to, true);
      await replaceOccurrenceWindow(tx, overdueItems, from, to, false);
      await replaceOccurrenceWindow(tx, doneItems, from, to, false);
      await setKv(tx, 'last_occ_refresh', String(nowMs));
      await delKv(tx, OCC_REFRESH_KEY);
    });
    this.d.onDataChanged();
  }
}

export function describe(e: unknown): string {
  if (e instanceof NetworkError) return e.message;
  if (e instanceof ApiError) return e.message;
  return e instanceof Error ? e.message : 'Unknown error';
}
