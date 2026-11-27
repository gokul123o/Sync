/**
 * End-to-end: the real mobile sync stack (Session, Http, SyncEngine, SQLite, Reconciler) against the
 * real Django backend. Two simulated Android devices belong to the same account.
 * The OS notification layer is the only fake (FakePort): real delivery needs a device (docs/testing.md).
 */
import { API_PREFIX } from '@/config';
import { ApiError, createHttp, NetworkError, SessionExpiredError } from '@/api/http';
import type { ApiReminder, Page } from '@/api/types';
import { MemoryTokenStore } from '@/auth/memoryTokenStore';
import { Session } from '@/auth/session';
import { migrate } from '@/db/migrations';
import { getItem, getKv, getReminder, listItems, listOutbox, reapplyReminder } from '@/db/repo';
import { ReminderService } from '@/domain/reminderService';
import { Reconciler } from '@/notifications/reconciler';
import { SyncEngine } from '@/sync/engine';
import { discardOp, reissueOp, retryNow, type Clock } from '@/sync/outbox';
import { FakePort } from '../helpers/env';
import { createNodeDb } from '../helpers/nodeDb';

const BASE = process.env.LIFESYNC_E2E_BASE as string;
const PASSWORD = 'correct-horse-battery-staple-91';
let counter = 0;
const uniqueEmail = () => `e2e${Date.now()}${counter++}@example.com`;
const realClock: Clock = {
  now: () => Date.now(),
  random: () => 0.5,
  uuid: () => globalThis.crypto.randomUUID(),
};
const HOUR = 3600_000;
const iso = (ms: number) =>
  new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
const inHours = (h: number) => iso(Date.now() + h * HOUR);

class Device {
  online = true;
  loseNextPushResponse = false;
  store = new MemoryTokenStore();
  db = createNodeDb();
  port = new FakePort();
  session!: Session;
  http!: ReturnType<typeof createHttp>;
  engine!: SyncEngine;
  reconciler!: Reconciler;
  service!: ReminderService;
  private lastReconcile: Promise<unknown> = Promise.resolve();

  constructor(readonly name: string) {}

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
    await migrate(this.db);
    this.session = new Session({
      store: this.store,
      baseUrl: BASE,
      deviceName: () => this.name,
      fetchImpl: this.fetchImpl,
    });
    this.http = createHttp({
      baseUrl: BASE,
      fetchImpl: this.fetchImpl,
      getAccessToken: this.session.getAccessToken,
      refreshAccessToken: this.session.refreshAccessToken,
    });
    this.reconciler = new Reconciler(this.db, this.port, realClock);
    this.engine = new SyncEngine({
      db: this.db,
      http: this.http,
      getDeviceId: this.session.getDeviceId,
      clock: realClock,
      onDataChanged: () => undefined,
      reconcile: async (r) => void (await this.reconciler.request(r)),
    });
    // Local actions reconcile immediately but never sync by themselves: tests control connectivity.
    this.service = new ReminderService(this.db, realClock, {
      afterLocalChange: (r) => {
        this.lastReconcile = this.reconciler.request(`local:${r}`);
      },
    });
    return this;
  }

  async login(email: string, register = false) {
    return register ? this.session.register(email, PASSWORD) : this.session.login(email, PASSWORD);
  }

  async sync() {
    await retryNow(this.db);
    return this.engine.syncNow('test');
  }

  /** Wait for the reconcile that a local action triggered (the app does this in the background). */
  async settle(): Promise<void> {
    await this.lastReconcile;
  }

  notified(): string[] {
    return this.port.ids();
  }
}

async function twoDevices() {
  const email = uniqueEmail();
  const a = await new Device('Phone A').init();
  const b = await new Device('Tablet B').init();
  await a.login(email, true);
  await b.login(email);
  return { a, b, email };
}

const serverList = async (d: Device) =>
  (await d.http.get<Page<ApiReminder>>(`${API_PREFIX}/reminders/`, { query: { limit: 200 } }))
    .results;

