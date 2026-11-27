import { z } from 'zod';
import { getItem } from '@/db/repo';
import type { Db } from '@/db/types';
import type { AdherenceService } from '@/domain/adherenceService';
import { medicationDetails } from '@/domain/adherenceService';
import { deterministicUuid } from '@/domain/ids';
import { toIsoUtc } from '@/domain/time';
import { LocalActionError, type ReminderService } from '@/domain/reminderService';
import { ACTION_COMPLETE, ACTION_SKIP, ACTION_SNOOZE, ACTION_TAKEN } from './planner';

export { deterministicUuid };

/** expo-notifications' default (tap) action identifier. */
export const DEFAULT_ACTION = 'expo.modules.notifications.actions.DEFAULT';

const payloadSchema = z.object({
  v: z.literal(1),
  occurrenceId: z.string().uuid(),
  reminderId: z.string().uuid(),
  seriesId: z.string().uuid().nullable(),
  recurring: z.boolean(),
  fireAt: z.number(),
  fp: z.string(),
  // Phase 5 (absent in notifications scheduled by older builds)
  k: z.enum(['reminder', 'birthday', 'meeting', 'daily_alert', 'alarm', 'medication']).optional(),
  adv: z
    .string()
    .regex(/^[md]\d{1,5}$/)
    .optional(),
  as: z.enum(['standard', 'medication', 'info']).optional(),
});

export interface ResponseLike {
  actionIdentifier: string;
  notification: {
    date: number;
    request: { identifier: string; content: { data: unknown } };
  };
}

export type ResponseOutcome =
  | { kind: 'open'; reminderId: string; occurrenceId: string }
  | { kind: 'snoozed'; untilIso: string }
  | { kind: 'completed' }
  | { kind: 'taken' }
  | { kind: 'skipped' }
  | { kind: 'ignored'; reason: string }
  | { kind: 'failed'; error: string };

export interface ResponseDeps {
  db: Db;
  service: ReminderService;
  /** Needed for medication actions; without it those actions are refused, never degraded to "complete". */
  adherence?: AdherenceService;
  now: () => number;
  snoozeMinutes: () => Promise<number>;
}

const KNOWN_ACTIONS = new Set([ACTION_SNOOZE, ACTION_COMPLETE, ACTION_TAKEN, ACTION_SKIP]);

/**
 * Handles a tap or an action button. Safe to call repeatedly with the same response (duplicate events,
 * cold-start replay, user double-tap): the operation id is derived from the notification instance +
 * action, and the outbox ignores an operation id it already holds.
 *
 * A dismissed/swiped notification never reaches a mutation: only these explicit action ids do.
 */
export async function handleNotificationResponse(
  r: ResponseLike,
  deps: ResponseDeps,
): Promise<ResponseOutcome> {
  const parsed = payloadSchema.safeParse(r.notification.request.content.data);
  if (!parsed.success) return { kind: 'ignored', reason: 'invalid_payload' };
  const p = parsed.data;

  if (r.actionIdentifier === DEFAULT_ACTION) {
    return { kind: 'open', reminderId: p.reminderId, occurrenceId: p.occurrenceId };
  }
  if (!KNOWN_ACTIONS.has(r.actionIdentifier)) {
    return { kind: 'ignored', reason: 'dismissed_or_unknown_action' }; // dismiss never completes anything
  }
  if (p.adv) return { kind: 'ignored', reason: 'advance_warning_has_no_actions' };

  const item = await getItem(deps.db, p.occurrenceId);
  if (!item || item.reminder_id !== p.reminderId)
    return { kind: 'ignored', reason: 'stale_notification' };

  const medication = item.kind === 'medication';
  if (medication && r.actionIdentifier === ACTION_COMPLETE) {
    return { kind: 'ignored', reason: 'medication_needs_taken_or_skip' };
  }
  if (!medication && (r.actionIdentifier === ACTION_TAKEN || r.actionIdentifier === ACTION_SKIP)) {
    return { kind: 'ignored', reason: 'not_a_medication' };
  }
  if (medication && !deps.adherence) return { kind: 'ignored', reason: 'adherence_unavailable' };

  const dedupe = `${r.notification.request.identifier}|${r.actionIdentifier}|${r.notification.date}`;
  const opId = deterministicUuid(dedupe);
  if (await deps.db.get('SELECT 1 AS x FROM action_log WHERE dedupe_key = ?', [dedupe])) {
    return { kind: 'ignored', reason: 'duplicate_event' };
  }
  try {
    if (r.actionIdentifier === ACTION_TAKEN || r.actionIdentifier === ACTION_SKIP) {
      const taken = r.actionIdentifier === ACTION_TAKEN;
      await deps.adherence!.record(item, taken ? 'taken' : 'skipped', { opId });
      await recordAction(deps.db, dedupe, opId, r.actionIdentifier, deps.now());
      return { kind: taken ? 'taken' : 'skipped' };
    }
    if (r.actionIdentifier === ACTION_COMPLETE) {
      await deps.service.complete(item, { opId });
      await recordAction(deps.db, dedupe, opId, 'complete', deps.now());
      return { kind: 'completed' };
    }
    const own =
      item.kind === 'alarm' && typeof item.details.snooze_minutes === 'number'
        ? item.details.snooze_minutes
        : medication
          ? medicationDetails(item).snooze_minutes
          : await deps.snoozeMinutes();
    const untilIso = toIsoUtc(deps.now() + own * 60_000);
    if (medication)
      await deps.adherence!.record(item, 'snoozed', { opId, snoozeUntilIso: untilIso });
    else await deps.service.snooze(item, untilIso, { opId });
    await recordAction(deps.db, dedupe, opId, 'snooze', deps.now());
    return { kind: 'snoozed', untilIso };
  } catch (e) {
    if (e instanceof LocalActionError) return { kind: 'ignored', reason: e.message };
    return { kind: 'failed', error: e instanceof Error ? e.message : String(e) };
  }
}

async function recordAction(db: Db, key: string, opId: string, action: string, now: number) {
  await db.run(
    'INSERT OR IGNORE INTO action_log (dedupe_key, op_id, action, created_at) VALUES (?,?,?,?)',
    [key, opId, action, now],
  );
}

/** Only these in-app routes may be opened from a notification payload. */
export function routeForOutcome(o: Extract<ResponseOutcome, { kind: 'open' }>): string {
  return `/reminder/${o.reminderId}?occ=${o.occurrenceId}`;
}
