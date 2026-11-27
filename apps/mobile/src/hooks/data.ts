import { useCallback, useEffect, useState } from 'react';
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
import { onDataChanged } from '@/events';
import { exactAlarm } from '@/native/exactAlarm';
import { getServices, type Services } from '@/services';
import { getSettings } from '@/settings';
import { useUi } from '@/store/ui';

const DAY = 24 * 3600_000;

/** Services are created lazily (SQLite open + migrations). */
export function useServices(): Services | null {
  const { data } = useQuery({
    queryKey: ['services'],
    queryFn: getServices,
    staleTime: Infinity,
    gcTime: Infinity,
  });
  return data ?? null;
}

/** Any local data change (user action, sync, pull) refetches every query that reads SQLite. */
export function useInvalidateOnDataChange() {
  const qc = useQueryClient();
  useEffect(
    () =>
      onDataChanged(() => {
        void qc.invalidateQueries({ predicate: (q) => q.queryKey[0] !== 'services' });
      }),
    [qc],
  );
}

export function useDashboard() {
  const s = useServices();
  return useQuery({
    queryKey: ['dashboard'],
    enabled: !!s,
    queryFn: async () => {
      const now = Date.now();
      const iso = new Date(now).toISOString();
      const overdue = await listItems(s!.db, { status: 'active', overdueBefore: iso, limit: 100 });
      const upcoming = (
        await listItems(s!.db, {
          status: 'active',
          from: iso,
          to: new Date(now + 7 * DAY).toISOString(),
          limit: 100,
        })
      ).filter((i) => i.overdue_at > iso);
      return { overdue, upcoming };
    },
  });
}

/** Items (all statuses) whose effective time falls in [from, to). Backs calendar and agenda views. */
export function useItemsInRange(from: string, to: string, limit = 500) {
  const s = useServices();
  return useQuery({
    queryKey: ['items-range', from, to, limit],
    enabled: !!s,
    queryFn: () => listItems(s!.db, { from, to, limit }),
  });
}

export function useReminderList(filter: {
  search: string;
  category: string;
  status: 'all' | 'active';
}) {
  const s = useServices();
  return useInfiniteQuery({
    queryKey: ['reminders', filter],
    enabled: !!s,
    initialPageParam: 0,
    queryFn: ({ pageParam }) =>
      listReminders(s!.db, {
        search: filter.search || undefined,
        category: filter.category || undefined,
        completed: filter.status === 'active' ? false : undefined,
        limit: 40,
        offset: pageParam,
      }),
    getNextPageParam: (last, all) => (last.length === 40 ? all.length * 40 : undefined),
  });
}

export function useCategories() {
  const s = useServices();
  return useQuery({ queryKey: ['categories'], enabled: !!s, queryFn: () => listCategories(s!.db) });
}

export function useCompletedList() {
  const s = useServices();
  return useInfiniteQuery({
    queryKey: ['completed'],
    enabled: !!s,
    initialPageParam: 0,
    queryFn: ({ pageParam }) => listCompletedItems(s!.db, 40, pageParam),
    getNextPageParam: (last, all) => (last.length === 40 ? all.length * 40 : undefined),
  });
}

export function useReminderDetail(id: string) {
  const s = useServices();
  return useQuery({
    queryKey: ['reminder', id],
    enabled: !!s,
    queryFn: async () => {
      const row = await getReminder(s!.db, id);
      if (!row) return null;
      const ops = (await listOutbox(s!.db)).filter(
        (o) => o.entity_id === id || (o.data as { series_id?: string }).series_id === id,
      );
      const server = await getServerReminder(s!.db, id);
      const occurrences = row.recurrence
        ? await listSeriesOccurrences(s!.db, id, new Date(Date.now() - DAY).toISOString(), 8)
        : [];
      const item = !row.recurrence
        ? ((await listItems(s!.db, {})).find((i) => i.occurrence_id === id) ?? null)
        : null;
      return { row, ops, server, occurrences, item };
    },
  });
}

export interface SyncStatus {
  signedIn: boolean;
  lastSyncAt: number | null;
  lastError: string | null;
  cursor: string | null;
  deviceRevoked: boolean;
  counts: { pending: number; conflict: number; rejected: number; blocked: number };
  ops: Awaited<ReturnType<typeof listOutbox>>;
  lastOccRefresh: number | null;
}

export function useSyncStatus() {
  const s = useServices();
  return useQuery<SyncStatus>({
    queryKey: ['sync-status'],
    enabled: !!s,
    queryFn: async () => {
      const db = s!.db;
      const n = (v: string | null) => (v ? Number(v) : null);
      return {
        signedIn: await s!.session.isSignedIn(),
        lastSyncAt: n(await getKv(db, 'last_sync_at')),
        lastError: await getKv(db, 'last_sync_error'),
        cursor: await getKv(db, 'cursor'),
        deviceRevoked: (await getKv(db, 'device_revoked')) === '1',
        counts: await countOutbox(db),
        ops: await listOutbox(db),
        lastOccRefresh: n(await getKv(db, 'last_occ_refresh')),
      };
    },
  });
}

export interface NotificationStatus {
  permission: 'granted' | 'denied' | 'undetermined';
  canAskAgain: boolean;
  scheduledCount: number;
  lastReconcileAt: number | null;
  lastError: string | null;
  exactAlarm: boolean | null;
  exactAlarmAvailable: boolean;
  batteryOptimizationIgnored: boolean | null;
  settings: Awaited<ReturnType<typeof getSettings>>;
}

export function useNotificationStatus() {
  const s = useServices();
  return useQuery<NotificationStatus>({
    queryKey: ['notification-status'],
    enabled: !!s,
    queryFn: async () => {
      const db = s!.db;
      const perm = await s!.port.getPermission();
      return {
        permission: perm.status,
        canAskAgain: perm.canAskAgain,
        // Ask the OS, not SQLite: the OS is the only source of truth for what is scheduled.
        scheduledCount: (await s!.port.listScheduled()).filter((x) =>
          x.identifier.startsWith('occ:'),
        ).length,
        lastReconcileAt: Number((await getKv(db, 'last_reconcile_at')) ?? '0') || null,
        lastError: await getKv(db, 'last_sched_error'),
        exactAlarm: exactAlarm.canScheduleExactAlarms(),
        exactAlarmAvailable: exactAlarm.isAvailable,
        batteryOptimizationIgnored: exactAlarm.isIgnoringBatteryOptimizations(),
        settings: await getSettings(db),
      };
    },
  });
}

/** Runs an async user action with a busy flag and an error toast. */
export function useAction<A extends unknown[]>(
  fn: (...args: A) => Promise<unknown>,
  success?: string,
) {
  const [busy, setBusy] = useState(false);
  const toast = useUi((st) => st.showToast);
  const run = useCallback(
    async (...args: A) => {
      setBusy(true);
      try {
        await fn(...args);
        if (success) toast(success);
      } catch (e) {
        toast(e instanceof Error ? e.message : 'Something went wrong', 'error');
      } finally {
        setBusy(false);
      }
    },
    [fn, success, toast],
  );
  return { run, busy };
}
