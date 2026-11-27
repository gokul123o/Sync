import { getKv, getJson, setKv, setJson } from '@/db/repo';
import { deviceTimeZone } from '@/domain/time';
import { handleNotificationResponse, routeForOutcome, type ResponseOutcome } from '@/notifications/response';
import { getSettings } from '@/settings';
import { parseActivationUrl, toResponse } from '~/notifications/activation';
import { RealtimeClient, toWebSocketUrl, type Connector, type RealtimeState } from '~/realtime';
import type { Services } from '~/services';

export interface DesktopSettings {
  /** Close button hides the window to the tray instead of quitting. Default off. */
  closeToTray: boolean;
}
export const DEFAULT_DESKTOP_SETTINGS: DesktopSettings = { closeToTray: false };

export async function getDesktopSettings(services: Pick<Services, 'db'>): Promise<DesktopSettings> {
  return {
    ...DEFAULT_DESKTOP_SETTINGS,
    ...(await getJson<Partial<DesktopSettings>>(services.db, 'desktop_settings', {})),
  };
}

export async function saveDesktopSettings(
  services: Pick<Services, 'db'>,
  patch: Partial<DesktopSettings>,
): Promise<DesktopSettings> {
  const next = { ...(await getDesktopSettings(services)), ...patch };
  await setJson(services.db, 'desktop_settings', next);
  return next;
}

/** Everything the runtime needs from the shell (Tauri in the app, fakes in tests). */
export interface Platform {
  onOpenUrl(cb: (urls: string[]) => void): Promise<() => void>;
  getCurrentUrls(): Promise<string[] | null>;
  onTraySync(cb: () => void): Promise<() => void>;
  setCloseToTray(enabled: boolean): Promise<void>;
  showWindow(): Promise<void>;
  connector: Connector;
}

export interface RuntimeUi {
  navigate(path: string): void;
  toast(text: string, tone?: 'info' | 'error'): void;
  setOnline(online: boolean): void;
  setRealtime(state: RealtimeState): void;
}

export interface RuntimeOptions {
  services: Services;
  platform: Platform;
  ui: RuntimeUi;
  /** Test hooks. */
  now?: () => number;
  intervals?: { reconcileMs: number; pollConnectedMs: number; pollDisconnectedMs: number; tickMs: number };
}

const DEFAULT_INTERVALS = {
  reconcileMs: 15 * 60_000, // slides the scheduling horizon while the app runs
  pollConnectedMs: 10 * 60_000,
  pollDisconnectedMs: 60_000,
  tickMs: 30_000, // resume-from-sleep / clock-jump detection
};

let active: { stop: () => void } | null = null;

/**
 * Registers every listener and timer exactly once. Calling it again first tears down the previous
 * registration, so hot reloads and remounts can never produce duplicate handlers or loops.
 * Returns the stop function (graceful shutdown).
 */
