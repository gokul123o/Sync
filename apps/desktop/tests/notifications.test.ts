import { describe, expect, test } from 'vitest';
import type { ApiOccurrence, ApiReminder } from '@/api/types';
import { applyServerReminder, getKv, listItems, listOutbox, replaceOccurrenceWindow } from '@/db/repo';
import { Reconciler } from '@/notifications/reconciler';
import { CHANNEL_SILENT, planNotifications } from '@/notifications/planner';
import { updateSettings } from '@/settings';
import { buildUrl, fingerprintFromLaunch, parseActivationUrl, toResponse } from '~/notifications/activation';
import { buildServices, type Services } from '~/services';
import { CredentialManagerStore } from '~/platform/secureStore';
import { createTauriDb } from '~/platform/tauriDb';
import { WindowsToastPort } from '~/platform/toastPort';
import { makeFakeTauri, type FakeTauri } from './helpers/fakeTauri';

const U1 = '0b2a1c1e-5a0e-4c6e-9f55-2f4c3a8d9b11';
const HOUR = 3600_000;
const iso = (ms: number) => new Date(Math.floor(ms / 1000) * 1000).toISOString().replace('.000Z', 'Z');
const inHours = (h: number) => iso(Date.now() + h * HOUR);

function reminder(over: Partial<ApiReminder> = {}): ApiReminder {
  return {
    id: crypto.randomUUID(),
    title: 'Pay rent',
    description: '',
    category: '',
    due_at: inHours(30),
    timezone: 'Asia/Kolkata',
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

function occurrence(seriesId: string, hoursAhead: number, over: Partial<ApiOccurrence> = {}): ApiOccurrence {
  const at = inHours(hoursAhead);
  return {
    occurrence_id: crypto.randomUUID(),
    series_id: seriesId,
    reminder_id: seriesId,
    recurring: true,
    original_start: at.slice(0, 19),
    timezone: 'UTC',
    all_day: false,
    scheduled_at: at,
    original_scheduled_at: at,
    effective_at: at,
    snoozed_until: null,
    is_snoozed: false,
    is_overridden: false,
    status: 'active',
    completed_at: null,
    overdue_at: at,
    is_overdue: false,
    title: 'Water plants',
    description: '',
    category: '',
    priority: 1,
    override_revision: 0,
    series_revision: 1,
    ...over,
  };
}

async function setup(): Promise<{ tauri: FakeTauri; svc: Services; rec: Reconciler }> {
  const tauri = makeFakeTauri();
  const svc = await buildServices({
    db: createTauriDb(tauri.call),
    store: new CredentialManagerStore(tauri.call),
    port: new WindowsToastPort(tauri.call),
    fetchImpl: (async () => new Response('{}', { status: 500 })) as typeof fetch,
    baseUrl: 'http://127.0.0.1:1',
  });
  return { tauri, svc, rec: svc.reconciler };
}

describe('activation URLs (toast tap / Snooze / Complete)', () => {
  const desired = () => {
    const r = reminder();
    return planNotifications({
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
          title: 'Title | with & odd "chars"',
          description: '',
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
      maxScheduled: 10,
      privacy: false,
      soundEnabled: true,
    })[0];
  };

  test('round trip: what is built for scheduling is exactly what activation accepts', () => {
    const n = desired();
    for (const action of ['open', 'snooze', 'complete'] as const) {
      const a = parseActivationUrl(buildUrl(n, action));
      expect(a).toMatchObject({
        action,
        occurrenceId: n.occurrenceId,
        reminderId: n.reminderId,
        seriesId: null,
        recurring: false,
        fireAt: n.fireAt,
        fp: n.fingerprint,
      });
    }
    expect(fingerprintFromLaunch(buildUrl(n, 'open'))).toBe(n.fingerprint);
  });

  test('malformed, foreign or tampered URLs are ignored before anything happens', () => {
    const good = buildUrl(desired(), 'snooze');
    const bad = [
      '',
      'garbage',
      'https://evil.example/',
      'file:///c:/windows/system32/cmd.exe',
      'lifesync://other?a=open',
      'lifesync://action',
      good.replace(/o=[0-9a-f-]{36}/, 'o=not-a-uuid'),
      good.replace('a=snooze', 'a=format-disk'),
      good.replace('lifesync://action', 'lifesync://open'),
      good + '&x=' + 'a'.repeat(3000),
      good.replace(/t=\d+/, 't=abc'),
    ];
    for (const u of bad) expect(parseActivationUrl(u), u.slice(0, 60)).toBeNull();
    expect(parseActivationUrl(123 as never)).toBeNull();
  });

  test('toResponse maps to the shared handler with a per-instance, deterministic identity', () => {
    const a = parseActivationUrl(buildUrl(desired(), 'complete'))!;
    const r = toResponse(a);
    expect(r.notification.request.identifier).toBe(`occ:${a.occurrenceId}`);
    expect(r.notification.date).toBe(a.fireAt);
    expect(toResponse(a)).toEqual(r);
  });
});

describe('Windows notification port + reconciler', () => {
  test('schedules a toast per reminder with open, Snooze and Complete actions', async () => {
    const { tauri, svc, rec } = await setup();
    const r = reminder({ due_at: inHours(30), title: 'Pay rent', description: 'Flat 4B' });
    await svc.db.transaction((tx) => applyServerReminder(tx, r));
    const res = await rec.request('test');
    expect(res.errors).toEqual([]);
    const toast = tauri.toasts.get(`occ:${r.id}`)!;
    expect(toast.title).toBe('Pay rent');
    expect(toast.body).toBe('Flat 4B');
    expect(toast.fireAtMs).toBe(Date.parse(r.due_at));
    expect(toast.actions.map((a) => a.label)).toEqual(['Snooze', 'Complete']);
    expect(toast.launch.startsWith('lifesync://open?')).toBe(true);
    expect(parseActivationUrl(toast.actions[0].url)?.action).toBe('snooze');
    expect(toast.silent).toBe(false);
    expect(await getKv(svc.db, 'sched_count')).toBe('1');
  });

  test('repeated reconciliation is idempotent: one toast, no extra OS calls', async () => {
    const { tauri, svc, rec } = await setup();
    await svc.db.transaction((tx) => applyServerReminder(tx, reminder()));
    await rec.request('a');
    const scheduleCalls = () => tauri.commands.filter((c) => c === 'notif_schedule').length;
    const before = scheduleCalls();
    for (let i = 0; i < 4; i++) await rec.request('again');
    expect(scheduleCalls()).toBe(before);
    expect(tauri.commands.filter((c) => c === 'notif_cancel')).toHaveLength(0);
    expect(tauri.toasts.size).toBe(1);
  });

  test('changing the due time replaces the same toast; deleting cancels it', async () => {
    const { tauri, svc, rec } = await setup();
    const r = reminder({ due_at: inHours(30) });
    await svc.db.transaction((tx) => applyServerReminder(tx, r));
    await rec.request('a');
    const moved = inHours(50);
    await svc.reminders.reschedule(r.id, { due_at: moved });
    await rec.request('b');
    expect(tauri.toasts.size).toBe(1);
    expect(tauri.toasts.get(`occ:${r.id}`)!.fireAtMs).toBe(Date.parse(moved));
    await svc.reminders.remove(r.id);
    await rec.request('c');
    expect(tauri.toasts.size).toBe(0);
  });

  test('complete, skip and snooze act on exactly one occurrence of a series', async () => {
    const { tauri, svc, rec } = await setup();
    const series = reminder({ recurrence: { rrule: 'FREQ=DAILY', exdates: [] }, due_at: inHours(-48) });
    series.series_id = series.id;
    await svc.db.transaction((tx) => applyServerReminder(tx, series));
    const occs = [24, 48, 72, 96].map((h) => occurrence(series.id, h));
    await svc.db.transaction((tx) => replaceOccurrenceWindow(tx, occs, inHours(-1), inHours(200)));
    await rec.request('a');
    expect(tauri.toasts.size).toBe(4);
    const items = await listItems(svc.db, { status: 'active' });
    const by = (i: number) => items.find((x) => x.occurrence_id === occs[i].occurrence_id)!;
    await svc.reminders.complete(by(0));
    await svc.reminders.skip(by(1));
    const until = inHours(73);
    await svc.reminders.snooze(by(2), until);
    await rec.request('b');
    expect([...tauri.toasts.keys()].sort()).toEqual(
      [`occ:${occs[2].occurrence_id}`, `occ:${occs[3].occurrence_id}`].sort(),
    );
    expect(tauri.toasts.get(`occ:${occs[2].occurrence_id}`)!.fireAtMs).toBe(Date.parse(until)); // moved
    expect(tauri.toasts.get(`occ:${occs[3].occurrence_id}`)!.fireAtMs).toBe(Date.parse(occs[3].effective_at)); // untouched
    const ops = await listOutbox(svc.db);
    expect(ops.map((o) => o.entity_type)).toEqual(['occurrence', 'occurrence', 'occurrence']);
    expect(ops.every((o) => (o.data as { series_id: string }).series_id === series.id)).toBe(true);
  });

  test('a changed recurrence rule drops the old occurrence toasts until the new feed arrives', async () => {
    const { tauri, svc, rec } = await setup();
    const series = reminder({ recurrence: { rrule: 'FREQ=DAILY', exdates: [] }, due_at: inHours(-48) });
    series.series_id = series.id;
    await svc.db.transaction((tx) => applyServerReminder(tx, series));
    await svc.db.transaction((tx) =>
      replaceOccurrenceWindow(
        tx,
        [24, 48].map((h) => occurrence(series.id, h)),
        inHours(-1),
        inHours(200),
      ),
    );
    await rec.request('a');
    expect(tauri.toasts.size).toBe(2);
    await svc.db.transaction((tx) =>
      applyServerReminder(tx, { ...series, revision: 2, recurrence: { rrule: 'FREQ=WEEKLY', exdates: [] } }),
    );
    await rec.request('b');
    expect(tauri.toasts.size).toBe(0);
    const fresh = occurrence(series.id, 168, { series_revision: 2 });
    await svc.db.transaction((tx) => replaceOccurrenceWindow(tx, [fresh], inHours(-1), inHours(400)));
    await rec.request('c');
    expect([...tauri.toasts.keys()]).toEqual([`occ:${fresh.occurrence_id}`]);
  });

  test('recovers after a restart: the OS still holds the toasts, the local DB is rebuilt from SQLite', async () => {
    const { tauri, svc, rec } = await setup();
    await svc.db.transaction((tx) => applyServerReminder(tx, reminder()));
    await rec.request('a');
    expect(tauri.toasts.size).toBe(1);
    const toastsBefore = new Map(tauri.toasts);
    // "Restart": new services over the same SQLite file contents and the same OS toast store.
    const again = await buildServices({
      db: createTauriDb(tauri.call),
      store: new CredentialManagerStore(tauri.call),
      port: new WindowsToastPort(tauri.call),
      fetchImpl: (async () => new Response('{}', { status: 500 })) as typeof fetch,
      baseUrl: 'http://127.0.0.1:1',
    });
    const calls = tauri.commands.filter((c) => c === 'notif_schedule').length;
    await again.reconciler.request('startup');
    expect(tauri.commands.filter((c) => c === 'notif_schedule').length).toBe(calls); // nothing redundant
    expect(tauri.toasts).toEqual(toastsBefore);
  });

  test('stale metadata: Windows lost the toast (or has an orphan) -> reconciliation fixes both', async () => {
    const { tauri, svc, rec } = await setup();
    const r = reminder();
    await svc.db.transaction((tx) => applyServerReminder(tx, r));
    await rec.request('a');
    expect((await svc.db.all('SELECT * FROM notif_map')).length).toBe(1);
    tauri.toasts.clear(); // e.g. profile reset; notif_map still claims it exists
    tauri.toasts.set(`occ:${U1}`, {
      tag: `occ:${U1}`,
      fireAtMs: Date.now() + HOUR,
      launch: 'lifesync://open?x=1',
      title: 'orphan',
      body: '',
      actions: [],
      silent: false,
    });
    tauri.toasts.set('test:123', {
      tag: 'test:123',
      fireAtMs: Date.now() + HOUR,
      launch: 'lifesync://open?x=1',
      title: 'test toast',
      body: '',
      actions: [],
      silent: false,
    });
    await rec.request('b');
    expect(tauri.toasts.has(`occ:${r.id}`)).toBe(true);
    expect(tauri.toasts.has(`occ:${U1}`)).toBe(false);
    expect(tauri.toasts.has('test:123')).toBe(true); // not ours to touch
  });

  test('scheduling failures are reported, never thrown, and retried by the next run', async () => {
    const { tauri, svc, rec } = await setup();
    await svc.db.transaction((tx) => applyServerReminder(tx, reminder()));
    tauri.failNext.add('notif_schedule');
    const res = await rec.request('a');
    expect(res.errors[0]).toMatch(/schedule failed/);
    expect(await getKv(svc.db, 'last_sched_error')).toMatch(/schedule failed/);
    expect(tauri.toasts.size).toBe(0);
    const ok = await rec.request('b');
    expect(ok.errors).toEqual([]);
    expect(tauri.toasts.size).toBe(1);
    expect(await getKv(svc.db, 'last_sched_error')).toBeNull();
  });

  test('notifications disabled in Windows: nothing scheduled, the state is reported, recovery on re-enable', async () => {
    const { tauri, svc, rec } = await setup();
    await svc.db.transaction((tx) => applyServerReminder(tx, reminder()));
    tauri.setting = 'disabled_for_user';
    const res = await rec.request('a');
    expect(res.permission).toBe('denied');
    expect(res.errors[0]).toMatch(/permission/i);
    expect(tauri.toasts.size).toBe(0);
    expect(await svc.port.getPermission()).toEqual({ status: 'denied', canAskAgain: false });
    tauri.setting = 'enabled';
    await rec.request('b');
    expect(tauri.toasts.size).toBe(1);
  });

  test('privacy and sound settings change the scheduled content', async () => {
    const { tauri, svc, rec } = await setup();
    const r = reminder({ title: 'Secret meds' });
    await svc.db.transaction((tx) => applyServerReminder(tx, r));
    await rec.request('a');
    await updateSettings(svc.db, { privacyMode: true, soundEnabled: false });
    await rec.request('b');
    const t = tauri.toasts.get(`occ:${r.id}`)!;
    expect(JSON.stringify(t)).not.toContain('Secret meds');
    expect(t.silent).toBe(true);
    expect(CHANNEL_SILENT).toBe('reminders-silent');
    expect(tauri.toasts.size).toBe(1);
  });

  test('scheduling is bounded by the configured window and cap', async () => {
    const { tauri, svc, rec } = await setup();
    const series = reminder({ recurrence: { rrule: 'FREQ=DAILY', exdates: [] }, due_at: inHours(-48) });
    series.series_id = series.id;
    await svc.db.transaction((tx) => applyServerReminder(tx, series));
    await svc.db.transaction((tx) =>
      replaceOccurrenceWindow(
        tx,
        Array.from({ length: 25 }, (_, i) => occurrence(series.id, 24 * (i + 1))),
        inHours(-1),
        inHours(24 * 40),
      ),
    );
    await updateSettings(svc.db, { horizonDays: 7, maxScheduled: 3 });
    await rec.request('a');
    expect(tauri.toasts.size).toBe(3);
    await updateSettings(svc.db, { maxScheduled: 60 });
    await rec.request('b');
    expect(tauri.toasts.size).toBe(7);
  });
});
