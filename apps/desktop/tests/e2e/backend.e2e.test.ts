/**
 * End-to-end against the REAL Django backend. Each "device" is a full desktop service stack
 * (Session, http, SyncEngine, SQLite via the Tauri DB adapter, reconciler, Windows toast port over
 * the in-process fake OS). One device registers as platform "android" to prove the desktop and the
 * phone converge through the shared backend; the Android app itself runs the same shared core.
 * Real Windows toast delivery is NOT exercised here (see docs/windows-testing.md).
 */
import { describe, expect, test } from 'vitest';
import { API_PREFIX } from '@/config';
import { ApiError, NetworkError, SessionExpiredError, createHttp } from '@/api/http';
import type { ApiReminder, Page } from '@/api/types';
import { getItem, getKv, getReminder, listItems, listOutbox, reapplyReminder } from '@/db/repo';
import { discardOp, reissueOp, retryNow } from '@/sync/outbox';
import { CredentialManagerStore } from '~/platform/secureStore';
import { createTauriDb } from '~/platform/tauriDb';
import { WindowsToastPort } from '~/platform/toastPort';
import { RealtimeClient, toWebSocketUrl, type Socket } from '~/realtime';
import { buildServices, systemClock, type Services } from '~/services';
import { makeFakeTauri, type FakeTauri } from '../helpers/fakeTauri';

const BASE = process.env.LIFESYNC_E2E_BASE as string;
const PASSWORD = 'correct-horse-battery-staple-91';
let counter = 0;
const uniqueEmail = () => `desk${Date.now()}${counter++}@example.com`;
const HOUR = 3600_000;
const iso = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
const inHours = (h: number) => iso(Date.now() + h * HOUR);

class Device {
  online = true;
  loseNextPushResponse = false;
  tauri: FakeTauri = makeFakeTauri();
  svc!: Services;
  private last: Promise<unknown> = Promise.resolve();

  constructor(
    readonly name: string,
    readonly platform: 'android' | 'windows',
  ) {}

  private fetchImpl = (async (input: string, init?: RequestInit) => {
    if (!this.online) throw new TypeError('Network request failed');
    const res = await fetch(input, init);
    if (this.loseNextPushResponse && String(input).includes('/sync/push/')) {
      this.loseNextPushResponse = false;
      throw new TypeError('connection lost after the server processed the request');
    }
    return res;
  }) as typeof fetch;

  async init(): Promise<this> {
    this.svc = await buildServices({
      db: createTauriDb(this.tauri.call),
      store: new CredentialManagerStore(this.tauri.call),
      port: new WindowsToastPort(this.tauri.call),
      fetchImpl: this.fetchImpl,
      baseUrl: BASE,
      deviceName: () => this.name,
      platform: this.platform,
    });
    // Local actions reconcile immediately; they do not sync by themselves so tests control connectivity.
    this.svc.reminders = new (this.svc.reminders.constructor as new (...a: unknown[]) => Services['reminders'])(
      this.svc.db,
      systemClock,
      {
        afterLocalChange: (r: string) => {
          this.last = this.svc.reconciler.request(`local:${r}`);
        },
      },
    );
    return this;
  }

  settle() {
    return this.last;
  }
  login(email: string, register = false) {
    return register ? this.svc.session.register(email, PASSWORD) : this.svc.session.login(email, PASSWORD);
  }
  async sync() {
    await retryNow(this.svc.db);
    return this.svc.engine.syncNow('test');
  }
  notified() {
    return [...this.tauri.toasts.keys()].sort();
  }
  get db() {
    return this.svc.db;
  }
  get reminders() {
    return this.svc.reminders;
  }
}

async function pair() {
  const email = uniqueEmail();
  const phone = await new Device('Pixel', 'android').init();
  const pc = await new Device('Windows PC', 'windows').init();
  await phone.login(email, true);
  await pc.login(email);
  return { phone, pc, email };
}

const serverList = async (d: Device) =>
  (await d.svc.http.get<Page<ApiReminder>>(`${API_PREFIX}/reminders/`, { query: { limit: 200 } })).results;