describe('authentication against the real backend', () => {
  test('registers, logs in, and rejects invalid credentials with a useful error', async () => {
    const d = await new Device('Phone').init();
    const email = uniqueEmail();
    const user = await d.login(email, true);
    expect(user.email).toBe(email);
    expect((await d.store.getCredentials())?.access).toBeTruthy();
    expect(await d.store.getDeviceId()).toBeTruthy();

    const other = await new Device('Other').init();
    const err = await other.session.login(email, 'wrong-password-123').catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err.status).toBe(400);
    expect(JSON.stringify(err.details)).toContain('Invalid email or password');
    expect(await other.session.isSignedIn()).toBe(false);
  });

  test('weak passwords and duplicate emails are rejected by the server', async () => {
    const d = await new Device('Phone').init();
    await expect(d.session.register(uniqueEmail(), '12345678')).rejects.toMatchObject({
      status: 400,
    });
    const email = uniqueEmail();
    await d.login(email, true);
    const d2 = await new Device('Phone2').init();
    await expect(d2.session.register(email, PASSWORD)).rejects.toMatchObject({ status: 400 });
  });

  test('an expired access token is refreshed transparently (refresh token rotates) and requests succeed', async () => {
    const d = await new Device('Phone').init();
    await d.login(uniqueEmail(), true);
    const before = await d.store.getCredentials();
    await d.store.setCredentials({ ...before!, access: 'expired.or.garbage' });
    (d.session as unknown as { cache: unknown }).cache = {
      ...before!,
      access: 'expired.or.garbage',
    };
    const me = await d.http.get<{ email: string }>(`${API_PREFIX}/auth/me/`);
    expect(me.email).toBe(before!.email);
    const after = await d.store.getCredentials();
    expect(after!.refresh).not.toBe(before!.refresh); // rotated
    expect(after!.access).not.toBe('expired.or.garbage');
  });

  test('a revoked session ends cleanly: SessionExpiredError, credentials wiped, queued work untouched', async () => {
    const d = await new Device('Phone').init();
    await d.login(uniqueEmail(), true);
    await d.service.create({ title: 'queued', due_at: inHours(5), timezone: 'UTC' });
    const creds = (await d.store.getCredentials())!;
    await d.session.logout(); // server blacklists the refresh token
    // The app still holds a copy of the old (now blacklisted) tokens, e.g. from a restored backup:
    await d.store.setCredentials({ ...creds, access: 'garbage.token.value' });
    (d.session as unknown as { cache: unknown }).cache = {
      ...creds,
      access: 'garbage.token.value',
    };
    const out = await d.engine.syncNow('t');
    expect(out).toMatchObject({ ok: false, sessionExpired: true });
    expect(await d.store.getCredentials()).toBeNull();
    expect(await listOutbox(d.db)).toHaveLength(1);
  });

  test('network failure surfaces as NetworkError, not a crash', async () => {
    const d = await new Device('Phone').init();
    d.online = false;
    await expect(d.login(uniqueEmail())).rejects.toBeInstanceOf(NetworkError);
  });

  test('unauthenticated API calls are rejected', async () => {
    const http = createHttp({
      baseUrl: BASE,
      getAccessToken: async () => null,
      refreshAccessToken: async () => {
        throw new SessionExpiredError();
      },
    });
    await expect(http.get(`${API_PREFIX}/reminders/`)).rejects.toBeInstanceOf(SessionExpiredError);
  });
});

