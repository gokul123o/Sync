import {
  effectiveDoseStatus,
  listAdherence,
  listItems,
  type AdherenceRow,
  type DoseStatus,
} from '@/db/repo';
import type { Db } from '@/db/types';
import type { OccurrenceItem, ReminderRow } from './model';

/** Platform-independent read models for the specialised screens (Android and Windows share them). */

/** Medication rows that belong to the same medication (shared group id; a lone row is its own group). */
export function groupMedication(rows: ReminderRow[]): ReminderRow[][] {
  const groups = new Map<string, ReminderRow[]>();
  for (const r of rows) {
    const g = typeof r.details.group_id === 'string' ? r.details.group_id : r.id;
    groups.set(g, [...(groups.get(g) ?? []), r]);
  }
  return [...groups.values()].map((g) => g.sort((a, b) => a.due_at.localeCompare(b.due_at)));
}

/** The rows to edit when opening `id`: its whole medication group, or just that one row. */
export function groupMedicationRows(rows: ReminderRow[], id: string): ReminderRow[] {
  const row = rows.find((r) => r.id === id);
  if (!row) return [];
  if (row.kind !== 'medication') return [row];
  return groupMedication(rows).find((g) => g.some((r) => r.id === id)) ?? [row];
}

export interface Dose {
  occurrenceId: string;
  medicationId: string;
  name: string;
  scheduledAt: string;
  status: DoseStatus;
  events: AdherenceRow[];
}

/** One row per scheduled dose with its effective status, newest dose first. History is read-only. */
export async function listDoses(db: Db, fromIso?: string, toIso?: string): Promise<Dose[]> {
  const events = await listAdherence(db, { fromIso, toIso, limit: 2000 });
  const byDose = new Map<string, AdherenceRow[]>();
  for (const e of events) byDose.set(e.occurrence_id, [...(byDose.get(e.occurrence_id) ?? []), e]);
  return [...byDose.values()]
    .map((evs) => ({
      occurrenceId: evs[0].occurrence_id,
      medicationId: evs[0].medication_id,
      name: evs[0].medication_name,
      scheduledAt: evs[0].scheduled_at,
      status: effectiveDoseStatus(evs),
      events: [...evs].sort((a, b) => a.occurred_at.localeCompare(b.occurred_at)),
    }))
    .sort((a, b) => b.scheduledAt.localeCompare(a.scheduledAt));
}

/** Doses of enabled medications still waiting for an explicit action (3 days back, 2 days ahead). */
export async function actionableDoses(db: Db, nowMs: number): Promise<OccurrenceItem[]> {
  const items = await listItems(db, {
    status: 'active',
    from: new Date(nowMs - 3 * 24 * 3600_000).toISOString(),
    to: new Date(nowMs + 2 * 24 * 3600_000).toISOString(),
    limit: 200,
  });
  return items.filter((i) => i.kind === 'medication' && i.enabled);
}

/** Enabled alarms whose time passed unacknowledged: shown to the user, never re-notified in bulk. */
export async function missedAlarms(db: Db, nowMs: number): Promise<OccurrenceItem[]> {
  const items = await listItems(db, {
    status: 'active',
    overdueBefore: new Date(nowMs).toISOString(),
    limit: 200,
  });
  return items.filter((i) => i.kind === 'alarm' && i.enabled);
}

/** Group doses by local calendar day (YYYY-MM-DD in `tz`) for the history screen. */
export function groupByDay<T extends { scheduledAt: string }>(
  doses: T[],
  dayOf: (iso: string) => string,
): [string, T[]][] {
  const m = new Map<string, T[]>();
  for (const d of doses) {
    const k = dayOf(d.scheduledAt);
    m.set(k, [...(m.get(k) ?? []), d]);
  }
  return [...m.entries()];
}
