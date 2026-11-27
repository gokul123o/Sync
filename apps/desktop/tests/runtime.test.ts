// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { ApiReminder } from '@/api/types';
import { MemoryTokenStore } from '@/auth/memoryTokenStore';
import { applyServerReminder, getKv, listItems, listOutbox, setKv } from '@/db/repo';
import { buildUrl, parseActivationUrl } from '~/notifications/activation';
import { planNotifications } from '@/notifications/planner';
import { RealtimeClient, reconnectDelayMs, toWebSocketUrl, type Connector, type Socket } from '~/realtime';
import { getDesktopSettings, saveDesktopSettings, startRuntime, type Platform } from '~/runtime';
import { buildServices, type Services } from '~/services';
import { createTauriDb } from '~/platform/tauriDb';
import { WindowsToastPort } from '~/platform/toastPort';
import { makeFakeTauri, type FakeTauri } from './helpers/fakeTauri';

const HOUR = 3600_000;
const iso = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');

function reminder(over: Partial<ApiReminder> = {}): ApiReminder {
  return {
    id: crypto.randomUUID(),
    title: 'Pay rent',
    description: '',
    category: '',
    due_at: iso(Date.now() + 30 * HOUR),
    timezone: 'UTC',
    all_day: false,
    priority: 1,
    status: 'active',
    is_completed: false,
    completed_at: null,
    snoozed_until: null,
    recurrence: null,
    series_id: null,
    created_at: '2030-01-01T00:00:00Z',
    updated_at: '2030-01-01T00:00:00Z',
    revision: 1,
    deleted_at: null,
    ...over,
  };
}

// ------------------------------------------------------------------ realtime client

class FakeSocket implements Socket {
  msg: (t: string) => void = () => undefined;
  closeCb: (c: number | null) => void = () => undefined;
  closed = false;
  onMessage(cb: (t: string) => void) {
    this.msg = cb;
  }
  onClose(cb: (c: number | null) => void) {
    this.closeCb = cb;
  }
  close() {
    this.closed = true;
  }
  push(o: unknown) {
    this.msg(typeof o === 'string' ? o : JSON.stringify(o));
  }
  drop() {
    this.closeCb(1006);
  }
}

function realtimeHarness(cursor = 0) {
  const sockets: FakeSocket[] = [];
  const urls: { url: string; headers: Record<string, string> }[] = [];
  const timers: { fn: () => void; ms: number }[] = [];
  const sync = vi.fn();
  const revoked = vi.fn();
  const states: string[] = [];
  let failConnect = false;
  let token: string | null = 'tok-1';
  const connect: Connector = async (url, headers) => {
    urls.push({ url, headers });
    if (failConnect) throw new Error('refused');
    const s = new FakeSocket();
    sockets.push(s);
    return s;
  };
  const client = new RealtimeClient({
    url: 'ws://h/ws/sync/',
    connect,
    getToken: async () => token,
    onChangesAvailable: sync,
    onRevoked: revoked,
    onState: (s) => states.push(s),
    getLocalCursor: async () => cursor,
    setTimer: (fn, ms) => {
      timers.push({ fn, ms });
      return timers.length;
    },
    clearTimer: () => undefined,
    random: () => 0.5,
  });
  return {
    client,
    sockets,
    urls,
    timers,
    sync,
    revoked,
    states,
    setFail: (v: boolean) => (failConnect = v),
    setToken: (t: string | null) => (token = t),
  };
}
const tick = () => new Promise((r) => setTimeout(r, 0));
const settle = () => new Promise((r) => setTimeout(r, 40));