describe('authentication against the real backend', () => {
  test('register, login, wrong password, device registered as windows', async () => {
    const d = await new Device('Windows PC', 'windows').init();
    const email = uniqueEmail();
    const user = await d.login(email, true);
    expect(user.email).toBe(email);
    expect(d.tauri.secrets.get('access')).toBeTruthy();
    const devices = await d.svc.http.get<{ platform: string; name: string }[]>(`${API_PREFIX}/devices/`);
    expect(devices).toMatchObject([{ platform: 'windows', name: 'Windows PC' }]);

    const other = await new Device('X', 'windows').init();
    const err = await other.svc.session.login(email, 'wrong-password-123').catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(400);
    expect(JSON.stringify(err.details)).toContain('Invalid email or password');
    expect(await other.svc.session.isSignedIn()).toBe(false);
    await expect(d.svc.session.register(uniqueEmail(), '12345678')).rejects.toMatchObject({ status: 400 });
  });

  test('an expired access token is refreshed transparently (refresh token rotates)', async () => {
    const d = await new Device('PC', 'windows').init();
    await d.login(uniqueEmail(), true);
    const before = d.tauri.secrets.get('refresh');
    d.tauri.secrets.set('access', 'expired.garbage.token');
    (d.svc.session as unknown as { cache: unknown }).cache = undefined; // force a re-read from the credential store
    const me = await d.svc.http.get<{ email: string }>(`${API_PREFIX}/auth/me/`);
    expect(me.email).toContain('@example.com');
    expect(d.tauri.secrets.get('refresh')).not.toBe(before);
    expect(d.tauri.secrets.get('access')).not.toBe('expired.garbage.token');
  });

  test('a blacklisted session ends cleanly: credentials wiped, queued work untouched', async () => {
    const d = await new Device('PC', 'windows').init();
    await d.login(uniqueEmail(), true);
    await d.reminders.create({ title: 'queued', due_at: inHours(5), timezone: 'UTC' });
    const refresh = d.tauri.secrets.get('refresh')!;
    const access = d.tauri.secrets.get('access')!;
    await d.svc.session.logout(); // server blacklists the refresh token
    d.tauri.secrets.set('access', 'garbage.token.value');
    d.tauri.secrets.set('refresh', refresh);
    d.tauri.secrets.set('user', JSON.stringify({ userId: 'u', email: 'e@x.com' }));
    (d.svc.session as unknown as { cache: unknown }).cache = undefined;
    const out = await d.svc.engine.syncNow('t');
    expect(out).toMatchObject({ ok: false, sessionExpired: true });
    expect(d.tauri.secrets.has('access')).toBe(false);
    expect(await listOutbox(d.db)).toHaveLength(1);
    expect(access).toBeTruthy();
  });

  test('network failure surfaces as NetworkError; unauthenticated calls are rejected', async () => {
    const d = await new Device('PC', 'windows').init();
    d.online = false;
    await expect(d.login(uniqueEmail())).rejects.toBeInstanceOf(NetworkError);
    const http = createHttp({
      baseUrl: BASE,
      getAccessToken: async () => null,
      refreshAccessToken: async () => {
        throw new SessionExpiredError();
      },
    });
    await expect(http.get(`${API_PREFIX}/reminders/`)).rejects.toBeInstanceOf(SessionExpiredError);
  });

  test('account switching on the same PC never leaks reminders or notifications between accounts', async () => {
    const d = await new Device('PC', 'windows').init();
    const a = await d.login(uniqueEmail(), true);
    await d.svc.adoptUser(a.id);
    await d.reminders.create({ title: 'Account A private', due_at: inHours(30), timezone: 'UTC' });
    await d.settle();
    await d.sync();
    expect(d.notified()).toHaveLength(1);
    await d.svc.session.logout();
    await d.svc.cancelAllNotifications();
    const b = await d.login(uniqueEmail(), true);
    await d.svc.adoptUser(b.id);
    await d.sync();
    expect(await listItems(d.db, {})).toEqual([]);
    expect(d.notified()).toEqual([]);
    expect(await serverList(d)).toEqual([]);
  });
});

