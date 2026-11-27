import Constants from 'expo-constants';
import { useRouter } from 'expo-router';
import { useEffect, useState } from 'react';
import { Alert } from 'react-native';
import { API_URL, isApiConfigured } from '@/config';
import { countOutbox, wipeAll } from '@/db/repo';
import { useAction, useServices } from '@/hooks/data';
import { emitDataChanged } from '@/events';
import { useUi } from '@/store/ui';
import { Banner, Button, Card, H, Screen, T } from '@/ui/components';

export default function Settings() {
  const router = useRouter();
  const s = useServices();
  const online = useUi((st) => st.online);
  const [email, setEmail] = useState<string | null>(null);
  const [device, setDevice] = useState<string | null>(null);

  useEffect(() => {
    if (!s) return;
    void s.session.credentials().then((c) => setEmail(c?.email ?? null));
    void s.session.getDeviceId().then(setDevice);
  }, [s]);

  const cancelAll = async () => {
    for (const n of await s!.port.listScheduled())
      if (n.identifier.startsWith('occ:')) await s!.port.cancel(n.identifier);
  };

  const logout = useAction(async () => {
    await s!.session.logout();
    await cancelAll(); // signed-out devices must not keep alerting about the account's reminders
    emitDataChanged();
    router.replace('/login');
  });

  const confirmLogout = async () => {
    const { pending, conflict, rejected, blocked } = await countOutbox(s!.db);
    const unsent = pending + conflict + rejected + blocked;
    Alert.alert(
      'Sign out?',
      unsent > 0
        ? `${unsent} unsynced change${unsent > 1 ? 's' : ''} stay on this device and upload when you sign in again.`
        : 'Reminder alerts on this device stop until you sign in again.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Sign out', style: 'destructive', onPress: () => void logout.run() },
      ],
    );
  };

  const wipe = useAction(async () => {
    await s!.session.logout();
    await cancelAll();
    await wipeAll(s!.db);
    emitDataChanged();
    router.replace('/login');
  });

  const confirmWipe = async () => {
    const { pending, conflict, rejected, blocked } = await countOutbox(s!.db);
    const unsent = pending + conflict + rejected + blocked;
    Alert.alert(
      'Erase data on this device?',
      unsent > 0
        ? `${unsent} change${unsent > 1 ? 's have' : ' has'} not been uploaded and will be LOST. Your account data on the server is not affected.`
        : 'Your reminders stay in your account and come back when you sign in again.',
      [
        { text: 'Cancel', style: 'cancel' },
        { text: 'Erase', style: 'destructive', onPress: () => void wipe.run() },
      ],
    );
  };

  return (
    <Screen>
      <Card>
        <H>Account</H>
        <T>{email ?? 'Not signed in'}</T>
        <Button
          title="Sign out"
          kind="secondary"
          onPress={confirmLogout}
          loading={logout.busy}
          disabled={!email}
        />
      </Card>
      <Card>
        <H>More reminders</H>
        <T muted small>
          Birthdays, meetings, daily alerts, alarms and medication.
        </T>
        <Button title="Open" kind="secondary" onPress={() => router.push('/features')} />
      </Card>
      <Card>
        <H>Notifications and sync</H>
        <Button
          title="Notification settings"
          kind="secondary"
          onPress={() => router.push('/notifications')}
        />
        <Button
          title="Synchronization status"
          kind="secondary"
          onPress={() => router.push('/sync')}
        />
      </Card>
      <Card>
        <H>About this device</H>
        <T small>Server: {isApiConfigured() ? API_URL : 'not configured'}</T>
        <T small>Connection: {online ? 'online' : 'offline'}</T>
        <T small>Device id: {device ? `${device.slice(0, 8)}...` : 'not registered'}</T>
        <T small>Version: {Constants.expoConfig?.version ?? 'dev'}</T>
        {!isApiConfigured() ? (
          <Banner
            tone="danger"
            text="No server address configured. See the README (EXPO_PUBLIC_API_URL)."
          />
        ) : null}
      </Card>
      <Card>
        <H>Data on this device</H>
        <T muted small>
          Removes the local copy and queued changes. Your account on the server is untouched.
        </T>
        <Button
          title="Erase local data and sign out"
          kind="danger"
          onPress={confirmWipe}
          loading={wipe.busy}
        />
      </Card>
    </Screen>
  );
}
