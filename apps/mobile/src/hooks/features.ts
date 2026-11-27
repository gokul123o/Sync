import { useQuery } from '@tanstack/react-query';
import type { ReminderKind } from '@/api/types';
import { getReminder, listReminders } from '@/db/repo';
import { actionableDoses, listDoses, missedAlarms } from '@/domain/featureQueries';
import { useServices } from './data';

/** All reminders of one specialised kind (including switched-off ones), soonest first. */
export function useKindRows(kind: ReminderKind) {
  const s = useServices();
  return useQuery({
    queryKey: ['kind-rows', kind],
    enabled: !!s,
    queryFn: () => listReminders(s!.db, { kind, limit: 500 }),
  });
}

export function useReminderRow(id: string | undefined) {
  const s = useServices();
  return useQuery({
    queryKey: ['reminder-row', id],
    enabled: !!s && !!id,
    queryFn: async () => (await getReminder(s!.db, id!)) ?? null,
  });
}

export function useDoseHistory(fromIso?: string, toIso?: string) {
  const s = useServices();
  return useQuery({
    queryKey: ['doses', fromIso, toIso],
    enabled: !!s,
    queryFn: () => listDoses(s!.db, fromIso, toIso),
  });
}

export function useMedicationDoses() {
  const s = useServices();
  return useQuery({
    queryKey: ['med-doses'],
    enabled: !!s,
    queryFn: () => actionableDoses(s!.db, Date.now()),
  });
}

export function useMissedAlarms() {
  const s = useServices();
  return useQuery({
    queryKey: ['missed-alarms'],
    enabled: !!s,
    queryFn: () => missedAlarms(s!.db, Date.now()),
  });
}