describe('two devices converge through the real sync protocol', () => {
  test('Device A creates; Device B receives it and schedules a notification', async () => {
    const { a, b } = await twoDevices();
    const id = await a.service.create({
      title: 'Pay rent',
      due_at: inHours(30),
      timezone: 'Asia/Kolkata',
      priority: 2,
      category: 'Home',
    });
    expect(await getReminder(a.db, id)).toMatchObject({ local_only: true });
    await a.settle();
    expect(a.notified()).toEqual([`occ:${id}`]); // scheduled immediately, even before upload
    expect((await a.sync()).ok).toBe(true);
    expect(await listOutbox(a.db)).toHaveLength(0);
    expect(await getReminder(a.db, id)).toMatchObject({ local_only: false, revision: 1 });
    expect((await serverList(a)).map((r) => r.id)).toEqual([id]);

    expect((await b.sync()).ok).toBe(true);
    expect(await getReminder(b.db, id)).toMatchObject({
      title: 'Pay rent',
      category: 'Home',
      priority: 2,
      revision: 1,
    });
    expect(b.notified()).toEqual([`occ:${id}`]);
    const n = b.port.scheduled.get(`occ:${id}`)!;
    expect(n.title).toBe('Pay rent');
    expect(Math.abs(n.fireAt - (Date.now() + 30 * HOUR))).toBeLessThan(5_000);
  });

  test('Device B reschedules; Device A reconciles to the new time', async () => {
    const { a, b } = await twoDevices();
    const id = await a.service.create({ title: 'Call', due_at: inHours(10), timezone: 'UTC' });
    await a.sync();
    await b.sync();
    const newDue = inHours(48);
    await b.service.reschedule(id, { due_at: newDue });
    await b.sync();
    await a.sync();
    expect(Date.parse((await getReminder(a.db, id))!.due_at)).toBe(Date.parse(newDue));
    expect(a.port.scheduled.get(`occ:${id}`)!.fireAt).toBe(Date.parse(newDue));
    expect(a.port.scheduled.size).toBe(1);
  });

  test('Device A deletes; Device B cancels the notification', async () => {
    const { a, b } = await twoDevices();
    const id = await a.service.create({ title: 'Temp', due_at: inHours(12), timezone: 'UTC' });
    await a.sync();
    await b.sync();
    expect(b.notified()).toEqual([`occ:${id}`]);
    await a.service.remove(id);
    await a.settle();
    expect(a.notified()).toEqual([]); // optimistic: cancelled before any network
    await a.sync();
    await b.sync();
    expect(await getReminder(b.db, id)).toBeUndefined();
    expect(b.notified()).toEqual([]);
    expect(await serverList(a)).toHaveLength(0);
  });

  test('complete on one device cancels the notification on the other; reopen brings it back', async () => {
    const { a, b } = await twoDevices();
    const id = await a.service.create({ title: 'Task', due_at: inHours(20), timezone: 'UTC' });
    await a.sync();
    await b.sync();
    const [item] = await listItems(a.db, {});
    await a.service.complete(item);
    await a.sync();
    await b.sync();
    expect(b.notified()).toEqual([]);
    expect(await getReminder(b.db, id)).toMatchObject({ is_completed: true });
    const [done] = await listItems(b.db, { status: 'completed' });
    await b.service.reopen(done);
    await b.sync();
    await a.sync();
    expect(a.notified()).toEqual([`occ:${id}`]);
  });

  test('offline edits persist, upload after reconnection, and the other device sees the authoritative result', async () => {
    const { a, b } = await twoDevices();
    a.online = false;
    const id = await a.service.create({
      title: 'Offline made',
      due_at: inHours(40),
      timezone: 'UTC',
    });
    await a.service.update(id, { description: 'edited while offline', priority: 3 });
    expect((await a.sync()).ok).toBe(false);
    const queued = await listOutbox(a.db);
    expect(queued).toHaveLength(1); // create + edit merged, still durable
    expect(queued[0].attempts).toBe(1);
    await a.settle();
    expect(a.notified()).toEqual([`occ:${id}`]); // reminders work offline too

    a.online = true;
    expect((await a.sync()).ok).toBe(true);
    expect(await listOutbox(a.db)).toHaveLength(0);
    await b.sync();
    expect(await getReminder(b.db, id)).toMatchObject({
      title: 'Offline made',
      description: 'edited while offline',
      priority: 3,
    });
  });

  test('a response lost after the server applied the request does not duplicate anything on retry', async () => {
    const { a, b } = await twoDevices();
    const id = await a.service.create({
      title: 'Exactly once',
      due_at: inHours(30),
      timezone: 'UTC',
    });
    a.loseNextPushResponse = true;
    expect((await a.sync()).ok).toBe(false); // server DID create it, client never heard back
    const [pending] = await listOutbox(a.db);
    expect(pending.attempts).toBe(1);
    expect((await a.sync()).ok).toBe(true); // retry with the same op id / idempotency key
    expect(await listOutbox(a.db)).toHaveLength(0);
    const onServer = await serverList(a);
    expect(onServer.filter((r) => r.title === 'Exactly once')).toHaveLength(1);
    await b.sync();
    expect((await listItems(b.db, {})).filter((i) => i.title === 'Exactly once')).toHaveLength(1);
    expect(await getReminder(a.db, id)).toMatchObject({ local_only: false, revision: 1 });
  });

  test('revision conflict: the server version wins locally, "keep mine" re-applies on top of it', async () => {
    const { a, b } = await twoDevices();
    const id = await a.service.create({ title: 'Original', due_at: inHours(30), timezone: 'UTC' });
    await a.sync();
    await b.sync();
    await a.service.update(id, { title: 'Title from A' });
    await b.service.update(id, { title: 'Title from B' });
    expect((await a.sync()).ok).toBe(true);
    expect((await b.sync()).ok).toBe(true); // B pushes against a stale base -> conflict

    expect((await getReminder(b.db, id))?.title).toBe('Title from A'); // authoritative state shown
    const [op] = await listOutbox(b.db);
    expect(op).toMatchObject({ state: 'conflict', data: { title: 'Title from B' } });
    expect(op.conflict?.conflicting_fields).toEqual(['title']);
    expect(await serverList(b)).toMatchObject([{ title: 'Title from A' }]); // nothing overwritten

    await b.db.transaction(async (tx) => {
      await reissueOp(tx, op.op_id, op.conflict!.server_revision, realClock);
      await reapplyReminder(tx, id);
    });
    expect((await b.sync()).ok).toBe(true);
    expect(await listOutbox(b.db)).toHaveLength(0);
    await a.sync();
    expect((await getReminder(a.db, id))?.title).toBe('Title from B');
  });

  test('disjoint edits from two devices merge automatically (no conflict)', async () => {
    const { a, b } = await twoDevices();
    const id = await a.service.create({ title: 'Merge me', due_at: inHours(30), timezone: 'UTC' });
    await a.sync();
    await b.sync();
    await a.service.update(id, { title: 'Renamed on A' });
    await b.service.update(id, { priority: 3 });
    await a.sync();
    await b.sync();
    expect(await listOutbox(b.db)).toHaveLength(0);
    await a.sync();
    expect(await getReminder(a.db, id)).toMatchObject({ title: 'Renamed on A', priority: 3 });
  });

  test('discarding a conflicted change restores the server version everywhere', async () => {
    const { a, b } = await twoDevices();
    const id = await a.service.create({
      title: 'Keep server',
      due_at: inHours(30),
      timezone: 'UTC',
    });
    await a.sync();
    await b.sync();
    await a.service.update(id, { title: 'A wins' });
    await b.service.update(id, { title: 'B loses' });
    await a.sync();
    await b.sync();
    const [op] = await listOutbox(b.db);
    await b.db.transaction(async (tx) => {
      await discardOp(tx, op.op_id);
      await reapplyReminder(tx, id);
    });
    expect(await listOutbox(b.db)).toHaveLength(0);
    expect((await getReminder(b.db, id))?.title).toBe('A wins');
  });

  test('server-side validation errors are shown, never silently dropped', async () => {
    const { a } = await twoDevices();
    await a.service.create({ title: 'Bad zone', due_at: inHours(30), timezone: 'Mars/Base' });
    expect((await a.sync()).ok).toBe(true); // the round worked; the operation was rejected
    const [op] = await listOutbox(a.db);
    expect(op.state).toBe('rejected');
    expect(op.last_error).toContain('validation_error');
  });

  test('a device removed by the user stops syncing and reports it', async () => {
    const { a, b } = await twoDevices();
    const deviceB = (await b.session.getDeviceId())!;
    await a.http.del(`${API_PREFIX}/devices/${deviceB}/`);
    await b.service.create({ title: 'From revoked', due_at: inHours(30), timezone: 'UTC' });
    const out = await b.sync();
    expect(out.ok).toBe(false);
    expect(await listOutbox(b.db)).toHaveLength(1); // preserved, not lost
  });
});

