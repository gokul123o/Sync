import type {
  ApiAdherence,
  ApiOccurrence,
  ApiReminder,
  EntityType,
  OccurrenceStatus,
  OpType,
  ReminderKind,
} from '@/api/types';
import type { OccurrenceRow, Recurrence, ReminderRow } from './model';

/** Fields a client may write on a reminder (docs/api.md). */
export interface ReminderPatch {
  title?: string;
  description?: string;
  category?: string;
  due_at?: string;
  timezone?: string;
  all_day?: boolean;
  priority?: number;
  recurrence?: Recurrence | null;
  is_completed?: boolean;
  snoozed_until?: string | null;
  /** Phase 5. `kind` can only be set on create (the server refuses to change it). */
  kind?: ReminderKind;
  details?: Record<string, unknown>;
  enabled?: boolean;
}

/** Writable fields of an occurrence override; null clears an override value. */
export interface OccurrencePatch {
  status?: OccurrenceStatus;
  snoozed_until?: string | null;
  title?: string | null;
  description?: string | null;
  priority?: number | null;
  due_at?: string | null;
}

export interface OutboxOp {
  seq: number;
  op_id: string;
  idempotency_key: string;
  entity_type: EntityType;
  entity_id: string;
  op_type: OpType;
  base_revision: number | null;
  depends_on: string | null;
  /** Reminder: create=full body, update=patch. Occurrence: patch + series_id + original_start. */
  data: Record<string, unknown>;
  state: 'pending' | 'blocked' | 'conflict' | 'rejected';
  attempts: number;
  next_attempt_at: number;
  last_error: string | null;
  conflict: {
    reason: string;
    server_revision: number;
    conflicting_fields: string[];
    server_entity: ApiReminder | ApiOccurrence | ApiAdherence;
  } | null;
  label: string | null;
  created_at: number;
}

/** Ops that still represent the user's intent and must be reflected in the local view. */
export const ACTIVE_STATES: OutboxOp['state'][] = ['pending', 'blocked'];

/** Optimistic local effect of a reminder patch (mirrors server-side derived state). */
export function applyReminderPatch(
  r: ReminderRow,
  patch: ReminderPatch,
  nowIso: string,
): ReminderRow {
  const next: ReminderRow = { ...r, ...patch } as ReminderRow;
  if (patch.is_completed === true && !r.is_completed) {
    next.completed_at = nowIso;
    next.snoozed_until = null; // completing ends a snooze
  }
  if (patch.is_completed === false) next.completed_at = null;
  return next;
}

/**
 * Optimistic local effect of an occurrence patch. `base` is the last server snapshot (if any) and is
 * the source of the un-snoozed overdue time.
 */
export function applyOccurrencePatch(
  o: OccurrenceRow,
  patch: OccurrencePatch,
  nowIso: string,
  base: {
    overdue_at: string;
    scheduled_at: string;
    title: string;
    description: string;
    priority: number;
  } | null,
): OccurrenceRow {
  const next = { ...o };
  if (patch.status !== undefined && patch.status !== o.status) {
    next.status = patch.status;
    next.completed_at = patch.status === 'completed' ? nowIso : null;
    if (patch.status !== 'active') next.snoozed_until = null;
  }
  if (patch.snoozed_until !== undefined && next.status === 'active')
    next.snoozed_until = patch.snoozed_until;
  if (patch.title !== undefined) next.title = patch.title ?? base?.title ?? o.title;
  if (patch.description !== undefined)
    next.description = patch.description ?? base?.description ?? o.description;
  if (patch.priority !== undefined) next.priority = patch.priority ?? base?.priority ?? o.priority;
  if (patch.due_at !== undefined)
    next.scheduled_at = patch.due_at ?? base?.scheduled_at ?? o.scheduled_at;
  next.effective_at = next.snoozed_until ?? next.scheduled_at;
  next.overdue_at =
    next.snoozed_until ??
    (patch.due_at ? next.scheduled_at : (base?.overdue_at ?? next.scheduled_at));
  return next;
}