describe('Android and Windows converge through the shared backend', () => {
  test('phone creates, PC receives it and schedules a Windows toast; both are the same account', async () => {
    const { phone, pc } = await pair();
    const id = await phone.reminders.create({
      title: 'Pay rent',
      due_at: inHours(30),
      timezone: 'Asia/Kolkata',
      priority: 2,
      category: 'Home',
    });
    await phone.settle();
    expect((await phone.sync()).ok).toBe(true);
    expect((await pc.sync()).ok).toBe(true);
    expect(await getReminder(pc.db, id)).toMatchObject({
      title: 'Pay rent',
      category: 'Home',
      priority: 2,
      revision: 1,
    });
    expect(pc.notified()).toEqual([`occ:${id}`]);
    const toast = pc.tauri.toasts.get(`occ:${id}`)!;
    expect(Math.abs(toast.fireAtMs - (Date.now() + 30 * HOUR))).toBeLessThan(5_000);
    expect(toast.actions.map((a) => a.label)).toEqual(['Snooze', 'Complete']);
  });

  test('PC reschedules, completes, deletes; the phone reflects each change', async () => {
    const { phone, pc } = await pair();
    const id = await pc.reminders.create({ title: 'Call', due_at: inHours(10), timezone: 'UTC' });
    await pc.sync();
    await phone.sync();
    const moved = inHours(48);
    await pc.reminders.reschedule(id, { due_at: moved });
    await pc.sync();
    await phone.sync();
    expect(Date.parse((await getReminder(phone.db, id))!.due_at)).toBe(Date.parse(moved));
    const [item] = await listItems(phone.db, {});
    await phone.reminders.complete(item);
    await phone.sync();
    await pc.sync();
    expect(await getReminder(pc.db, id)).toMatchObject({ is_completed: true });
    await pc.settle();
    expect(pc.notified()).toEqual([]);
    const [done] = await listItems(pc.db, { status: 'completed' });
    await pc.reminders.reopen(done);
    await pc.sync();
    await pc.reminders.remove(id);
    await pc.settle();
    expect(pc.notified()).toEqual([]);
    await pc.sync();
    await phone.sync();
    expect(await getReminder(phone.db, id)).toBeUndefined(); // tombstone applied, not resurrected
    expect(await serverList(pc)).toHaveLength(0);
  });

  test('offline PC: changes persist, upload after reconnect, the phone sees the authoritative result', async () => {
    const { phone, pc } = await pair();
    pc.online = false;
    const id = await pc.reminders.create({ title: 'Offline made', due_at: inHours(40), timezone: 'UTC' });
    await pc.reminders.update(id, { description: 'edited while offline', priority: 3 });
    await pc.settle();
    expect((await pc.sync()).ok).toBe(false);
    const queued = await listOutbox(pc.db);
    expect(queued).toHaveLength(1);
    expect(queued[0].attempts).toBe(1);
    expect(pc.notified()).toEqual([`occ:${id}`]);
    pc.online = true;
    expect((await pc.sync()).ok).toBe(true);
    expect(await listOutbox(pc.db)).toHaveLength(0);
    await phone.sync();
    expect(await getReminder(phone.db, id)).toMatchObject({
      title: 'Offline made',
      description: 'edited while offline',
      priority: 3,
    });
  });

  test('a lost response never duplicates: the retry reuses the same operation id and idempotency key', async () => {
    const { phone, pc } = await pair();
    const id = await pc.reminders.create({ title: 'Exactly once', due_at: inHours(30), timezone: 'UTC' });
    const [queued] = await listOutbox(pc.db);
    pc.loseNextPushResponse = true;
    expect((await pc.sync()).ok).toBe(false);
    const [afterFail] = await listOutbox(pc.db);
    expect(afterFail).toMatchObject({ op_id: queued.op_id, idempotency_key: queued.idempotency_key, attempts: 1 });
    expect((await pc.sync()).ok).toBe(true);
    expect((await serverList(pc)).filter((r) => r.title === 'Exactly once')).toHaveLength(1);
    await phone.sync();
    expect((await listItems(phone.db, {})).filter((i) => i.title === 'Exactly once')).toHaveLength(1);
    expect(await getReminder(pc.db, id)).toMatchObject({ local_only: false, revision: 1 });
  });

  test('conflict: the server version wins locally; "keep mine" re-sends on top of it; discard restores', async () => {
    const { phone, pc } = await pair();
    const id = await phone.reminders.create({ title: 'Original', due_at: inHours(30), timezone: 'UTC' });
    await phone.sync();
    await pc.sync();
    await phone.reminders.update(id, { title: 'Title from phone' });
    await pc.reminders.update(id, { title: 'Title from PC' });
    expect((await phone.sync()).ok).toBe(true);
    expect((await pc.sync()).ok).toBe(true);
    expect((await getReminder(pc.db, id))?.title).toBe('Title from phone');
    const [op] = await listOutbox(pc.db);
    expect(op).toMatchObject({ state: 'conflict', data: { title: 'Title from PC' } });
    expect(op.conflict?.conflicting_fields).toEqual(['title']);
    expect((await serverList(pc))[0].title).toBe('Title from phone');

    await pc.db.transaction(async (tx) => {
      await reissueOp(tx, op.op_id, op.conflict!.server_revision, pc.svc.clock);
      await reapplyReminder(tx, id);
    });
    expect((await pc.sync()).ok).toBe(true);
    expect(await listOutbox(pc.db)).toHaveLength(0);
    await phone.sync();
    expect((await getReminder(phone.db, id))?.title).toBe('Title from PC');

    // And the other resolution: discard.
    await phone.reminders.update(id, { title: 'A wins' });
    await pc.reminders.update(id, { title: 'B loses' });
    await phone.sync();
    await pc.sync();
    const [op2] = await listOutbox(pc.db);
    await pc.db.transaction(async (tx) => {
      await discardOp(tx, op2.op_id);
      await reapplyReminder(tx, id);
    });
    expect((await getReminder(pc.db, id))?.title).toBe('A wins');
    expect(await listOutbox(pc.db)).toHaveLength(0);
  });

  test('disjoint edits from the two devices merge automatically', async () => {
    const { phone, pc } = await pair();
    const id = await phone.reminders.create({ title: 'Merge me', due_at: inHours(30), timezone: 'UTC' });
    await phone.sync();
    await pc.sync();
    await phone.reminders.update(id, { title: 'Renamed on phone' });
    await pc.reminders.update(id, { priority: 3 });
    await phone.sync();
    await pc.sync();
    expect(await listOutbox(pc.db)).toHaveLength(0);
    await phone.sync();
    expect(await getReminder(phone.db, id)).toMatchObject({ title: 'Renamed on phone', priority: 3 });
  });

  test('server-side validation errors stay visible; a revoked PC stops syncing without losing its queue', async () => {
    const { phone, pc } = await pair();
    await pc.reminders.create({ title: 'Bad zone', due_at: inHours(30), timezone: 'Mars/Base' });
    expect((await pc.sync()).ok).toBe(true);
    const [bad] = await listOutbox(pc.db);
    expect(bad.state).toBe('rejected');
    expect(bad.last_error).toContain('validation_error');

    const pcDevice = (await pc.svc.session.getDeviceId())!;
    await phone.svc.http.del(`${API_PREFIX}/devices/${pcDevice}/`);
    await pc.reminders.create({ title: 'After revoke', due_at: inHours(30), timezone: 'UTC' });
    const out = await pc.sync();
    expect(out.ok).toBe(false);
    expect((await listOutbox(pc.db)).length).toBeGreaterThanOrEqual(2);
  });

  test('tombstones: a deleted reminder never reappears on a device that was offline during the delete', async () => {
    const { phone, pc } = await pair();
    const id = await phone.reminders.create({ title: 'Ghost', due_at: inHours(30), timezone: 'UTC' });
    await phone.sync();
    await pc.sync();
    pc.online = false;
    await phone.reminders.remove(id);
    await phone.sync();
    expect((await pc.sync()).ok).toBe(false);
    pc.online = true;
    await pc.sync();
    expect(await getReminder(pc.db, id)).toBeUndefined();
    await pc.settle();
    await pc.svc.reconciler.request('after');
    expect(pc.notified()).toEqual([]);
  });

  test('cursor recovery: wiping the local mirror resyncs from zero without losing queued work', async () => {
    const { phone, pc } = await pair();
    const id = await phone.reminders.create({ title: 'Survivor', due_at: inHours(30), timezone: 'UTC' });
    await phone.sync();
    await pc.sync();
    expect(await getKv(pc.db, 'cursor')).not.toBe('0');
    const localId = await pc.reminders.create({ title: 'Queued locally', due_at: inHours(31), timezone: 'UTC' });
    await pc.svc.engine.resetMirror();
    await pc.svc.engine.rebuildPendingEntities();
    expect(await getKv(pc.db, 'cursor')).toBe('0');
    expect((await getReminder(pc.db, localId))?.title).toBe('Queued locally');
    expect((await pc.sync()).ok).toBe(true);
    expect((await getReminder(pc.db, id))?.title).toBe('Survivor');
    expect(await listOutbox(pc.db)).toHaveLength(0);
  });
});

