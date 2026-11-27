import { useEffect, useState } from 'react';
import { HORIZON_OPTIONS, SNOOZE_OPTIONS, updateSettings } from '@/settings';
import { CHANNEL_SOUND, type DesiredNotification } from '@/notifications/planner';
import { useAction, useNotificationStatus, useServices, useSyncStatus } from '~/hooks';
import { saveDesktopSettings } from '~/runtime';
import { inTauri, launchAtLogin, tauriPlatform } from '~/tauriApp';
import { Banner, Button, Card, Chip, Loading, Pill } from '~/ui/components';

function ago(ms: number | null): string {
  if (!ms) return 'never';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

export function NotificationSettings() {
  const s = useServices();
  const status = useNotificationStatus();
  const sync = useSyncStatus();
  const [autostart, setAutostart] = useState<boolean | null>(null);
  const d = status.data;

  useEffect(() => {
    if (inTauri)
      void launchAtLogin
        .isEnabled()
        .then(setAutostart)
        .catch(() => setAutostart(null));
  }, []);

  const reconcile = useAction(async () => {
    const r = await s.reconciler.request('manual');
    if (r.errors.length) throw new Error(r.errors[0]);
  }, 'Notifications are up to date');
  const save = useAction(async (patch: Parameters<typeof updateSettings>[1]) => {
    await updateSettings(s.db, patch);
    await s.reconciler.request('settings_changed');
  });
  const saveDesktop = useAction(async (patch: { closeToTray: boolean }) => {
    await saveDesktopSettings(s, patch);
    await tauriPlatform.setCloseToTray(patch.closeToTray);
  });
  const toggleAutostart = useAction(async (on: boolean) => {
    await launchAtLogin.set(on);
    setAutostart(await launchAtLogin.isEnabled());
  });
  const test = useAction(async () => {
    const at = Date.now() + 5000;
    const n: DesiredNotification = {
      occurrenceId: '00000000-0000-4000-8000-000000000000',
      identifier: `test:${at}`,
      fireAt: at,
      reminderId: '00000000-0000-4000-8000-000000000000',
      reminderRevision: 0,
      title: 'LifeSync test notification',
      body: 'If you can see this, Windows notifications work for LifeSync.',
      channelId: CHANNEL_SOUND,
      fingerprint: 'test',
      kind: 'reminder',
      actions: 'standard',
      advance: '',
      data: {
        v: 1,
        occurrenceId: '00000000-0000-4000-8000-000000000000',
        reminderId: '00000000-0000-4000-8000-000000000000',
        seriesId: null,
        recurring: false,
        fireAt: at,
        fp: 'test',
      },
    };
    await s.port.schedule({ ...n });
  }, 'A test notification will appear in about 5 seconds');

  if (!d) return <Loading />;
  const denied = d.permission !== 'granted';
  return (
    <div className="page">
      <h1>Notifications</h1>
      <Card>
        <h2>Windows notifications</h2>
        <div className="row">
          <Pill tone={denied ? 'danger' : 'ok'}>{denied ? 'Turned off' : 'Allowed'}</Pill>
        </div>
        {denied ? (
          <Banner tone="warn">
            Windows is blocking notifications for LifeSync (or Focus / Do Not Disturb is on). Open Windows Settings,
            System, Notifications, and enable LifeSync.
          </Banner>
        ) : null}
        <p className="muted small">
          Reminders are handed to Windows as scheduled toasts, so they appear even when LifeSync is closed. They do not
          wake a sleeping or shut-down PC, they need you to be signed in to Windows, and Windows may show them a little
          late. The Snooze and Complete buttons open LifeSync to apply the action.
        </p>
      </Card>

      <Card>
        <h2>Alerts</h2>
        <label className="switch">
          <input
            type="checkbox"
            checked={d.settings.soundEnabled}
            onChange={(e) => save.run({ soundEnabled: e.target.checked })}
          />
          Play sound
        </label>
        <label className="switch">
          <input
            type="checkbox"
            checked={d.settings.privacyMode}
            onChange={(e) => save.run({ privacyMode: e.target.checked })}
          />
          <span>
            Hide details in notifications{' '}
            <span className="muted small">(shows &quot;LifeSync reminder&quot; instead of the title and notes)</span>
          </span>
        </label>
        <strong>Snooze length</strong>
        <div className="row" role="group" aria-label="Snooze length">
          {SNOOZE_OPTIONS.map((m) => (
            <Chip key={m} selected={d.settings.snoozeMinutes === m} onClick={() => save.run({ snoozeMinutes: m })}>
              {m} min
            </Chip>
          ))}
        </div>
        <strong>Schedule ahead</strong>
        <div className="row" role="group" aria-label="Schedule ahead">
          {HORIZON_OPTIONS.map((days) => (
            <Chip key={days} selected={d.settings.horizonDays === days} onClick={() => save.run({ horizonDays: days })}>
              {days} days
            </Chip>
          ))}
        </div>
        <span className="muted small">
          Only reminders inside this window (at most {d.settings.maxScheduled}) are given to Windows. The window moves
          forward whenever LifeSync syncs or is opened.
        </span>
      </Card>

      <Card>
        <h2>Startup and tray</h2>
        <label className="switch">
          <input
            type="checkbox"
            disabled={autostart === null}
            checked={!!autostart}
            onChange={(e) => toggleAutostart.run(e.target.checked)}
          />
          <span>
            Start LifeSync when I sign in to Windows <span className="muted small">(starts minimized in the tray)</span>
          </span>
        </label>
        <label className="switch">
          <input
            type="checkbox"
            checked={d.desktop.closeToTray}
            onChange={(e) => saveDesktop.run({ closeToTray: e.target.checked })}
          />
          <span>
            Closing the window keeps LifeSync running in the tray{' '}
            <span className="muted small">(otherwise closing exits the app)</span>
          </span>
        </label>
        <p className="muted small">
          Closing to the tray keeps live updates and sync running. Quit fully from the tray icon menu. Already scheduled
          notifications keep working after a full exit; new changes from other devices are only picked up while LifeSync
          runs.
        </p>
      </Card>

      <Card>
        <h2>Status</h2>
        <dl className="kv">
          <dt>Scheduled notifications</dt>
          <dd>{d.scheduledCount}</dd>
          <dt>Last check</dt>
          <dd>{ago(d.lastReconcileAt)}</dd>
          <dt>Last sync</dt>
          <dd>{ago(sync.data?.lastSyncAt ?? null)}</dd>
          <dt>Waiting to upload</dt>
          <dd>{sync.data?.counts.pending ?? 0}</dd>
        </dl>
        {d.lastError ? <Banner tone="danger">Scheduling problem: {d.lastError}</Banner> : null}
        {sync.data?.lastError ? <Banner tone="warn">Sync problem: {sync.data.lastError}</Banner> : null}
        <div className="row">
          <Button busy={reconcile.busy} onClick={() => reconcile.run()}>
            Check and reschedule now
          </Button>
          <Button kind="secondary" busy={test.busy} disabled={denied} onClick={() => test.run()}>
            Send test notification
          </Button>
        </div>
      </Card>
    </div>
  );
}