describe('realtime wake-ups', () => {
  test('url conversion and bounded backoff', () => {
    expect(toWebSocketUrl('http://127.0.0.1:8000')).toBe('ws://127.0.0.1:8000/ws/sync/');
    expect(toWebSocketUrl('https://api.example.com/')).toBe('wss://api.example.com/ws/sync/');
    expect(reconnectDelayMs(0, 1)).toBe(1000);
    expect(reconnectDelayMs(50, 1)).toBe(60_000);
    expect(reconnectDelayMs(3, 0)).toBe(4000);
  });

  test('authenticates with a bearer header, never the query string', async () => {
    const h = realtimeHarness();
    h.client.start();
    await tick();
    expect(h.urls[0].headers).toEqual({ Authorization: 'Bearer tok-1' });
    expect(h.urls[0].url).not.toContain('tok-1');
  });

  test('changes_available triggers a normal pull sync; reminder content is never read from frames', async () => {
    const h = realtimeHarness();
    h.client.start();
    await tick();
    h.sockets[0].push({ type: 'hello', cursor: 0 });
    await tick();
    expect(h.client.state).toBe('connected');
    h.sockets[0].push({ type: 'changes_available', cursor: 5 });
    await tick();
    expect(h.sync).toHaveBeenCalledWith('ws:changes');
    expect(h.sync).toHaveBeenCalledTimes(1);
  });

  test('hello behind the server cursor catches up (events missed while disconnected)', async () => {
    const h = realtimeHarness(3);
    h.client.start();
    await tick();
    h.sockets[0].push({ type: 'hello', cursor: 9 });
    await tick();
    expect(h.sync).toHaveBeenCalledWith('ws:hello');
    const h2 = realtimeHarness(9);
    h2.client.start();
    await tick();
    h2.sockets[0].push({ type: 'hello', cursor: 9 });
    await tick();
    expect(h2.sync).not.toHaveBeenCalled();
  });

  test('disconnect schedules a bounded-backoff reconnect and recovers', async () => {
    const h = realtimeHarness();
    h.client.start();
    await tick();
    h.sockets[0].drop();
    expect(h.client.state).toBe('disconnected');
    expect(h.timers).toHaveLength(1);
    expect(h.timers[0].ms).toBeLessThanOrEqual(60_000);
    h.timers[0].fn();
    await tick();
    expect(h.sockets).toHaveLength(2);
    h.sockets[1].push({ type: 'hello', cursor: 0 });
    await tick();
    expect(h.client.state).toBe('connected');
  });

  test('connect failures back off instead of spinning', async () => {
    const h = realtimeHarness();
    h.setFail(true);
    h.client.start();
    await tick();
    expect(h.timers).toHaveLength(1);
    h.timers[0].fn();
    await tick();
    expect(h.timers).toHaveLength(2);
    expect(h.timers[1].ms).toBeGreaterThan(h.timers[0].ms - 1);
  });

  test('start() twice never opens a second socket; stop() closes and never reconnects', async () => {
    const h = realtimeHarness();
    h.client.start();
    h.client.start();
    await tick();
    expect(h.sockets).toHaveLength(1);
    h.client.stop();
    expect(h.sockets[0].closed).toBe(true);
    h.sockets[0].drop();
    expect(h.timers).toHaveLength(0);
    expect(h.client.state).toBe('stopped');
  });

  test('signed out: no connection attempt; device_revoked stops and reports; junk frames are ignored', async () => {
    const out = realtimeHarness();
    out.setToken(null);
    out.client.start();
    await tick();
    expect(out.sockets).toHaveLength(0);

    const h = realtimeHarness();
    h.client.start();
    await tick();
    for (const junk of ['not json', '{"type":"unknown"}', '{"type":"changes_available"}', '[]', 'null'])
      h.sockets[0].push(junk);
    await tick();
    expect(h.sync).not.toHaveBeenCalled();
    h.sockets[0].push({ type: 'device_revoked', device_id: 'x' });
    await tick();
    expect(h.revoked).toHaveBeenCalledTimes(1);
    expect(h.client.state).toBe('stopped');
  });
});

// ------------------------------------------------------------------ runtime wiring

