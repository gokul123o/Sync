import { useState } from 'react';
import { Switch, View } from 'react-native';
import { exactAlarm } from '@/native/exactAlarm';
import { openAppNotificationSettings, openChannelSettings } from '@/native/settingsIntents';
import { CHANNEL_SOUND, type DesiredNotification } from '@/notifications/planner';
import { HORIZON_OPTIONS, SNOOZE_OPTIONS, updateSettings } from '@/settings';
import { useAction, useNotificationStatus, useServices, useSyncStatus } from '@/hooks/data';
import { emitDataChanged } from '@/events';
import { Banner, Button, Card, Chip, H, Loading, Pill, Row, Screen, T } from '@/ui/components';
import { usePalette } from '@/ui/theme';

function ago(ms: number | null): string {
  if (!ms) return 'never';
  const s = Math.max(0, Math.round((Date.now() - ms) / 1000));
  if (s < 60) return 'just now';
  if (s < 3600) return `${Math.round(s / 60)} min ago`;
  if (s < 86400) return `${Math.round(s / 3600)} h ago`;
  return `${Math.round(s / 86400)} d ago`;
}

export default function NotificationSettings() {
  const p = usePalette();
  const s = useServices();
  const status = useNotificationStatus();
  const sync = useSyncStatus();
  const [explained, setExplained] = useState(false);
  const d = status.data;

  const reconcile = useAction(async () => {
    const r = await s!.reconciler.request('manual');
    if (r.errors.length) throw new Error(r.errors[0]);
  }, 'Notifications are up to date');
  const request = useAction(async () => {
    await s!.port.requestPermission();
    await s!.reconciler.request('permission_changed');
    emitDataChanged();
  });
  const save = useAction(async (patch: Parameters<typeof updateSettings>[1]) => {
    await updateSettings(s!.db, patch);
    await s!.reconciler.request('settings_changed');
  });
  const testNotification = useAction(async () => {
    const perm = await s!.port.getPermission();
    if (perm.status !== 'granted') throw new Error('Allow notifications first.');
    const fireAt = Date.now() + 5000;
    const n: DesiredNotification = {
      occurrenceId: 'test',
      identifier: `test:${fireAt}`, // not "occ:", so reconciliation never removes it
      fireAt,
      reminderId: 'test',
      reminderRevision: 0,
      title: 'LifeSync test notification',
      body: 'If you can see this, notifications work on this device.',
      channelId: CHANNEL_SOUND,
      fingerprint: 'test',
      kind: 'reminder',
      actions: 'info',
      advance: '',
      data: {
        v: 1,
        occurrenceId: 'test',
        reminderId: 'test',
        seriesId: null,
        recurring: false,
        fireAt,
        fp: 'test',
      },
    };
    await s!.port.schedule(n);
  }, 'A test notification will appear in about 5 seconds');

  if (!d)
    return (
      <Screen>
        <Loading />
      </Screen>
    );
  const denied = d.permission !== 'granted';

  return (
    <Screen onRefresh={() => void status.refetch()} refreshing={status.isFetching}>
      <Card>
        <H>Permission</H>
        <Row>
          <Pill
            label={
              d.permission === 'granted'
                ? 'Allowed'
                : d.permission === 'denied'
                  ? 'Blocked'
                  : 'Not asked yet'
            }
            tone={d.permission === 'granted' ? 'ok' : 'danger'}
          />
        </Row>
        <T muted small>
          LifeSync needs permission to show reminder alerts. It only shows notifications for your
          own reminders. Nothing is sent to other apps or services.
        </T>
        {denied ? (
          <>
            {!explained && d.canAskAgain ? (
              <Button
                title="Why do you need this?"
                kind="secondary"
                onPress={() => setExplained(true)}
              />
            ) : null}
            {d.canAskAgain ? (
              <Button
                title="Allow notifications"
                onPress={() => request.run()}
                loading={request.busy}
              />
            ) : (
              <Banner
                tone="warn"
                text="Android will not ask again. Turn notifications on in system settings."
              />
            )}
            <Button
              title="Open system notification settings"
              kind="secondary"
              onPress={() => openAppNotificationSettings()}
            />
          </>
        ) : null}
      </Card>

      <Card>
        <H>Exact timing</H>
        <Row>
          <Pill
            label={
              d.exactAlarm === null
                ? 'Unknown'
                : d.exactAlarm
                  ? 'Exact alarms allowed'
                  : 'Approximate timing'
            }
            tone={d.exactAlarm ? 'ok' : 'warn'}
          />
        </Row>
        <T muted small>
          With exact alarms allowed, Android delivers reminders at the scheduled minute even in
          battery-saving Doze mode. Without it, delivery can be delayed by a few minutes. Delivery
          is never guaranteed to the second: a force-stopped app, disabled notifications or
          aggressive manufacturer battery rules can still prevent it.
        </T>
        {!exactAlarm.isAvailable ? (
          <T small muted>
            This build cannot read the exact-alarm state (native module missing).
          </T>
        ) : d.exactAlarm === false ? (
          <Button
            title="Allow exact alarms"
            kind="secondary"
            onPress={() => exactAlarm.openExactAlarmSettings()}
          />
        ) : null}
        <T small>
          Battery optimization:{' '}
          {d.batteryOptimizationIgnored === null
            ? 'unknown'
            : d.batteryOptimizationIgnored
              ? 'unrestricted'
              : 'standard'}
        </T>
        {exactAlarm.isAvailable && d.batteryOptimizationIgnored === false ? (
          <Button
            title="Review battery settings"
            kind="secondary"
            onPress={() => exactAlarm.openBatterySettings()}
          />
        ) : null}
      </Card>

      <Card>
        <H>Alerts</H>
        <View
          style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}
        >
          <T>Play sound</T>
          <Switch
            accessibilityLabel="Play sound"
            value={d.settings.soundEnabled}
            onValueChange={(v) => save.run({ soundEnabled: v })}
            trackColor={{ true: p.primary }}
          />
        </View>
        <View
          style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}
        >
          <View style={{ flex: 1, paddingRight: 12 }}>
            <T>Hide details on lock screen</T>
            <T muted small>
              Shows a generic message instead of the title and notes.
            </T>
          </View>
          <Switch
            accessibilityLabel="Hide details in notifications"
            value={d.settings.privacyMode}
            onValueChange={(v) => save.run({ privacyMode: v })}
            trackColor={{ true: p.primary }}
          />
        </View>
        <T>Snooze length</T>
        <Row>
          {SNOOZE_OPTIONS.map((m) => (
            <Chip
              key={m}
              label={`${m} min`}
              selected={d.settings.snoozeMinutes === m}
              onPress={() => save.run({ snoozeMinutes: m })}
            />
          ))}
        </Row>
        <T>Schedule ahead</T>
        <Row>
          {HORIZON_OPTIONS.map((days) => (
            <Chip
              key={days}
              label={`${days} days`}
              selected={d.settings.horizonDays === days}
              onPress={() => save.run({ horizonDays: days })}
            />
          ))}
        </Row>
        <T muted small>
          Only reminders in this window (at most {d.settings.maxScheduled}) are given to Android.
          The window moves forward every time the app syncs.
        </T>
        <Button
          title="Sound and importance (system settings)"
          kind="secondary"
          onPress={() => openChannelSettings(CHANNEL_SOUND)}
        />
      </Card>

      <Card>
        <H>Status</H>
        <T>Scheduled notifications: {d.scheduledCount}</T>
        <T>Last check: {ago(d.lastReconcileAt)}</T>
        <T>Last sync: {ago(sync.data?.lastSyncAt ?? null)}</T>
        <T>Waiting to upload: {sync.data?.counts.pending ?? 0}</T>
        {d.lastError ? <Banner tone="danger" text={`Scheduling problem: ${d.lastError}`} /> : null}
        {sync.data?.lastError ? (
          <Banner tone="warn" text={`Sync problem: ${sync.data.lastError}`} />
        ) : null}
        <Button
          title="Check and reschedule now"
          onPress={() => reconcile.run()}
          loading={reconcile.busy}
        />
        <Button
          title="Send test notification"
          kind="secondary"
          onPress={() => testNotification.run()}
          loading={testNotification.busy}
        />
      </Card>
    </Screen>
  );
}
