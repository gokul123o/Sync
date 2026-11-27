import type { AdherenceStatus } from '@/api/types';
import {
  adherenceForOccurrence,
  effectiveDoseStatus,
  listItems,
  putLocalAdherence,
} from '@/db/repo';
import type { Db } from '@/db/types';
import { Clock, enqueue } from '@/sync/outbox';
import { deterministicUuid } from './ids';
import type { OccurrenceItem } from './model';
import { LocalActionError, type ActionOptions, type ReminderService } from './reminderService';
import { toIsoUtc } from './time';

/** Lowest-level facts the user (or the sweep) can record about a dose. */
export type DoseAction = 'taken' | 'skipped' | 'snoozed';

export interface MedicationDetails {
  hide_on_lock_screen: boolean;
  missed_after_minutes: number;
  snooze_minutes: number;
  group_id: string | null;
}

export function medicationDetails(item: Pick<OccurrenceItem, 'details'>): MedicationDetails {
  const d = item.details as Partial<MedicationDetails>;
  return {
    hide_on_lock_screen: d.hide_on_lock_screen === true,
    missed_after_minutes: typeof d.missed_after_minutes === 'number' ? d.missed_after_minutes : 120,
    snooze_minutes: typeof d.snooze_minutes === 'number' ? d.snooze_minutes : 10,
    group_id: typeof d.group_id === 'string' ? d.group_id : null,
  };
}

/** Deterministic event id: the same dose + status is ONE event on every device and after every retry. */
export function adherenceEventId(
  occurrenceId: string,
  status: AdherenceStatus,
  extra = '',
): string {
  return deterministicUuid(`adh|${occurrenceId}|${status}${extra ? `|${extra}` : ''}`);
}

export interface AdherenceHooks {
  afterLocalChange: (reason: string) => void;
}

/**
 * Records medication history. Rules (docs/phase-5-features.md):
 *  - history is append-only: an event is never edited or removed, not even by editing/deleting the schedule;
 *  - only an explicit action creates Taken/Skipped/Snoozed. A dismissed notification creates NOTHING;
 *  - the event and the occurrence's operational state commit in ONE transaction with their outbox ops.
 */
export class AdherenceService {
  constructor(
    private db: Db,
    private clock: Clock,
    private reminders: ReminderService,
    private hooks: AdherenceHooks,
  ) {}

  private requireMedication(item: OccurrenceItem) {
    if (item.kind !== 'medication' || !item.recurring)
      throw new LocalActionError('This is not a medication dose.');
  }

  /** Enqueue the event + optimistic row. MUST run inside the caller's transaction. */
  private async writeEvent(
    tx: Db,
    item: OccurrenceItem,
    status: AdherenceStatus,
    opts: { opId?: string; snoozedUntil?: string | null; occurredAtMs?: number },
  ): Promise<void> {
    const occurredAt = toIsoUtc(opts.occurredAtMs ?? this.clock.now());
    const id = adherenceEventId(item.occurrence_id, status, opts.snoozedUntil ?? '');
    const data = {
      medication_id: item.reminder_id,
      medication_name: item.title,
      occurrence_id: item.occurrence_id,
      original_start: item.original_start,
      scheduled_at: item.scheduled_at,
      status,
      occurred_at: occurredAt,
      ...(status === 'snoozed' ? { snoozed_until: opts.snoozedUntil } : {}),
    };
    await enqueue(
      tx,
      {
        entity_type: 'adherence',
        entity_id: id,
        op_type: 'create',
        base_revision: null,
        label: `Medication ${status}`,
        data,
        op_id: opts.opId ? deterministicUuid(`${opts.opId}|adherence`) : id,
      },
      this.clock,
    );
    await putLocalAdherence(tx, {
      id,
      medication_id: item.reminder_id,
      medication_name: item.title,
      occurrence_id: item.occurrence_id,
      original_start: item.original_start,
      scheduled_at: item.scheduled_at,
      status,
      occurred_at: occurredAt,
      snoozed_until: status === 'snoozed' ? (opts.snoozedUntil ?? null) : null,
    });
  }

  async record(
    item: OccurrenceItem,
    action: DoseAction,
    opts: ActionOptions & { snoozeUntilIso?: string } = {},
  ): Promise<void> {
    this.requireMedication(item);
    if (action === 'snoozed' && !opts.snoozeUntilIso)
      throw new LocalActionError('A snooze needs a time.');
    const inTx = async (tx: Db) => {
      await this.writeEvent(tx, item, action, {
        opId: opts.opId,
        snoozedUntil: opts.snoozeUntilIso ?? null,
      });
    };
    if (action === 'taken') {
      await this.reminders.complete(item, { opId: opts.opId, inTx });
    } else if (action === 'skipped') {
      await this.reminders.skip(item, { opId: opts.opId, inTx });
    } else {
      await this.reminders.snooze(item, opts.snoozeUntilIso!, { opId: opts.opId, inTx });
    }
  }

  /**
   * Record doses that became overdue without any explicit action as Missed. Idempotent (deterministic
   * ids), bounded (3 days back, 200 doses) and it never completes or hides the dose: a late Taken
   * afterwards is still possible and keeps both facts.
   */
  async sweepMissed(lookbackDays = 3): Promise<number> {
    const now = this.clock.now();
    const items = await listItems(this.db, {
      status: 'active',
      from: new Date(now - lookbackDays * 24 * 3600_000).toISOString(),
      to: new Date(now).toISOString(),
      limit: 200,
    });
    let recorded = 0;
    for (const item of items) {
      if (item.kind !== 'medication' || !item.enabled) continue;
      const { missed_after_minutes } = medicationDetails(item);
      if (Date.parse(item.effective_at) + missed_after_minutes * 60_000 > now) continue;
      const existing = await adherenceForOccurrence(this.db, item.occurrence_id);
      const status = effectiveDoseStatus(existing);
      if (status === 'taken' || status === 'skipped' || status === 'missed') continue;
      await this.db.transaction((tx) =>
        this.writeEvent(tx, item, 'missed', {
          occurredAtMs: Date.parse(item.effective_at) + missed_after_minutes * 60_000,
        }),
      );
      recorded++;
    }
    if (recorded > 0) this.hooks.afterLocalChange('missed');
    return recorded;
  }
}