interface Env {
  tauri: FakeTauri;
  svc: Services;
  platform: Platform & {
    openUrl: (urls: string[]) => void;
    tray: () => void;
    showCalls: number;
    closeToTray: boolean | null;
    current: string[] | null;
    listeners: number;
  };
  navigations: string[];
  toasts: string[];
  syncCalls: string[];
  online: boolean[];
}

async function env(opts: { signedIn?: boolean } = {}): Promise<Env> {
  const tauri = makeFakeTauri();
  const store = new MemoryTokenStore();
  if (opts.signedIn !== false) {
    store.creds = { access: 'a', refresh: 'r', userId: 'u1', email: 'a@example.com' };
    store.device = 'dev-1';
  }
  const svc = await buildServices({
    db: createTauriDb(tauri.call),
    store,
    port: new WindowsToastPort(tauri.call),
    fetchImpl: (async () =>
      new Response(JSON.stringify({ changes: [], next_cursor: 0, has_more: false, server_cursor: 0 }), {
        status: 200,
      })) as typeof fetch,
    baseUrl: 'http://127.0.0.1:1',
  });
  const syncCalls: string[] = [];
  const realSync = svc.syncNow;
  svc.syncNow = (reason) => {
    syncCalls.push(reason);
    return realSync(reason);
  };
  let openCb: (urls: string[]) => void = () => undefined;
  let trayCb: () => void = () => undefined;
  const platform = {
    listeners: 0,
    showCalls: 0,
    closeToTray: null as boolean | null,
    current: null as string[] | null,
    async onOpenUrl(cb: (u: string[]) => void) {
      platform.listeners++;
      openCb = cb;
      return () => {
        platform.listeners--;
        openCb = () => undefined;
      };
    },
    async getCurrentUrls() {
      return platform.current;
    },
    async onTraySync(cb: () => void) {
      trayCb = cb;
      return () => {
        trayCb = () => undefined;
      };
    },
    async setCloseToTray(v: boolean) {
      platform.closeToTray = v;
    },
    async showWindow() {
      platform.showCalls++;
    },
    connector: (async () => {
      throw new Error('no ws in this test');
    }) as Connector,
    openUrl: (u: string[]) => openCb(u),
    tray: () => trayCb(),
  };
  return { tauri, svc, platform, navigations: [], toasts: [], syncCalls, online: [] };
}

const noTimers = {
  reconcileMs: 3_600_000,
  pollConnectedMs: 3_600_000,
  pollDisconnectedMs: 3_600_000,
  tickMs: 3_600_000,
};
const boot = (e: Env, extra: Partial<Parameters<typeof startRuntime>[0]> = {}) =>
  startRuntime({
    services: e.svc,
    platform: e.platform,
    ui: {
      navigate: (p) => e.navigations.push(p),
      toast: (t) => e.toasts.push(t),
      setOnline: (o) => e.online.push(o),
      setRealtime: () => undefined,
    },
    intervals: noTimers,
    ...extra,
  });

let stop: (() => void) | null = null;
beforeEach(() => {
  stop = null;
});
afterEach(() => {
  stop?.();
});

async function seedOneTime(e: Env) {
  const r = reminder();
  await e.svc.db.transaction((tx) => applyServerReminder(tx, r));
  await e.svc.reconciler.request('seed');
  const toast = e.tauri.toasts.get(`occ:${r.id}`)!;
  return { r, toast };
}

