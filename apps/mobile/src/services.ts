import * as Crypto from 'expo-crypto';
import * as Device from 'expo-device';
import { API_URL } from '@/config';
import { createHttp, type Http } from '@/api/http';
import { SecureTokenStore } from '@/auth/secureTokenStore';
import { Session } from '@/auth/session';
import { openExpoDb } from '@/db/expoDb';
import { migrate } from '@/db/migrations';
import { getKv, setKv, wipeAll } from '@/db/repo';
import type { Db } from '@/db/types';
import { AdherenceService } from '@/domain/adherenceService';
import { ReminderService } from '@/domain/reminderService';
import { emitDataChanged } from '@/events';
import { ExpoNotificationPort } from '@/notifications/expoPort';
import { Reconciler } from '@/notifications/reconciler';
import { SyncEngine } from '@/sync/engine';
import { nextRetryAt, type Clock } from '@/sync/outbox';

export interface Services {
  db: Db;
  http: Http;
  session: Session;
  engine: SyncEngine;
  reconciler: Reconciler;
  reminders: ReminderService;
  adherence: AdherenceService;
  port: ExpoNotificationPort;
  clock: Clock;
  /** Debounced "something changed locally": reconcile + try to sync. */
  afterLocalChange: (reason: string) => void;
  /** Sync now, then schedule a retry for ops that are backing off (foreground only). */
  syncNow: (reason: string) => ReturnType<SyncEngine['syncNow']>;
  /** Ensure local data belongs to `userId`; wipes it when a different user signs in. */
  adoptUser: (userId: string) => Promise<void>;
}

let instance: Promise<Services> | null = null;

export const systemClock: Clock = {
  now: () => Date.now(),
  random: () => Math.random(),
  uuid: () => Crypto.randomUUID(),
};

/** Lazily builds the app's singletons. Safe to call from UI, listeners and the headless background task. */
export function getServices(): Promise<Services> {
  if (!instance) {
    // A failed start must not be cached for the life of the process: forget it so the next call retries.
    instance = build().catch((e) => {
      instance = null;
      throw e;
    });
  }
  return instance;
}

async function build(): Promise<Services> {
  const db = await openExpoDb();
  await migrate(db);
  const session = new Session({
    store: new SecureTokenStore(),
    baseUrl: API_URL,
    deviceName: () => Device.deviceName ?? Device.modelName ?? 'Android phone',
  });
  const http = createHttp({
    baseUrl: API_URL,
    getAccessToken: session.getAccessToken,
    refreshAccessToken: session.refreshAccessToken,
  });
  const port = new ExpoNotificationPort();
  // Late-bound: the adherence service needs `reminders`, which needs `svc` (afterLocalChange).
  const sweeps: (() => Promise<unknown>)[] = [];
  const reconciler = new Reconciler(db, port, systemClock, emitDataChanged, {
    platform: 'android',
    sweeps: [() => Promise.all(sweeps.map((s) => s()))],
  });
  const engine = new SyncEngine({
    db,
    http,
    getDeviceId: session.getDeviceId,
    clock: systemClock,
    onDataChanged: emitDataChanged,
    reconcile: async (reason) => {
      await reconciler.request(reason);
    },
  });

  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  const scheduleRetry = async () => {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    const at = await nextRetryAt(db);
    if (at === null || !(await session.isSignedIn())) return;
    const delay = Math.min(Math.max(at - Date.now(), 1_000), 15 * 60_000);
    retryTimer = setTimeout(() => void syncNow('retry'), delay);
  };
  const syncNow = async (reason: string) => {
    const out = await engine.syncNow(reason);
    void scheduleRetry();
    return out;
  };

  const reminders = new ReminderService(db, systemClock, {
    afterLocalChange: (reason) => svc.afterLocalChange(reason),
  });

  const adherence = new AdherenceService(db, systemClock, reminders, {
    afterLocalChange: (reason) => svc.afterLocalChange(reason),
  });
  sweeps.push(() => adherence.sweepMissed());

  const svc: Services = {
    db,
    http,
    session,
    engine,
    reconciler,
    reminders,
    adherence,
    port,
    clock: systemClock,
    afterLocalChange: (reason) => {
      emitDataChanged();
      void reconciler.request(`local:${reason}`).catch(() => undefined);
      void session.isSignedIn().then(async (ok) => {
        if (ok) await syncNow(`local:${reason}`).catch(() => undefined);
      });
    },
    syncNow,
    adoptUser: async (userId) => {
      const current = await getKv(db, 'user_id');
      if (current && current !== userId) {
        // Another account signs in on this install: its data must not leak into the new account.
        await wipeAll(db);
        const all = await port.listScheduled();
        for (const s of all) if (s.identifier.startsWith('occ:')) await port.cancel(s.identifier);
      }
      await setKv(db, 'user_id', userId);
      emitDataChanged();
    },
  };
  return svc;
}
