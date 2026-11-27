import { API_URL } from '@/config';
import { createHttp, type Http } from '@/api/http';
import { Session, type TokenStore } from '@/auth/session';
import { migrate } from '@/db/migrations';
import { getKv, setKv, wipeAll } from '@/db/repo';
import type { Db } from '@/db/types';
import { AdherenceService } from '@/domain/adherenceService';
import { ReminderService } from '@/domain/reminderService';
import type { NotificationPort } from '@/notifications/port';
import { Reconciler } from '@/notifications/reconciler';
import { SyncEngine } from '@/sync/engine';
import { nextRetryAt, type Clock } from '@/sync/outbox';
import { emitDataChanged } from '~/events';

export interface ServiceDeps {
  db: Db;
  store: TokenStore;
  port: NotificationPort;
  fetchImpl: typeof fetch;
  baseUrl?: string;
  deviceName?: () => string;
  /** Platform reported to the backend (default windows). Tests use android to simulate the phone. */
  platform?: 'android' | 'windows' | 'other';
  clock?: Clock;
}

export interface Services {
  db: Db;
  http: Http;
  session: Session;
  engine: SyncEngine;
  reconciler: Reconciler;
  reminders: ReminderService;
  adherence: AdherenceService;
  port: NotificationPort;
  clock: Clock;
  baseUrl: string;
  /** Reconcile notifications and try to sync after a local mutation. */
  afterLocalChange: (reason: string) => void;
  /** Sync now; afterwards schedules a retry for operations that are backing off. */
  syncNow: (reason: string) => ReturnType<SyncEngine['syncNow']>;
  /** Make sure local data belongs to `userId`; wipes it when a different account signs in. */
  adoptUser: (userId: string) => Promise<void>;
  /** Remove every notification we scheduled (sign-out, account switch). */
  cancelAllNotifications: () => Promise<void>;
  /** Stop timers owned by the services. */
  dispose: () => void;
}

export const systemClock: Clock = {
  now: () => Date.now(),
  random: () => Math.random(),
  uuid: () => crypto.randomUUID(),
};

/** Pure composition root: everything platform-specific is injected, so it is testable end to end. */
export async function buildServices(deps: ServiceDeps): Promise<Services> {
  const { db, store, port, fetchImpl } = deps;
  const clock = deps.clock ?? systemClock;
  const baseUrl = (deps.baseUrl ?? API_URL).replace(/\/+$/, '');
  await migrate(db);

  const session = new Session({
    store,
    baseUrl,
    deviceName: deps.deviceName ?? (() => 'Windows PC'),
    platform: deps.platform ?? 'windows',
    fetchImpl,
  });
  const http = createHttp({
    baseUrl,
    fetchImpl,
    getAccessToken: session.getAccessToken,
    refreshAccessToken: session.refreshAccessToken,
  });
  const sweeps: (() => Promise<unknown>)[] = [];
  const reconciler = new Reconciler(db, port, clock, emitDataChanged, {
    platform: deps.platform ?? 'windows',
    sweeps: [() => Promise.all(sweeps.map((s) => s()))],
  });
  const engine = new SyncEngine({
    db,
    http,
    getDeviceId: session.getDeviceId,
    clock,
    onDataChanged: emitDataChanged,
    reconcile: async (reason) => {
      await reconciler.request(reason);
    },
  });

  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let disposed = false;
  const scheduleRetry = async () => {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    if (disposed) return;
    const at = await nextRetryAt(db);
    if (at === null || !(await session.isSignedIn())) return;
    const delay = Math.min(Math.max(at - clock.now(), 1_000), 15 * 60_000);
    retryTimer = setTimeout(() => void syncNow('retry').catch(() => undefined), delay);
  };
  const syncNow: Services['syncNow'] = async (reason) => {
    const out = await engine.syncNow(reason);
    void scheduleRetry();
    return out;
  };

  const reminders = new ReminderService(db, clock, { afterLocalChange: (r) => svc.afterLocalChange(r) });
  const adherence = new AdherenceService(db, clock, reminders, {
    afterLocalChange: (r) => svc.afterLocalChange(r),
  });
  sweeps.push(() => adherence.sweepMissed());

  const svc: Services = {
    db,
    http,
    session,
    engine,
    reconciler,
    port,
    clock,
    baseUrl,
    reminders,
    adherence,
    afterLocalChange: (reason) => {
      emitDataChanged();
      void reconciler.request(`local:${reason}`).catch(() => undefined);
      void session.isSignedIn().then(async (ok) => {
        if (ok) await syncNow(`local:${reason}`).catch(() => undefined);
      });
    },
    syncNow,
    cancelAllNotifications: async () => {
      for (const s of await port.listScheduled()) {
        if (s.identifier.startsWith('occ:')) await port.cancel(s.identifier);
      }
    },
    adoptUser: async (userId) => {
      const current = await getKv(db, 'user_id');
      if (current && current !== userId) {
        // A different account signs in on this PC: its data and alerts must not leak into the new one.
        await wipeAll(db);
        await svc.cancelAllNotifications();
      }
      await setKv(db, 'user_id', userId);
      emitDataChanged();
    },
    dispose: () => {
      disposed = true;
      if (retryTimer) clearTimeout(retryTimer);
      retryTimer = null;
    },
  };
  return svc;
}