describe('runtime', () => {
  test('startup reconciles notifications from SQLite and syncs when signed in', async () => {
    const e = await env();
    const r = reminder();
    await e.svc.db.transaction((tx) => applyServerReminder(tx, r));
    stop = await boot(e);
    await tick();
    await tick();
    expect(e.tauri.toasts.has(`occ:${r.id}`)).toBe(true);
    expect(e.syncCalls).toContain('startup');
    expect(await getKv(e.svc.db, 'last_reconcile_at')).not.toBeNull();
  });

  test('signed out: no sync is attempted', async () => {
    const e = await env({ signedIn: false });
    stop = await boot(e);
    await tick();
    expect(e.syncCalls).toEqual([]);
  });

  test('listeners are registered exactly once, even if started twice, and removed on stop', async () => {
    const e = await env();
    const stop1 = await boot(e);
    const stop2 = await boot(e);
    expect(e.platform.listeners).toBe(1); // the second start tore down the first registration
    await settle();
    e.syncCalls.length = 0;
    window.dispatchEvent(new Event('online'));
    await tick();
    expect(e.syncCalls.filter((r) => r === 'reconnect')).toHaveLength(1); // not doubled
    stop2();
    stop1();
    expect(e.platform.listeners).toBe(0);
    e.syncCalls.length = 0;
    window.dispatchEvent(new Event('online'));
    await tick();
    expect(e.syncCalls).toEqual([]);
  });

  test('tapping a toast opens the correct reminder and brings the window forward', async () => {
    const e = await env();
    const { r, toast } = await seedOneTime(e);
    stop = await boot(e);
    e.platform.openUrl([toast.launch]);
    await tick();
    await tick();
    expect(e.navigations).toEqual([`/reminder/${r.id}?occ=${r.id}`]);
    expect(e.platform.showCalls).toBeGreaterThan(0);
  });

  test('the Snooze button snoozes only that occurrence, durably, and exactly once per click', async () => {
    const e = await env();
    const { r, toast } = await seedOneTime(e);
    stop = await boot(e);
    const snoozeUrl = toast.actions[0].url;
    e.platform.openUrl([snoozeUrl]);
    e.platform.openUrl([snoozeUrl]); // duplicate delivery (double click / replay)
    await tick();
    await tick();
    await tick();
    const ops = await listOutbox(e.svc.db);
    expect(ops).toHaveLength(1);
    expect(ops[0]).toMatchObject({
      entity_id: r.id,
      op_type: 'update',
      state: expect.stringMatching(/pending|blocked/),
    });
    expect(Object.keys(ops[0].data)).toEqual(['snoozed_until']);
    expect(e.toasts).toContain('Snoozed');
    await e.svc.reconciler.request('after');
    expect(e.tauri.toasts.get(`occ:${r.id}`)!.fireAtMs).toBeGreaterThan(Date.now() + 9 * 60_000);
  });

  test('the Complete button completes and cancels the toast; offline it is queued before it is reported', async () => {
    const e = await env();
    const { r, toast } = await seedOneTime(e);
    stop = await boot(e);
    e.platform.openUrl([toast.actions[1].url]);
    await tick();
    await tick();
    await tick();
    expect(e.toasts).toContain('Marked complete');
    const [op] = await listOutbox(e.svc.db);
    expect(op.data).toMatchObject({ is_completed: true });
    expect((await listItems(e.svc.db, { status: 'completed' })).map((i) => i.occurrence_id)).toEqual([r.id]);
    await e.svc.reconciler.request('after');
    expect(e.tauri.toasts.has(`occ:${r.id}`)).toBe(false);
  });

  test('dismissing does nothing: only valid lifesync:// activations ever act', async () => {
    const e = await env();
    const { toast } = await seedOneTime(e);
    stop = await boot(e);
    e.platform.openUrl([
      '',
      'https://evil.example',
      'lifesync://action?a=complete&o=bad',
      toast.launch.replace('open', 'format'),
    ]);
    await tick();
    await tick();
    expect(await listOutbox(e.svc.db)).toHaveLength(0);
    expect(e.navigations).toEqual([]);
  });

  test('launched by a toast click (cold start): the initial URL is handled', async () => {
    const e = await env();
    const { r, toast } = await seedOneTime(e);
    e.platform.current = [toast.launch];
    stop = await boot(e);
    await tick();
    await tick();
    expect(e.navigations).toEqual([`/reminder/${r.id}?occ=${r.id}`]);
  });

  test('tray "Sync now" triggers a sync; regaining connectivity syncs and updates the status', async () => {
    const e = await env();
    stop = await boot(e);
    await settle();
    e.syncCalls.length = 0;
    e.platform.tray();
    await tick();
    expect(e.syncCalls).toEqual(['tray']);
    window.dispatchEvent(new Event('offline'));
    window.dispatchEvent(new Event('online'));
    await tick();
    expect(e.online.slice(-2)).toEqual([false, true]);
    expect(e.syncCalls).toContain('reconnect');
  });

  test('time-zone change and resume-from-sleep both reconcile', async () => {
    const e = await env();
    await seedOneTime(e);
    let clock = Date.now();
    stop = await boot(e, { now: () => clock, intervals: { ...noTimers, tickMs: 10 } });
    await setKv(e.svc.db, 'device_tz', 'Pacific/Kiritimati'); // pretend the zone differed at last run
    const before = (await e.svc.db.get<{ value: string }>("SELECT value FROM kv WHERE key = 'last_reconcile_at'"))
      ?.value;
    clock += 3 * 3600_000; // the PC slept for three hours
    await new Promise((r) => setTimeout(r, 60));
    const after = (await e.svc.db.get<{ value: string }>("SELECT value FROM kv WHERE key = 'last_reconcile_at'"))
      ?.value;
    expect(after).toBeDefined();
    expect(e.syncCalls).toContain('resume');
    expect(await getKv(e.svc.db, 'device_tz')).not.toBe('Pacific/Kiritimati');
    expect(before).toBeDefined();
  });

  test('close-to-tray preference is persisted and pushed to the shell at startup', async () => {
    const e = await env();
    expect(await getDesktopSettings(e.svc)).toEqual({ closeToTray: false });
    await saveDesktopSettings(e.svc, { closeToTray: true });
    stop = await boot(e);
    expect(e.platform.closeToTray).toBe(true);
    await saveDesktopSettings(e.svc, { closeToTray: false });
    expect(await getDesktopSettings(e.svc)).toEqual({ closeToTray: false });
  });

  test('graceful shutdown: stop() is idempotent and leaves no timers or listeners', async () => {
    const e = await env();
    const s = await boot(e, { intervals: { ...noTimers, tickMs: 5 } });
    await settle();
    s();
    s();
    e.syncCalls.length = 0;
    await new Promise((r) => setTimeout(r, 40));
    window.dispatchEvent(new Event('focus'));
    await tick();
    expect(e.syncCalls).toEqual([]);
  });
});