describe('recurring reminders use the backend occurrence engine on Windows', () => {
  const daily = () => ({
    title: 'Water plants',
    due_at: inHours(24),
    timezone: 'UTC',
    recurrence: { rrule: 'FREQ=DAILY', exdates: [] },
  });

  test('occurrences come from the feed; skip / snooze / complete affect exactly one occurrence on both devices', async () => {
    const { phone, pc } = await pair();
    const id = await phone.reminders.create(daily());
    await phone.sync();
    await pc.sync();
    const items = await listItems(pc.db, { status: 'active' });
    expect(items.length).toBeGreaterThanOrEqual(13);
    expect(items.every((i) => i.series_id === id && i.recurring)).toBe(true);
    expect(pc.notified().length).toBeGreaterThanOrEqual(13);

    const [first, second, third] = items;
    await pc.reminders.skip(first);
    const until = iso(Date.parse(second.effective_at) + 3 * HOUR);
    await pc.reminders.snooze(second, until);
    await pc.settle();
    await pc.sync();
    await phone.sync();
    expect((await getItem(phone.db, first.occurrence_id))?.status).toBe('skipped');
    expect((await getItem(phone.db, second.occurrence_id))?.snoozed_until).toBe(until);
    expect((await getItem(phone.db, third.occurrence_id))?.status).toBe('active');
    expect((await getReminder(phone.db, id))?.revision).toBe(1); // the series itself never changed

    await phone.reminders.complete((await getItem(phone.db, third.occurrence_id))!);
    await phone.sync();
    await pc.sync();
    expect(pc.notified()).not.toContain(`occ:${first.occurrence_id}`);
    expect(pc.notified()).not.toContain(`occ:${third.occurrence_id}`);
    expect(pc.tauri.toasts.get(`occ:${second.occurrence_id}`)!.fireAtMs).toBe(Date.parse(until));
    const withinHorizon = items.filter((i) => Date.parse(i.effective_at) <= Date.now() + 14 * 24 * HOUR);
    expect(pc.notified().length).toBe(withinHorizon.length - 2); // beyond the 14-day window nothing is scheduled
  });

  test('changing the rule on the phone rebuilds the PC schedule from the server; deleting the series cancels everything', async () => {
    const { phone, pc } = await pair();
    const id = await phone.reminders.create(daily());
    await phone.sync();
    await pc.sync();
    expect(pc.notified().length).toBeGreaterThanOrEqual(13);
    await phone.reminders.update(id, { recurrence: { rrule: 'FREQ=WEEKLY', exdates: [] } });
    await phone.sync();
    await pc.sync();
    const weekly = await listItems(pc.db, { status: 'active' });
    expect(weekly.length).toBeGreaterThanOrEqual(4);
    expect(weekly.length).toBeLessThanOrEqual(5);
    expect(pc.notified().length).toBe(
      weekly.filter((i) => Date.parse(i.effective_at) <= Date.now() + 14 * 24 * HOUR).length,
    );
    await phone.reminders.remove(id);
    await phone.sync();
    await pc.sync();
    expect(pc.notified()).toEqual([]);
    expect(await listItems(pc.db, {})).toEqual([]);
  });
});