describe('recurring reminders use the backend occurrence engine', () => {
  const dailyFromTomorrow = () => ({
    title: 'Water plants',
    due_at: inHours(24),
    timezone: 'UTC',
    recurrence: { rrule: 'FREQ=DAILY', exdates: [] },
  });

  test('occurrences are cached from the server feed and each gets its own notification', async () => {
    const { a } = await twoDevices();
    const id = await a.service.create(dailyFromTomorrow());
    await a.settle();
    expect(a.notified()).toEqual([]); // not expandable offline: no local recurrence math, by design
    expect((await a.sync()).ok).toBe(true);
    const items = await listItems(a.db, { status: 'active' });
    expect(items.length).toBeGreaterThanOrEqual(13);
    expect(items.every((i) => i.series_id === id && i.recurring)).toBe(true);
    expect(a.notified().length).toBe(Math.min(items.length, a.port.scheduled.size));
    expect(a.port.scheduled.size).toBeGreaterThanOrEqual(13);
    expect(new Set(items.map((i) => i.occurrence_id)).size).toBe(items.length);
    // Server-supplied stable ids: deterministic uuid5, not random.
    expect(items[0].occurrence_id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-5[0-9a-f]{3}-/);
  });

  test('skip one occurrence: only that notification disappears, on both devices, series untouched', async () => {
    const { a, b } = await twoDevices();
    const id = await a.service.create(dailyFromTomorrow());
    await a.sync();
    await b.sync();
    const before = [...b.notified()];
    const items = await listItems(a.db, { status: 'active' });
    const target = items[2];
    await a.service.skip(target);
    await a.settle();
    expect(a.notified()).not.toContain(`occ:${target.occurrence_id}`);
    await a.sync();
    await b.sync();
    expect(b.notified()).not.toContain(`occ:${target.occurrence_id}`);
    expect(b.notified().length).toBe(before.length - 1);
    expect((await getItem(b.db, target.occurrence_id))?.status).toBe('skipped');
    expect((await getReminder(b.db, id))?.revision).toBe(1); // the series itself was not modified
    const server = await serverList(a);
    expect(server).toHaveLength(1);
  });

  test('snooze one occurrence moves only its notification and survives sync', async () => {
    const { a, b } = await twoDevices();
    await a.service.create(dailyFromTomorrow());
    await a.sync();
    await b.sync();
    const items = await listItems(a.db, { status: 'active' });
    const target = items[1];
    const until = iso(Date.parse(target.effective_at) + 3 * HOUR);
    await a.service.snooze(target, until);
    await a.sync();
    await b.sync();
    expect(b.port.scheduled.get(`occ:${target.occurrence_id}`)!.fireAt).toBe(Date.parse(until));
    const untouched = items[2];
    expect(b.port.scheduled.get(`occ:${untouched.occurrence_id}`)!.fireAt).toBe(
      Date.parse(untouched.effective_at),
    );
    expect(await getItem(a.db, target.occurrence_id)).toMatchObject({
      snoozed_until: until,
      base_revision: 1,
    });
  });

  test('complete one occurrence from an offline device: queued, uploaded later, others unaffected', async () => {
    const { a, b } = await twoDevices();
    await a.service.create(dailyFromTomorrow());
    await a.sync();
    await b.sync();
    const items = await listItems(b.db, { status: 'active' });
    b.online = false;
    await b.service.complete(items[0]);
    await b.settle();
    expect((await b.sync()).ok).toBe(false);
    expect(await listOutbox(b.db)).toHaveLength(1);
    expect(b.notified()).not.toContain(`occ:${items[0].occurrence_id}`);
    b.online = true;
    await b.sync();
    await a.sync();
    expect((await getItem(a.db, items[0].occurrence_id))?.status).toBe('completed');
    expect((await getItem(a.db, items[1].occurrence_id))?.status).toBe('active');
    expect(a.notified()).not.toContain(`occ:${items[0].occurrence_id}`);
  });

  test('changing the recurrence rule on one device rebuilds the other device schedule from the server feed', async () => {
    const { a, b } = await twoDevices();
    const id = await a.service.create(dailyFromTomorrow());
    await a.sync();
    await b.sync();
    expect(b.notified().length).toBeGreaterThanOrEqual(13);
    await a.service.update(id, { recurrence: { rrule: 'FREQ=WEEKLY', exdates: [] } });
    await a.sync();
    await b.sync();
    expect(await getKv(b.db, 'occ_refresh_needed')).toBeNull(); // consumed by the refresh in the same round
    const weekly = await listItems(b.db, { status: 'active' });
    expect(weekly.length).toBeGreaterThanOrEqual(4); // ~30 days of a weekly rule, instead of ~30 daily ones
    expect(weekly.length).toBeLessThanOrEqual(5);
    const withinHorizon = weekly.filter(
      (i) => Date.parse(i.effective_at) <= Date.now() + 14 * 24 * HOUR,
    ).length;
    expect(b.notified().length).toBe(withinHorizon);
    expect(a.notified().length).toBe(b.notified().length);
  });

  test('deleting a series cancels every occurrence notification on the other device', async () => {
    const { a, b } = await twoDevices();
    const id = await a.service.create(dailyFromTomorrow());
    await a.sync();
    await b.sync();
    expect(b.notified().length).toBeGreaterThan(5);
    await a.service.remove(id);
    await a.sync();
    await b.sync();
    expect(b.notified()).toEqual([]);
    expect(await listItems(b.db, {})).toEqual([]);
  });

  test('an invalid rule is rejected by the server and shown to the user', async () => {
    const { a } = await twoDevices();
    await a.service.create({
      ...dailyFromTomorrow(),
      recurrence: { rrule: 'FREQ=SECONDLY', exdates: [] },
    });
    await a.sync();
    const [op] = await listOutbox(a.db);
    expect(op.state).toBe('rejected');
    expect(op.last_error).toMatch(/validation_error/);
  });
});
