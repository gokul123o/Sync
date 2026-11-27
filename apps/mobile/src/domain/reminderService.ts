import { getReminder, reapplyOccurrence, reapplyReminder } from '@/db/repo';
import type { Db } from '@/db/types';
import { Clock, enqueue } from '@/sync/outbox';
import type { ReminderKind } from '@/api/types';
import type { OccurrenceItem, Recurrence } from './model';
import type { OccurrencePatch, ReminderPatch } from './ops';

export class LocalActionError extends Error {}

export interface NewReminderInput {
  title: string;
  description?: string;
  category?: string;
  due_at: string;
  timezone: string;
  all_day?: boolean;
  priority?: number;
  recurrence?: Recurrence | null;
  /** Phase 5: specialised reminder (kind is fixed at creation). */
  kind?: ReminderKind;
  details?: Record<string, unknown>;
  enabled?: boolean;
}

export interface ServiceHooks {
  /** Local data changed and is durably queued: refresh UI, reconcile notifications, try to sync. */
  afterLocalChange: (reason: string) => void;
}

export interface ActionOptions {
  /** Deterministic operation id (notification actions) so duplicate deliveries collapse into one op. */
  opId?: string;
  /** Extra writes that must commit atomically with the action (e.g. an adherence event). */
  inTx?: (tx: Db) => Promise<void>;
}

/**
 * Every user-visible mutation goes through here: one SQLite transaction writes the outbox operation AND
 * the optimistic local state, and only then are hooks fired. Nothing is "saved" unless it is queued.
 */
export class ReminderService {
  constructor(
    private db: Db,
    private clock: Clock,
    private hooks: ServiceHooks,
  ) {}

  private nowIso() {
    return new Date(this.clock.now()).toISOString();
  }

  async create(input: NewReminderInput): Promise<string> {
    const id = this.clock.uuid();
    await this.db.transaction(async (tx) => {
      await enqueue(
        tx,
        {
          entity_type: 'reminder',
          entity_id: id,
          op_type: 'create',
          base_revision: null,
          label: 'Create reminder',
          data: {
            title: input.title,
            description: input.description ?? '',
            category: input.category ?? '',
            due_at: input.due_at,
            timezone: input.timezone,
            all_day: input.all_day ?? false,
            priority: input.priority ?? 1,
            ...(input.recurrence ? { recurrence: input.recurrence } : {}),
            ...(input.kind && input.kind !== 'reminder'
              ? { kind: input.kind, details: input.details ?? {} }
              : {}),
            ...(input.enabled === false ? { enabled: false } : {}),
          },
        },
        this.clock,
      );
      await reapplyReminder(tx, id, this.nowIso());
    });
    this.hooks.afterLocalChange('create');
    return id;
  }

  private async mutateReminder(
    id: string,
    patch: ReminderPatch,
    label: string,
    reason: string,
    opts: ActionOptions = {},
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      const row = await getReminder(tx, id);
      if (!row) throw new LocalActionError('This reminder no longer exists.');
      await enqueue(
        tx,
        {
          entity_type: 'reminder',
          entity_id: id,
          op_type: 'update',
          base_revision: row.revision,
          data: patch as Record<string, unknown>,
          label,
          op_id: opts.opId,
        },
        this.clock,
      );
      await reapplyReminder(tx, id, this.nowIso());
      await opts.inTx?.(tx);
    });
    this.hooks.afterLocalChange(reason);
  }

  update(id: string, patch: ReminderPatch): Promise<void> {
    return this.mutateReminder(id, patch, 'Edit reminder', 'update');
  }

  async remove(id: string): Promise<void> {
    await this.db.transaction(async (tx) => {
      const row = await getReminder(tx, id);
      if (!row) return;
      await enqueue(
        tx,
        {
          entity_type: 'reminder',
          entity_id: id,
          op_type: 'delete',
          base_revision: row.revision,
          data: {},
          label: 'Delete reminder',
        },
        this.clock,
      );
      await reapplyReminder(tx, id, this.nowIso());
    });
    this.hooks.afterLocalChange('delete');
  }

  /** Switch a reminder on/off without losing it: a disabled reminder never notifies. */
  setEnabled(id: string, enabled: boolean): Promise<void> {
    return this.mutateReminder(
      id,
      { enabled },
      enabled ? 'Enable reminder' : 'Disable reminder',
      'enable',
    );
  }

  reschedule(
    id: string,
    to: { due_at: string; timezone?: string; all_day?: boolean },
  ): Promise<void> {
    return this.mutateReminder(id, { ...to, snoozed_until: null }, 'Reschedule', 'reschedule');
  }

  // ------------------------------------------------------------------ items (one-time reminders or occurrences)

  private async mutateOccurrence(
    item: OccurrenceItem,
    patch: OccurrencePatch,
    label: string,
    reason: string,
    opts: ActionOptions = {},
  ): Promise<void> {
    await this.db.transaction(async (tx) => {
      await enqueue(
        tx,
        {
          entity_type: 'occurrence',
          entity_id: item.occurrence_id,
          op_type: 'update',
          base_revision: item.base_revision,
          data: { series_id: item.series_id, original_start: item.original_start, ...patch },
          label,
          op_id: opts.opId,
        },
        this.clock,
      );
      await reapplyOccurrence(tx, item.occurrence_id, this.nowIso());
      await opts.inTx?.(tx);
    });
    this.hooks.afterLocalChange(reason);
  }

  private requireActive(item: OccurrenceItem, what: string) {
    if (item.status !== 'active') {
      throw new LocalActionError(`Only an active reminder can be ${what}.`);
    }
  }

  async complete(item: OccurrenceItem, opts: ActionOptions = {}): Promise<void> {
    if (item.status === 'completed') return;
    if (item.status === 'skipped')
      throw new LocalActionError('Reopen this occurrence before completing it.');
    if (item.recurring)
      return this.mutateOccurrence(
        item,
        { status: 'completed' },
        'Complete occurrence',
        'complete',
        opts,
      );
    return this.mutateReminder(
      item.reminder_id,
      { is_completed: true },
      'Complete reminder',
      'complete',
      opts,
    );
  }

  async reopen(item: OccurrenceItem, opts: ActionOptions = {}): Promise<void> {
    if (item.status === 'active') return;
    if (item.recurring)
      return this.mutateOccurrence(item, { status: 'active' }, 'Reopen occurrence', 'reopen', opts);
    return this.mutateReminder(
      item.reminder_id,
      { is_completed: false },
      'Reopen reminder',
      'reopen',
      opts,
    );
  }

  async skip(item: OccurrenceItem, opts: ActionOptions = {}): Promise<void> {
    if (!item.recurring)
      throw new LocalActionError('Only occurrences of a repeating reminder can be skipped.');
    if (item.status === 'skipped') return;
    if (item.status === 'completed')
      throw new LocalActionError('Reopen this occurrence before skipping it.');
    return this.mutateOccurrence(item, { status: 'skipped' }, 'Skip occurrence', 'skip', opts);
  }

  /** Snooze moves only THIS item's notification time. For a series it is a per-occurrence override. */
  async snooze(item: OccurrenceItem, untilIso: string, opts: ActionOptions = {}): Promise<void> {
    this.requireActive(item, 'snoozed');
    if (item.recurring) {
      return this.mutateOccurrence(
        item,
        { snoozed_until: untilIso },
        'Snooze occurrence',
        'snooze',
        opts,
      );
    }
    return this.mutateReminder(
      item.reminder_id,
      { snoozed_until: untilIso },
      'Snooze reminder',
      'snooze',
      opts,
    );
  }
}
