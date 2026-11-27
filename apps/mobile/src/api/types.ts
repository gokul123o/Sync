/** Wire types of the LifeSync backend (docs/api.md, docs/sync-protocol.md). */

export type ReminderKind =
  'reminder' | 'birthday' | 'meeting' | 'daily_alert' | 'alarm' | 'medication';

export interface ApiReminder {
  id: string;
  title: string;
  description: string;
  category: string;
  due_at: string;
  timezone: string;
  all_day: boolean;
  priority: number;
  status: 'active' | 'completed';
  is_completed: boolean;
  completed_at: string | null;
  snoozed_until: string | null;
  recurrence: { rrule: string; exdates: string[] } | null;
  /** Phase 5. Older servers/snapshots omit these: treat as 'reminder' / {} / true. */
  kind?: ReminderKind;
  details?: Record<string, unknown>;
  enabled?: boolean;
  series_id: string | null;
  created_at: string;
  updated_at: string;
  revision: number;
  deleted_at: string | null;
}

export type OccurrenceStatus = 'active' | 'completed' | 'skipped';

export interface ApiOccurrence {
  occurrence_id: string;
  series_id: string | null;
  reminder_id: string;
  recurring: boolean;
  original_start: string;
  timezone: string;
  all_day: boolean;
  scheduled_at: string;
  original_scheduled_at: string;
  effective_at: string;
  snoozed_until: string | null;
  is_snoozed: boolean;
  is_overridden: boolean;
  status: OccurrenceStatus;
  completed_at: string | null;
  overdue_at: string;
  is_overdue: boolean;
  title: string;
  description: string;
  category: string;
  priority: number;
  kind?: ReminderKind;
  details?: Record<string, unknown>;
  enabled?: boolean;
  override_revision: number;
  series_revision: number;
  /** Present on sync snapshots. */
  revision?: number;
}

export interface Page<T> {
  count: number;
  next: string | null;
  previous: string | null;
  results: T[];
}

export interface AuthUser {
  id: string;
  email: string;
  display_name: string;
}

export interface AuthResponse {
  user: AuthUser;
  device: { id: string; name: string; platform: string } | null;
  access: string;
  refresh: string;
}

export type AdherenceStatus = 'taken' | 'skipped' | 'snoozed' | 'missed';

/** Immutable medication adherence event (append-only, create-only over sync). */
export interface ApiAdherence {
  id: string;
  medication_id: string;
  medication_name: string;
  occurrence_id: string;
  original_start: string;
  scheduled_at: string;
  status: AdherenceStatus;
  occurred_at: string;
  snoozed_until: string | null;
  origin_device_id: string | null;
  created_at: string;
  revision: number;
}

export type EntityType = 'reminder' | 'occurrence' | 'adherence';
export type OpType = 'create' | 'update' | 'delete';

export interface PushOperation {
  op_id: string;
  idempotency_key: string;
  entity_type: EntityType;
  entity_id: string;
  type: OpType;
  base_revision?: number;
  data?: Record<string, unknown>;
}

export interface PushResult {
  index: number;
  op_id: string | null;
  entity_id: string | null;
  status: 'applied' | 'already_applied' | 'conflict' | 'rejected';
  revision: number | null;
  change_seq: number | null;
  entity: ApiReminder | ApiOccurrence | ApiAdherence | null;
  auto_merged: boolean;
  error: { code: string; message: string; fields: unknown; retryable: boolean } | null;
  conflict: {
    reason: 'stale_revision' | 'deleted_on_server';
    base_revision: number | null;
    server_revision: number;
    conflicting_fields: string[];
    server_entity: ApiReminder | ApiOccurrence;
  } | null;
}

export interface PushResponse {
  results: PushResult[];
  server_cursor: number;
}

export interface SyncChange {
  seq: number;
  entity_type: EntityType;
  entity_id: string;
  operation: OpType;
  revision: number;
  changed_at: string;
  origin_device_id: string | null;
  entity: ApiReminder | ApiOccurrence | ApiAdherence | null;
}

export interface PullResponse {
  changes: SyncChange[];
  next_cursor: number;
  has_more: boolean;
  server_cursor: number;
}
