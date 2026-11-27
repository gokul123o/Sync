import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { useEffect, useState } from 'react';
import { HashRouter, Link, NavLink, Navigate, Route, Routes, useNavigate } from 'react-router-dom';
import { getCurrentWindow } from '@tauri-apps/api/window';
import { friendlyName } from '@/domain/agenda';
import { ServicesContext, useInvalidateOnDataChange, useServices, useSyncStatus } from '~/hooks';
import { AuthPage } from '~/pages/Auth';
import { CalendarPage } from '~/pages/Calendar';
import { Dashboard } from '~/pages/Dashboard';
import { FeaturesHub, HistoryPage, KindFormPage, KindPage } from '~/pages/Features';
import { NotificationSettings } from '~/pages/NotificationSettings';
import { ReminderDetail } from '~/pages/ReminderDetail';
import { ReminderForm } from '~/pages/ReminderForm';
import { RemindersList } from '~/pages/RemindersList';
import { SettingsPage } from '~/pages/Settings';
import { SyncPage } from '~/pages/Sync';
import { FileTransferPage } from '~/pages/FileTransfer';
import { startRuntime } from '~/runtime';
import type { Services } from '~/services';
import { ui, useUi } from '~/state';
import { getServices, tauriPlatform } from '~/tauriApp';
import { Banner, Icon, IconButton, Loading, type IconName } from '~/ui/components';

function ToastHost() {
  const toast = useUi((s) => s.toast);
  useEffect(() => {
    if (!toast) return;
    // An undo window needs a little longer than a plain confirmation.
    const t = setTimeout(ui.clearToast, toast.action ? 7000 : 4500);
    return () => clearTimeout(t);
  }, [toast]);
  if (!toast) return null;
  return (
    <div className={`toast${toast.tone === 'error' ? ' toast-error' : ''}`} role={toast.tone === 'error' ? 'alert' : 'status'}>
      <span>{toast.text}</span>
      {toast.action ? (
        <button
          type="button"
          onClick={() => {
            const a = toast.action;
            ui.clearToast();
            void a?.run();
          }}
        >
          {toast.action.label}
        </button>
      ) : (
        <button type="button" aria-label="Dismiss message" onClick={ui.clearToast}>
          <Icon name="close" size={16} />
        </button>
      )}
    </div>
  );
}

const MAIN: [string, string, IconName][] = [
  ['/', 'Home', 'home'],
  ['/calendar', 'Calendar', 'calendar'],
  ['/reminders', 'Reminders', 'reminders'],
  ['/more/birthday', 'Birthdays', 'birthday'],
  ['/more/meeting', 'Meetings', 'meeting'],
  ['/more/medication', 'Medication', 'medication'],
  ['/more/alarm', 'Alarms', 'alarm'],
  ['/more/daily_alert', 'Daily alerts', 'bell'],
];

function syncText(online: boolean, lastSyncAt: number | null, pending: number): { main: string; detail: string } {
  if (!online) return { main: 'Offline', detail: 'Changes are saved on this PC' };
  if (pending > 0) return { main: 'Syncing', detail: `${pending} change${pending > 1 ? 's' : ''} waiting` };
  if (!lastSyncAt) return { main: 'Online', detail: 'Not synced yet' };
  const min = Math.floor((Date.now() - lastSyncAt) / 60_000);
  return { main: 'Synced', detail: min < 1 ? 'Just now' : min < 60 ? `Last sync: ${min} min ago` : 'Last sync: over an hour ago' };
}

function Sidebar() {
  const online = useUi((s) => s.online);
  const sync = useSyncStatus();
  const pending = sync.data?.counts.pending ?? 0;
  const problems = (sync.data?.counts.conflict ?? 0) + (sync.data?.counts.rejected ?? 0);
  const status = syncText(online, sync.data?.lastSyncAt ?? null, pending);
  const link = (to: string, label: string, icon: IconName, badge?: string) => (
    <NavLink key={to} to={to} end={to === '/'} className="nav-link" title={label}>
      <Icon name={icon} size={19} />
      <span>{label}</span>
      {badge ? <span className="nav-badge">{badge}</span> : null}
    </NavLink>
  );
  return (
    <nav className="sidebar" aria-label="Main navigation">
      <div className="brand">
        <span className="brand-mark" aria-hidden="true">
          <Icon name="leaf" size={17} />
        </span>
        <span>LifeSync</span>
      </div>
      {MAIN.map(([to, label, icon]) => link(to, label, icon))}
      <div className="nav-group">App</div>
      {link('/history', 'Medication history', 'history')}
      {link('/file-transfer', 'File Sharing', 'share')}
      {link('/sync', 'Synchronization', 'sync', problems ? `${problems}` : pending ? `${pending}` : undefined)}
      {link('/notifications', 'Notifications', 'bell')}
      {link('/settings', 'Settings', 'settings')}
      <div className="spacer" />
      <div className="sync-card" role="status">
        <span className="status-line">
          <span className={`status-dot${online ? '' : ' off'}`} aria-hidden="true" />
          {status.main}
        </span>
        <span className="muted detail">{status.detail}</span>
      </div>
    </nav>
  );
}

