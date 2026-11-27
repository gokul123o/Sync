import { createContext, useCallback, useContext, useEffect, useState } from 'react';
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query';
import {
  countOutbox,
  getKv,
  getReminder,
  getServerReminder,
  listCategories,
  listCompletedItems,
  listItems,
  listOutbox,
  listReminders,
  listSeriesOccurrences,
} from '@/db/repo';
import type { ReminderKind } from '@/api/types';
import { actionableDoses, listDoses, missedAlarms } from '@/domain/featureQueries';
import { getSettings } from '@/settings';
import { onDataChanged } from '~/events';
import { getDesktopSettings } from '~/runtime';
import type { Services } from '~/services';
import { ui } from '~/state';

const DAY = 24 * 3600_000;

export const ServicesContext = createContext<Services | null>(null);

export function useServices(): Services {
  const s = useContext(ServicesContext);
  if (!s) throw new Error('Services not ready');
  return s;
}

/** Any local data change (user action, sync, pull) refetches every query that reads SQLite. */
export function useInvalidateOnDataChange() {
  const qc = useQueryClient();
  useEffect(() => onDataChanged(() => void qc.invalidateQueries()), [qc]);
}

export function useDashboard() {
  const s = useServices();
  return useQuery({
    queryKey: ['dashboard'],
    queryFn: async () => {
      const now = Date.now();
      const iso = new Date(now).toISOString();
      const overdue = await listItems(s.db, { status: 'active', overdueBefore: iso, limit: 200 });
      const upcoming = (
        await listItems(s.db, { status: 'active', from: iso, to: new Date(now + 7 * DAY).toISOString(), limit: 200 })
      ).filter((i) => i.overdue_at > iso);
      return { overdue, upcoming };
    },
  });
}

/** Items (all statuses) whose effective time falls in [from, to). Backs calendar and agenda views. */
export function useItemsInRange(from: string, to: string, limit = 1000) {
  const s = useServices();
  return useQuery({
    queryKey: ['items-range', from, to, limit],
    queryFn: () => listItems(s.db, { from, to, limit }),
  });
}

export function useReminderList(filter: { search: string; category: string; status: 'all' | 'active' }) {
  const s = useServices();
  return useInfiniteQuery({
    queryKey: ['reminders', filter],
    initialPageParam: 0,
    queryFn: ({ pageParam }) =>
      listReminders(s.db, {
        search: filter.search || undefined,
        category: filter.category || undefined,
        completed: filter.status === 'active' ? false : undefined,
        limit: 50,
        offset: pageParam,
      }),
    getNextPageParam: (last, all) => (last.length === 50 ? all.length * 50 : undefined),
  });
}

export function useCategories() {
  const s = useServices();
  return useQuery({ queryKey: ['categories'], queryFn: () => listCategories(s.db) });
}

export function useCompletedList() {
  const s = useServices();
  return useInfiniteQuery({
    queryKey: ['completed'],
    initialPageParam: 0,
    queryFn: ({ pageParam }) => listCompletedItems(s.db, 50, pageParam),
    getNextPageParam: (last, all) => (last.length === 50 ? all.length * 50 : undefined),
  });
}

export function useReminderDetail(id: string) {
  const s = useServices();
  return useQuery({
    queryKey: ['reminder', id],
    enabled: !!id,
    queryFn: async () => {
      const row = await getReminder(s.db, id);
      if (!row) return null;
      const ops = (await listOutbox(s.db)).filter(
        (o) => o.entity_id === id || (o.data as { series_id?: string }).series_id === id,
      );
      const server = await getServerReminder(s.db, id);
      const occurrences = row.recurrence
        ? await listSeriesOccurrences(s.db, id, new Date(Date.now() - DAY).toISOString(), 10)
        : [];
      const item = !row.recurrence ? ((await listItems(s.db, {})).find((i) => i.occurrence_id === id) ?? null) : null;
      return { row, ops, server, occurrences, item };
    },
  });
}

export function useSyncStatus() {
  const s = useServices();
  return useQuery({
    queryKey: ['sync-status'],
    queryFn: async () => {
      const n = (v: string | null) => (v ? Number(v) : null);
      return {
        signedIn: await s.session.isSignedIn(),
        lastSyncAt: n(await getKv(s.db, 'last_sync_at')),
        lastError: await getKv(s.db, 'last_sync_error'),
        cursor: await getKv(s.db, 'cursor'),
        deviceRevoked: (await getKv(s.db, 'device_revoked')) === '1',
        counts: await countOutbox(s.db),
        ops: await listOutbox(s.db),
        lastOccRefresh: n(await getKv(s.db, 'last_occ_refresh')),
      };
    },
  });
}

export function useNotificationStatus() {
  const s = useServices();
  return useQuery({
    queryKey: ['notification-status'],
    queryFn: async () => {
      const perm = await s.port.getPermission();
      const scheduled = (await s.port.listScheduled()).filter((x) => x.identifier.startsWith('occ:'));
      return {
        permission: perm.status,
        // Ask the OS, not SQLite: Windows is the only source of truth for what is really scheduled.
        scheduledCount: scheduled.length,
        lastReconcileAt: Number((await getKv(s.db, 'last_reconcile_at')) ?? '0') || null,
        lastError: await getKv(s.db, 'last_sched_error'),
        settings: await getSettings(s.db),
        desktop: await getDesktopSettings(s),
      };
    },
  });
}

/** Runs an async user action with a busy flag and an error toast. */
export function useAction<A extends unknown[]>(fn: (...args: A) => Promise<unknown>, success?: string) {
  const [busy, setBusy] = useState(false);
  const run = useCallback(
    async (...args: A) => {
      setBusy(true);
      try {
        await fn(...args);
        if (success) ui.showToast(success);
      } catch (e) {
        ui.showToast(e instanceof Error ? e.message : 'Something went wrong', 'error');
      } finally {
        setBusy(false);
      }
    },
    [fn, success],
  );
  return { run, busy };
}

// ------------------------------------------------------------------ Phase 5: specialised reminders

export function useKindRows(kind: ReminderKind) {
  const s = useServices();
  return useQuery({ queryKey: ['kind-rows', kind], queryFn: () => listReminders(s.db, { kind, limit: 500 }) });
}

export function useDoseHistory(fromIso?: string, toIso?: string) {
  const s = useServices();
  return useQuery({ queryKey: ['doses', fromIso, toIso], queryFn: () => listDoses(s.db, fromIso, toIso) });
}

export function useMedicationDoses() {
  const s = useServices();
  return useQuery({ queryKey: ['med-doses'], queryFn: () => actionableDoses(s.db, Date.now()) });
}

export function useMissedAlarms() {
  const s = useServices();
  return useQuery({ queryKey: ['missed-alarms'], queryFn: () => missedAlarms(s.db, Date.now()) });
}