describe('WebSocket wake-ups against the real backend', () => {
  test('a change on the phone wakes the PC socket; durable pull then delivers it', async () => {
    const { phone, pc } = await pair();
    const WebSocketCtor = (globalThis as unknown as { WebSocket?: new (u: string, p?: string[]) => WebSocket })
      .WebSocket;
    if (!WebSocketCtor) return; // Node without a global WebSocket: covered by realtime.test.ts with a fake
    const frames: string[] = [];
    let wake!: () => void;
    const woke = new Promise<void>((r) => (wake = r));
    const token = (await pc.svc.session.getAccessToken())!;
    const connect = async (url: string): Promise<Socket> => {
      const ws = new WebSocketCtor(url, ['bearer', token]); // browser-style auth via subprotocol
      await new Promise<void>((res, rej) => {
        ws.onopen = () => res();
        ws.onerror = () => rej(new Error('ws error'));
      });
      let msg: (t: string) => void = () => undefined;
      ws.onmessage = (e) => msg(String(e.data));
      return { onMessage: (cb) => (msg = cb), onClose: (cb) => (ws.onclose = () => cb(null)), close: () => ws.close() };
    };
    const syncs: string[] = [];
    const client = new RealtimeClient({
      url: toWebSocketUrl(BASE),
      connect,
      getToken: async () => token,
      onChangesAvailable: (reason) => {
        syncs.push(reason);
        frames.push(reason);
        if (reason === 'ws:changes') wake();
      },
      onRevoked: () => undefined,
      getLocalCursor: async () => Number((await getKv(pc.db, 'cursor')) ?? '0'),
    });
    client.start();
    await new Promise((r) => setTimeout(r, 800));
    expect(client.state).toBe('connected');
    await phone.reminders.create({ title: 'Wake up', due_at: inHours(30), timezone: 'UTC' });
    await phone.sync();
    await Promise.race([woke, new Promise((_, rej) => setTimeout(() => rej(new Error('no wake-up received')), 8000))]);
    client.stop();
    await pc.sync();
    expect((await listItems(pc.db, {})).map((i) => i.title)).toContain('Wake up');
    expect(syncs).toContain('ws:changes');
  });
});
