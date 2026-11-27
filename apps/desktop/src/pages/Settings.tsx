import { useEffect, useState } from 'react';
import { API_URL, isApiConfigured } from '@/config';
import { countOutbox, wipeAll } from '@/db/repo';
import { emitDataChanged } from '~/events';
import { useAction, useServices } from '~/hooks';
import { quitApp } from '~/tauriApp';
import { useUi } from '~/state';
import { Banner, Button, Card } from '~/ui/components';

export function SettingsPage() {
  const s = useServices();
  const online = useUi((st) => st.online);
  const [email, setEmail] = useState<string | null>(null);
  const [device, setDevice] = useState<string | null>(null);

  useEffect(() => {
    void s.session.credentials().then((c) => setEmail(c?.email ?? null));
    void s.session.getDeviceId().then(setDevice);
  }, [s]);

  const unsentCount = async () => {
    const c = await countOutbox(s.db);
    return c.pending + c.conflict + c.rejected + c.blocked;
  };

  const logout = useAction(async () => {
    const unsent = await unsentCount();
    const msg =
      unsent > 0
        ? `${unsent} unsynced change${unsent > 1 ? 's' : ''} stay on this PC and upload when you sign in again. Sign out?`
        : 'Reminder alerts on this PC stop until you sign in again. Sign out?';
    if (!window.confirm(msg)) return;
    await s.session.logout();
    await s.cancelAllNotifications(); // a signed-out PC must not keep alerting about the account
    emitDataChanged();
  });

  const wipe = useAction(async () => {
    const unsent = await unsentCount();
    const msg =
      unsent > 0
        ? `${unsent} change${unsent > 1 ? 's have' : ' has'} not been uploaded and will be LOST. Your account on the server is not affected. Erase local data?`
        : 'Removes the local copy of your reminders from this PC. They come back when you sign in again. Erase local data?';
    if (!window.confirm(msg)) return;
    await s.session.logout();
    await s.cancelAllNotifications();
    await wipeAll(s.db);
    emitDataChanged();
  });

  return (
    <div className="page">
      <h1>Settings</h1>
      <Card>
        <h2>Account</h2>
        <span>{email ?? 'Not signed in'}</span>
        <div className="row">
          <Button kind="secondary" busy={logout.busy} disabled={!email} onClick={() => logout.run()}>
            Sign out
          </Button>
        </div>
      </Card>
      <Card>
        <h2>About this PC</h2>
        <dl className="kv">
          <dt>Server</dt>
          <dd>{isApiConfigured() ? API_URL : 'not configured'}</dd>
          <dt>Connection</dt>
          <dd>{online ? 'Online' : 'Offline'}</dd>
          <dt>Device id</dt>
          <dd>{device ? `${device.slice(0, 8)}...` : 'not registered'}</dd>
          <dt>Version</dt>
          <dd>1.0.0</dd>
        </dl>
        {!isApiConfigured() ? (
          <Banner tone="danger">
            No server address configured. Set VITE_API_URL and rebuild (see apps/desktop/README.md).
          </Banner>
        ) : null}
      </Card>
      <Card>
        <h2>Data on this PC</h2>
        <span className="muted small">
          Removes the local copy and queued changes. Your account on the server is untouched.
        </span>
        <div className="row">
          <Button kind="danger" busy={wipe.busy} onClick={() => wipe.run()}>
            Erase local data and sign out
          </Button>
        </div>
      </Card>
      <Card>
        <h2>Exit</h2>
        <span className="muted small">
          Fully exits LifeSync (closes the window, the tray icon and live updates). Notifications already scheduled with
          Windows still appear.
        </span>
        <div className="row">
          <Button kind="secondary" onClick={() => void quitApp()}>
            Quit LifeSync
          </Button>
        </div>
      </Card>
    </div>
  );
}
