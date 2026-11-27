/** Environment-specific configuration. Nothing here is secret (EXPO_PUBLIC_* is compiled into the bundle). */

export const API_URL: string = (process.env.EXPO_PUBLIC_API_URL ?? '').replace(/\/+$/, '');
export const API_PREFIX = '/api/v1';

export function isApiConfigured(): boolean {
  return API_URL.length > 0;
}

/** User-tunable defaults (persisted overrides live in the `kv` table, see settings.ts). */
export const DEFAULTS = {
  /** How far ahead notifications are scheduled. */
  horizonDays: 14,
  /** Hard cap on simultaneously scheduled notifications (bounds AlarmManager usage and reconcile cost). */
  maxScheduled: 60,
  /** Occurrence window cached from the server (>= horizon so offline use survives a while). */
  cacheWindowDays: 30,
  /** Recurring occurrences missed within this many days are shown as overdue. */
  overdueLookbackDays: 30,
  snoozeMinutes: 10,
  /** Notifications closer than this to "now" are not scheduled (avoids racing the clock). */
  minLeadMs: 5_000,
  /** Re-fetch the occurrence cache at least this often while online. */
  occurrenceRefreshMs: 6 * 60 * 60 * 1000,
  requestTimeoutMs: 20_000,
  /** Outbox retry: base * 2^attempts, capped, with jitter. */
  backoffBaseMs: 5_000,
  backoffMaxMs: 15 * 60 * 1000,
  pushBatchSize: 50,
  pullPageSize: 200,
} as const;