function Topbar() {
  const navigate = useNavigate();
  const services = useServices();
  const [q, setQ] = useState('');
  const [email, setEmail] = useState<string | null>(null);
  useEffect(() => {
    void services.session.credentials().then((c) => setEmail(c?.email ?? null));
  }, [services]);
  const today = new Intl.DateTimeFormat(undefined, { weekday: 'long', day: 'numeric', month: 'long', year: 'numeric' }).format(new Date());
  const name = friendlyName(email);
  return (
    <header className="topbar">
      <form
        className="search"
        role="search"
        onSubmit={(e) => {
          e.preventDefault();
          navigate(`/reminders?q=${encodeURIComponent(q.trim())}`);
        }}
      >
        <Icon name="search" size={17} />
        <input
          id="global-search"
          type="search"
          aria-label="Search reminders"
          placeholder="Search reminders (press / to focus)"
          value={q}
          onChange={(e) => setQ(e.target.value)}
        />
      </form>
      <span className="spacer" />
      <span className="topbar-date">{today}</span>
      <IconButton icon="sync" label="Sync now" onClick={() => void services.syncNow('manual')} />
      <Link className="avatar" to="/settings" aria-label={`Account: ${email ?? 'not signed in'}`} title={email ?? ''}>
        {(name || '?').charAt(0)}
      </Link>
    </header>
  );
}

function Shell({ services }: { services: Services }) {
  const navigate = useNavigate();
  useInvalidateOnDataChange();
  const [signedIn, setSignedIn] = useState<boolean | null>(null);

  useEffect(() => {
    const refresh = () => void services.session.isSignedIn().then(setSignedIn);
    refresh();
    const offChange = services.session.onChange(refresh);
    const offExpired = services.session.onExpired(() => ui.showToast('Your session expired. Please sign in again.', 'error'));
    return () => {
      offChange();
      offExpired();
    };
  }, [services]);

  // Runtime listeners (notification activation, tray, timers, realtime) are registered once.
  useEffect(() => {
    let stop: (() => void) | null = null;
    let cancelled = false;
    void startRuntime({
      services,
      platform: tauriPlatform,
      ui: {
        navigate: (p) => navigate(p),
        toast: ui.showToast,
        setOnline: ui.setOnline,
        setRealtime: ui.setRealtime,
      },
    }).then((s) => {
      if (cancelled) s();
      else stop = s;
    });
    return () => {
      cancelled = true;
      stop?.();
    };
  }, [services, navigate]);

  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (e.ctrlKey && e.key.toLowerCase() === 'n') {
        e.preventDefault();
        navigate('/reminders/new');
      }
      const t = document.activeElement?.tagName;
      if (e.key === '/' && t !== 'INPUT' && t !== 'TEXTAREA' && t !== 'SELECT') {
        e.preventDefault();
        document.getElementById('global-search')?.focus();
      }
    };
    window.addEventListener('keydown', onKey);
    return () => window.removeEventListener('keydown', onKey);
  }, [navigate]);

  if (signedIn === null) return <Loading label="Starting" />;
  if (!signedIn) {
    return (
      <Routes>
        <Route path="/register" element={<AuthPage mode="register" />} />
        <Route path="*" element={<AuthPage mode="login" />} />
      </Routes>
    );
  }
  return (
    <div className="shell">
      <a className="skip-link" href="#main">
        Skip to content
      </a>
      <Sidebar />
      <div className="workspace">
        <Topbar />
        <main className="main" id="main" tabIndex={-1}>
          <Routes>
            <Route path="/" element={<Dashboard />} />
            <Route path="/calendar" element={<CalendarPage />} />
            <Route path="/reminders" element={<RemindersList />} />
            <Route path="/reminders/new" element={<ReminderForm />} />
            <Route path="/reminders/:id" element={<ReminderDetail />} />
            <Route path="/reminders/:id/edit" element={<ReminderForm />} />
            <Route path="/completed" element={<Navigate to="/reminders?tab=done" replace />} />
            <Route path="/more" element={<FeaturesHub />} />
            <Route path="/more/:kind" element={<KindPage />} />
            <Route path="/more/:kind/new" element={<KindFormPage />} />
            <Route path="/more/:kind/:id" element={<KindFormPage />} />
            <Route path="/history" element={<HistoryPage />} />
            <Route path="/file-transfer" element={<FileTransferPage />} />
            <Route path="/sync" element={<SyncPage />} />
            <Route path="/notifications" element={<NotificationSettings />} />
            <Route path="/settings" element={<SettingsPage />} />
            <Route path="*" element={<Navigate to="/" replace />} />
          </Routes>
        </main>
      </div>
    </div>
  );
}

function Boot() {
  const [services, setServices] = useState<Services | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    void import('@tauri-apps/api/core').then(({ invoke }) => invoke('log_from_js', { msg: 'Boot: calling getServices()' })).catch(() => {});
    getServices()
      .then((s) => {
        void import('@tauri-apps/api/core').then(({ invoke }) => invoke('log_from_js', { msg: 'Boot: getServices() succeeded' })).catch(() => {});
        setServices(s);
      })
      .catch((e) => {
        void import('@tauri-apps/api/core').then(({ invoke }) => invoke('log_from_js', { msg: `Boot: getServices() failed: ${e}` })).catch(() => {});
        setError(e instanceof Error ? e.message : String(e));
      });
  }, []);
  if (error) {
    return (
      <div className="auth">
        <Banner tone="danger">LifeSync could not start: {error}</Banner>
      </div>
    );
  }
  if (!services) return <Loading label="Starting LifeSync" />;
  return (
    <ServicesContext.Provider value={services}>
      <Shell services={services} />
      <ToastHost />
    </ServicesContext.Provider>
  );
}

export default function App() {
  useEffect(() => {
    try {
      const win = getCurrentWindow();
      void win.show().then(() => win.setFocus());
    } catch {
      // ignored if running in browser
    }
  }, []);

  const [client] = useState(
    () => new QueryClient({ defaultOptions: { queries: { retry: false, refetchOnWindowFocus: false } } }),
  );
  return (
    <QueryClientProvider client={client}>
      <HashRouter>
        <Boot />
      </HashRouter>
    </QueryClientProvider>
  );
}

export { useServices };
