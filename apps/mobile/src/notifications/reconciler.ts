import { listItems, setKv, getKv } from '@/db/repo';
import type { Db } from '@/db/types';
import { getSettings } from '@/settings';
import type { Clock } from '@/sync/outbox';
import type { NotificationPort, PermissionState } from './port';
import {
  diffSchedule,
  planNotifications,
  type DesiredNotification,
  type Platform,
} from './planner';

export interface ReconcileResult {
  reason: string;
  permission: PermissionState['status'];
  desired: number;
  scheduled: number;
  cancelled: number;
  unchanged: number;
  errors: string[];
}

export interface ReconcilerOptions {
  /** Which device this is (a daily alert can be limited to selected devices). */
  platform?: Platform;
  /** Housekeeping that must see fresh data before planning (e.g. recording Missed medication doses). */
  sweeps?: (() => Promise<unknown>)[];
}

/** Advance warnings fire up to this long before an occurrence that may itself lie beyond the horizon. */
const MAX_ADVANCE_LOOKAHEAD_MS = 61 * 24 * 3600_000;

/**
 * Brings the OS schedule in line with local data. Design:
 *  1. desired  = pure plan from SQLite (reminders + occurrences + pending ops already folded in);
 *  2. actual   = what the OS reports (never what notif_map claims);
 *  3. diff     = cancel extras, (re)schedule missing/changed; identifiers are deterministic so a re-run is a no-op;
 *  4. notif_map is rewritten as a *report* of what we believe, for diagnostics and recovery after restarts.
 * Concurrent calls coalesce: at most one run at a time plus one queued follow-up.
 */
export class Reconciler {
  private running: Promise<ReconcileResult> | null = null;
  private queued = false;
  private lastReason = '';

  constructor(
    private db: Db,
    private port: NotificationPort,
    private clock: Pick<Clock, 'now'>,
    private onChange: () => void = () => undefined,
    private opts: ReconcilerOptions = {},
  ) {}

  request(reason: string): Promise<ReconcileResult> {
    this.lastReason = reason;
    if (this.running) {
      this.queued = true; // data changed while running: one more pass after it, never a loop
      return this.running;
    }
    this.running = (async () => {
      let res = await this.run(reason);
      while (this.queued) {
        this.queued = false;
        res = await this.run(`${this.lastReason}:requeued`);
      }
      return res;
    })().finally(() => {
      this.running = null;
    });
    return this.running;
  }

  private async run(reason: string): Promise<ReconcileResult> {
    const { db, port } = this;
    const now = this.clock.now();
    const result: ReconcileResult = {
      reason,
      permission: 'undetermined',
      desired: 0,
      scheduled: 0,
      cancelled: 0,
      unchanged: 0,
      errors: [],
    };
    const settings = await getSettings(db);
    let desired: DesiredNotification[] = [];
    try {
      const perm = await port.getPermission();
      result.permission = perm.status;
      await setKv(db, 'perm_status', perm.status);
      await port.ensureChannels();
      for (const sweep of this.opts.sweeps ?? []) {
        try {
          await sweep();
        } catch (e) {
          result.errors.push(`housekeeping failed: ${msg(e)}`);
        }
      }
      const items = await listItems(db, {
        status: 'active',
        from: new Date(now).toISOString(),
        to: new Date(
          now + settings.horizonDays * 24 * 3600_000 + MAX_ADVANCE_LOOKAHEAD_MS,
        ).toISOString(),
        limit: settings.maxScheduled * 3,
      });
      desired = planNotifications({
        items,
        nowMs: now,
        horizonDays: settings.horizonDays,
        maxScheduled: settings.maxScheduled,
        privacy: settings.privacyMode,
        soundEnabled: settings.soundEnabled,
        platform: this.opts.platform,
      });
      result.desired = desired.length;

      const actual = await port.listScheduled();
      const diff = diffSchedule(desired, actual);
      result.unchanged = diff.unchanged;

      for (const id of diff.toCancel) {
        try {
          await port.cancel(id);
          result.cancelled++;
        } catch (e) {
          result.errors.push(`cancel failed: ${msg(e)}`);
        }
      }
      if (perm.status !== 'granted') {
        if (diff.toSchedule.length > 0)
          result.errors.push('Notification permission is not granted; nothing can be scheduled.');
      } else {
        for (const n of diff.toSchedule) {
          try {
            await port.schedule(n);
            result.scheduled++;
          } catch (e) {
            result.errors.push(`schedule failed: ${msg(e)}`);
          }
        }
      }
      await this.writeMap(desired, result.permission === 'granted');
      const after = await port.listScheduled();
      await setKv(
        db,
        'sched_count',
        String(after.filter((s) => s.identifier.startsWith('occ:')).length),
      );
    } catch (e) {
      result.errors.push(msg(e));
    }
    await setKv(db, 'last_reconcile_at', String(now));
    if (result.errors.length) await setKv(db, 'last_sched_error', result.errors[0]);
    else await db.run("DELETE FROM kv WHERE key = 'last_sched_error'");
    this.onChange();
    return result;
  }

  private async writeMap(desired: DesiredNotification[], granted: boolean): Promise<void> {
    const now = this.clock.now();
    await this.db.transaction(async (tx) => {
      await tx.run('DELETE FROM notif_map');
      for (const n of desired) {
        await tx.run(
          'INSERT INTO notif_map (occurrence_id, native_id, fire_at, reminder_id, revision, fingerprint, status, updated_at) VALUES (?,?,?,?,?,?,?,?)',
          [
            n.occurrenceId,
            n.identifier,
            n.fireAt,
            n.reminderId,
            n.reminderRevision,
            n.fingerprint,
            granted ? 'scheduled' : 'blocked',
            now,
          ],
        );
      }
    });
  }
}

export async function lastReconcileAt(db: Db): Promise<number | null> {
  const v = await getKv(db, 'last_reconcile_at');
  return v ? Number(v) : null;
}

function msg(e: unknown): string {
  return e instanceof Error ? e.message : String(e);
}
