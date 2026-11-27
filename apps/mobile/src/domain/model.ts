import type { ApiOccurrence, ApiReminder, OccurrenceStatus, ReminderKind } from '@/api/types';

export type Recurrence = { rrule: string; exdates: string[] };

/** Local, effective view of a reminder: last server snapshot + this device's pending operations. */
export interface ReminderRow {
  id: string;
  title: string;
  description: string;
  category: string;
  due_at: string;
  timezone: string;
  all_day: boolean;
  priority: number;
  is_completed: boolean;
  completed_at: string | null;
  snoozed_until: string | null;
  recurrence: Recurrence | null;
  kind: ReminderKind;
  /** Kind-specific fields, validated by the server (docs/phase-5-features.md). */
  details: Record<string, unknown>;
  enabled: boolean;
  /** Last revision known from the server (0 = never confirmed, created locally). */
  revision: number;
  local_only: boolean;
}

/** Effective occurrence of a recurring series (cached from the backend feed + local pending ops). */
export interface OccurrenceRow {
  occurrence_id: string;
  series_id: string;
  original_start: string;
  timezone: string;
  all_day: boolean;
  scheduled_at: string;
  effective_at: string;
  overdue_at: string;
  snoozed_until: string | null;
  status: OccurrenceStatus;
  completed_at: string | null;
  title: string;
  description: string;
  category: string;
  priority: number;
  override_revision: number;
  series_revision: number;
}

/**
 * Unified item shown in lists and used by the notification planner.
 * One-time reminders are projected from `reminders`; recurring ones come from `occurrences`.
 */
export interface OccurrenceItem {
  occurrence_id: string;
  reminder_id: string;
  series_id: string | null;
  recurring: boolean;
  original_start: string;
  timezone: string;
  all_day: boolean;
  scheduled_at: string;
  effective_at: string;
  overdue_at: string;
  snoozed_until: string | null;
  status: OccurrenceStatus;
  completed_at: string | null;
  title: string;
  description: string;
  category: string;
  priority: number;
  kind: ReminderKind;
  details: Record<string, unknown>;
  /** false = switched off: still listed, never notifies. */
  enabled: boolean;
  /** Revision used as `base_revision` for operations on this item. */
  base_revision: number;
  /** Server revision of the owning reminder (notification metadata). */
  reminder_revision: number;
  /** True if this device has unsent changes touching it. */
  pending: boolean;
}

export function isOverdue(
  item: Pick<OccurrenceItem, 'status' | 'overdue_at'>,
  nowMs: number,
): boolean {
  return item.status === 'active' && Date.parse(item.overdue_at) <= nowMs;
}

export function reminderToItem(r: ReminderRow): OccurrenceItem {
  const effective = r.snoozed_until ?? r.due_at;
  return {
    occurrence_id: r.id,
    reminder_id: r.id,
    series_id: null,
    recurring: false,
    original_start: r.due_at,
    timezone: r.timezone,
    all_day: r.all_day,
    scheduled_at: r.due_at,
    effective_at: effective,
    // All-day items are overdue only after their local day ends; the server value is not available
    // for a locally created reminder, so fall back to the due instant + 24h minus 1s (conservative).
    overdue_at: r.snoozed_until ?? (r.all_day ? toAllDayEnd(r.due_at) : r.due_at),
    snoozed_until: r.snoozed_until,
    status: r.is_completed ? 'completed' : 'active',
    completed_at: r.completed_at,
    title: r.title,
    description: r.description,
    category: r.category,
    priority: r.priority,
    kind: r.kind,
    details: r.details,
    enabled: r.enabled,
    base_revision: r.revision,
    reminder_revision: r.revision,
    pending: r.local_only,
  };
}

function toAllDayEnd(iso: string): string {
  return new Date(Date.parse(iso) + 24 * 3600_000).toISOString();
}

export interface SeriesInfo {
  kind: ReminderKind;
  details: Record<string, unknown>;
  enabled: boolean;
}
export const PLAIN_SERIES: SeriesInfo = { kind: 'reminder', details: {}, enabled: true };

/** Occurrences are cached from the server; kind/details/enabled are read from the live series row. */
export function occurrenceToItem(
  o: OccurrenceRow,
  pending = false,
  series: SeriesInfo = PLAIN_SERIES,
): OccurrenceItem {
  return {
    occurrence_id: o.occurrence_id,
    reminder_id: o.series_id,
    series_id: o.series_id,
    recurring: true,
    original_start: o.original_start,
    timezone: o.timezone,
    all_day: o.all_day,
    scheduled_at: o.scheduled_at,
    effective_at: o.effective_at,
    overdue_at: o.overdue_at,
    snoozed_until: o.snoozed_until,
    status: o.status,
    completed_at: o.completed_at,
    title: o.title,
    description: o.description,
    category: o.category,
    priority: o.priority,
    kind: series.kind,
    details: series.details,
    enabled: series.enabled,
    base_revision: o.override_revision,
    reminder_revision: o.series_revision,
    pending,
  };
}

export function apiReminderToRow(a: ApiReminder): ReminderRow {
  return {
    id: a.id,
    title: a.title,
    description: a.description,
    category: a.category,
    due_at: a.due_at,
    timezone: a.timezone,
    all_day: a.all_day,
    priority: a.priority,
    is_completed: a.is_completed,
    completed_at: a.completed_at,
    snoozed_until: a.snoozed_until,
    recurrence: a.recurrence,
    kind: a.kind ?? 'reminder',
    details: a.details ?? {},
    enabled: a.enabled ?? true,
    revision: a.revision,
    local_only: false,
  };
}

export function apiOccurrenceToRow(a: ApiOccurrence): OccurrenceRow {
  return {
    occurrence_id: a.occurrence_id,
    series_id: a.series_id ?? a.reminder_id,
    original_start: a.original_start,
    timezone: a.timezone,
    all_day: a.all_day,
    scheduled_at: a.scheduled_at,
    effective_at: a.effective_at,
    overdue_at: a.overdue_at,
    snoozed_until: a.snoozed_until,
    status: a.status,
    completed_at: a.completed_at,
    title: a.title,
    description: a.description,
    category: a.category,
    priority: a.priority,
    override_revision: a.revision ?? a.override_revision,
    series_revision: a.series_revision,
  };
}