describe('activation URL builder is accepted by the Rust-side validation rules', () => {
  test('urls stay within the 1800 character limit and contain no spaces or control characters', () => {
    const r = reminder({ title: 'x'.repeat(200), description: 'y'.repeat(300) });
    const n = planNotifications({
      items: [
        {
          occurrence_id: r.id,
          reminder_id: r.id,
          series_id: null,
          recurring: false,
          original_start: r.due_at,
          timezone: 'UTC',
          all_day: false,
          scheduled_at: r.due_at,
          effective_at: r.due_at,
          overdue_at: r.due_at,
          snoozed_until: null,
          status: 'active',
          completed_at: null,
          title: 'é'.repeat(200),
          description: 'ü'.repeat(300),
          category: '',
          priority: 1,
          kind: 'reminder',
          details: {},
          enabled: true,
          base_revision: 1,
          reminder_revision: 1,
          pending: false,
        },
      ],
      nowMs: Date.now(),
      horizonDays: 14,
      maxScheduled: 5,
      privacy: false,
      soundEnabled: true,
    })[0];
    for (const a of ['open', 'snooze', 'complete'] as const) {
      const url = buildUrl(n, a);
      expect(url.length).toBeLessThanOrEqual(1800);
      expect([...url].some((ch) => ch <= ' ')).toBe(false); // no spaces or control characters
      expect(parseActivationUrl(url)).not.toBeNull();
    }
  });
});