export async function startRuntime(opts: RuntimeOptions): Promise<() => void> {
  active?.stop();
  const { services: s, platform, ui } = opts;
  const now = opts.now ?? Date.now;
  const iv = opts.intervals ?? DEFAULT_INTERVALS;
  const cleanups: (() => void)[] = [];
  let stopped = false;
  let lastTick = now();

  const signedIn = () => s.session.isSignedIn();
  const sync = (reason: string) =>
    void signedIn().then(async (ok) => {
      if (ok) await s.syncNow(reason).catch(() => undefined);
    });

  // ----- notification activation (tap / Snooze / Complete) -----
  const handleUrl = async (raw: string): Promise<ResponseOutcome | null> => {
    const activation = parseActivationUrl(raw);
    if (!activation) return null; // invalid or foreign URL: ignored before anything happens
    const outcome = await handleNotificationResponse(toResponse(activation), {
      db: s.db,
      service: s.reminders,
      adherence: s.adherence,
      now,
      snoozeMinutes: async () => (await getSettings(s.db)).snoozeMinutes,
    });
    if (outcome.kind === 'open') {
      await platform.showWindow();
      ui.navigate(routeForOutcome(outcome));
    } else if (outcome.kind === 'snoozed') ui.toast('Snoozed');
    else if (outcome.kind === 'completed') ui.toast('Marked complete');
    else if (outcome.kind === 'taken') ui.toast('Recorded as taken');
    else if (outcome.kind === 'skipped') ui.toast('Recorded as skipped');
    else if (outcome.kind === 'failed') ui.toast(`Action failed: ${outcome.error}`, 'error');
    return outcome;
  };
  const handleUrls = (urls: string[] | null) => {
    for (const u of urls ?? []) void handleUrl(u).catch((e) => console.warn('activation failed', e));
  };
  cleanups.push(await platform.onOpenUrl(handleUrls));
  handleUrls(await platform.getCurrentUrls()); // launched by a toast click

  cleanups.push(await platform.onTraySync(() => sync('tray')));

  // ----- reconciliation triggers -----
  const foreground = async (reason: string) => {
    const tz = deviceTimeZone();
    const previous = await getKv(s.db, 'device_tz');
    await setKv(s.db, 'device_tz', tz);
    void s.reconciler.request(previous && previous !== tz ? 'timezone_changed' : reason);
    sync(reason);
  };
  const onFocus = () => void foreground('foreground').catch(() => undefined);
  const onVisible = () => {
    if (document.visibilityState === 'visible') onFocus();
  };
  window.addEventListener('focus', onFocus);
  document.addEventListener('visibilitychange', onVisible);
  cleanups.push(() => {
    window.removeEventListener('focus', onFocus);
    document.removeEventListener('visibilitychange', onVisible);
  });

  // ----- connectivity -----
  const onOnline = () => {
    ui.setOnline(true);
    sync('reconnect');
  };
  const onOffline = () => ui.setOnline(false);
  window.addEventListener('online', onOnline);
  window.addEventListener('offline', onOffline);
  cleanups.push(() => {
    window.removeEventListener('online', onOnline);
    window.removeEventListener('offline', onOffline);
  });
  ui.setOnline(navigator.onLine);

  // ----- realtime wake-ups (durable pull stays authoritative) -----
  const realtime = new RealtimeClient({
    url: toWebSocketUrl(s.baseUrl),
    connect: platform.connector,
    getToken: async () => {
      if (!(await signedIn())) return null;
      return s.session.getAccessToken();
    },
    onChangesAvailable: (reason) => sync(reason),
    onRevoked: () => {
      void setKv(s.db, 'device_revoked', '1');
      ui.toast('This device was removed from your account. Sign in again.', 'error');
    },
    onState: ui.setRealtime,
    getLocalCursor: async () => Number((await getKv(s.db, 'cursor')) ?? '0'),
  });
  const syncRealtime = async () => ((await signedIn()) ? realtime.start() : realtime.stop());
  cleanups.push(s.session.onChange(() => void syncRealtime()));
  cleanups.push(() => realtime.stop());

  // ----- timers: horizon sliding, sleep/resume detection, safety-net polling -----
  const timers: ReturnType<typeof setInterval>[] = [];
  timers.push(setInterval(() => void s.reconciler.request('interval'), iv.reconcileMs));
  timers.push(
    setInterval(() => {
      const t = now();
      const gap = t - lastTick;
      lastTick = t;
      // A gap much longer than the tick means the PC slept (or the clock jumped): re-check everything.
      if (gap > iv.tickMs * 4) void foreground('resume').catch(() => undefined);
    }, iv.tickMs),
  );
  let lastPoll = now();
  timers.push(
    setInterval(
      () => {
        const every = realtime.state === 'connected' ? iv.pollConnectedMs : iv.pollDisconnectedMs;
        if (now() - lastPoll >= every) {
          lastPoll = now();
          sync('poll');
        }
      },
      Math.min(iv.pollDisconnectedMs, 15_000),
    ),
  );
  cleanups.push(() => timers.forEach(clearInterval));

  // ----- startup -----
  await platform.setCloseToTray((await getDesktopSettings(s)).closeToTray);
  void s.reconciler.request('startup').catch(() => undefined);
  await syncRealtime();
  sync('startup');

  const stop = () => {
    if (stopped) return;
    stopped = true;
    cleanups
      .splice(0)
      .reverse()
      .forEach((c) => c());
    s.dispose();
    if (active?.stop === stop) active = null;
  };
  active = { stop };
  return stop;
}

export { handleNotificationResponse };
