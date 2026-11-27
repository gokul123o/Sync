import * as Notifications from 'expo-notifications';
import NetInfo from '@react-native-community/netinfo';
import { AppState, type AppStateStatus } from 'react-native';
import { registerBackgroundSync } from '@/background';
import { getKv, setKv } from '@/db/repo';
import { deviceTimeZone } from '@/domain/time';
import { handleNotificationResponse, routeForOutcome } from '@/notifications/response';
import { getServices } from '@/services';
import { getSettings } from '@/settings';
import { useUi } from '@/store/ui';

type Navigate = (path: string) => void;

// Registration guards: listeners are created exactly once per JS runtime, however often the root
// layout re-mounts (fast refresh, navigation resets), so notification events are never handled twice.
let started = false;
let responseSub: Notifications.EventSubscription | null = null;
let appStateSub: { remove(): void } | null = null;
let netUnsub: (() => void) | null = null;
let navigate: Navigate | null = null;
let lastNet: boolean | null = null;

export function setNavigator(fn: Navigate | null) {
  navigate = fn;
}

async function processResponse(response: Notifications.NotificationResponse) {
  const s = await getServices();
  const outcome = await handleNotificationResponse(response, {
    db: s.db,
    service: s.reminders,
    adherence: s.adherence,
    now: Date.now,
    snoozeMinutes: async () => (await getSettings(s.db)).snoozeMinutes,
  });
  const ui = useUi.getState();
  if (outcome.kind === 'open') navigate?.(routeForOutcome(outcome));
  else if (outcome.kind === 'snoozed') ui.showToast('Snoozed');
  else if (outcome.kind === 'completed') ui.showToast('Marked complete');
  else if (outcome.kind === 'taken') ui.showToast('Recorded as taken');
  else if (outcome.kind === 'skipped') ui.showToast('Recorded as skipped');
  else if (outcome.kind === 'failed') ui.showToast(`Action failed: ${outcome.error}`, 'error');
  await Notifications.clearLastNotificationResponseAsync().catch(() => undefined);
}

async function onForeground() {
  const s = await getServices();
  const tz = deviceTimeZone();
  const previous = await getKv(s.db, 'device_tz');
  await setKv(s.db, 'device_tz', tz);
  // Foreground = cheap, bounded re-check: covers permission changes made in system settings,
  // device time-zone/clock changes, and horizon advancement.
  void s.reconciler.request(previous && previous !== tz ? 'timezone_changed' : 'foreground');
  if (await s.session.isSignedIn()) void s.syncNow('foreground').catch(() => undefined);
}

export async function startRuntime(): Promise<void> {
  if (started) return;
  started = true;

  Notifications.setNotificationHandler({
    handleNotification: async () => ({
      shouldShowBanner: true,
      shouldShowList: true,
      shouldPlaySound: true,
      shouldSetBadge: false,
    }),
  });

  const s = await getServices();
  await s.port.ensureChannels().catch((e) => console.warn('channels', e));

  responseSub = Notifications.addNotificationResponseReceivedListener((r) => {
    void processResponse(r).catch((e) => console.warn('notification response failed', e));
  });
  // Cold start from a notification tap/action.
  const initial = await Notifications.getLastNotificationResponseAsync();
  if (initial) void processResponse(initial).catch(() => undefined);

  appStateSub = AppState.addEventListener('change', (st: AppStateStatus) => {
    if (st === 'active') void onForeground();
  });

  netUnsub = NetInfo.addEventListener((state) => {
    const online = !!state.isConnected && state.isInternetReachable !== false;
    useUi.getState().setOnline(online);
    if (online && lastNet === false) {
      void getServices().then(async (svc) => {
        if (await svc.session.isSignedIn()) await svc.syncNow('reconnect').catch(() => undefined);
      });
    }
    lastNet = online;
  });

  await registerBackgroundSync();
  await onForeground(); // startup: reconcile + sync
}

/** For tests / explicit teardown. */
export function stopRuntime() {
  responseSub?.remove();
  appStateSub?.remove();
  netUnsub?.();
  responseSub = appStateSub = null;
  netUnsub = null;
  started = false;
}
