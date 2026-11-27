import { describe, expect, test } from 'vitest';
import type { ApiReminder } from '@/api/types';
import { applyServerReminder, getItem, listAdherence, listOutbox, replaceOccurrenceWindow } from '@/db/repo';
import { planNotifications } from '@/notifications/planner';
import { handleNotificationResponse } from '@/notifications/response';
import { buildUrl, parseActivationUrl, toResponse } from '~/notifications/activation';
import { CredentialManagerStore } from '~/platform/secureStore';
import { createTauriDb } from '~/platform/tauriDb';
import { WindowsToastPort } from '~/platform/toastPort';
import { buildServices } from '~/services';
import { makeFakeTauri } from './helpers/fakeTauri';

const UUID = (n: number) => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
const future = (h: number) => new Date(Date.now() + h * 3600_000).toISOString().replace(/\.\d+Z$/, 'Z');

function snap(over: Partial<ApiReminder>): ApiReminder {
  return {
    id: UUID(1),
    title: 'Vitamin D',
    description: 'with food',
    category: '',
    due_at: future(30),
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

async function setup() {
  const tauri = makeFakeTauri();
  const svc = await buildServices({
    db: createTauriDb(tauri.call),
    store: new CredentialManagerStore(tauri.call),
    port: new WindowsToastPort(tauri.call),
    fetchImpl: (async () => new Response('{}', { status: 500 })) as typeof fetch,
    baseUrl: 'http://127.0.0.1:1',
  });
  return { tauri, svc };
}

async function seedMedication(svc: Awaited<ReturnType<typeof setup>>['svc'], details = {}) {
  const series = snap({
    kind: 'medication',
    details: { missed_after_minutes: 60, snooze_minutes: 15, hide_on_lock_screen: false, ...details },
    recurrence: { rrule: 'FREQ=DAILY', exdates: [] },
    due_at: future(30),
    series_id: UUID(1),
  });
  await svc.db.transaction((tx) => applyServerReminder(tx, series));
  const t = future(30);
  const occ = {
    occurrence_id: UUID(2),
    series_id: series.id,
    reminder_id: series.id,
    recurring: true,
    original_start: t.slice(0, 19),
    timezone: 'UTC',
    all_day: false,
    scheduled_at: t,
    original_scheduled_at: t,
    effective_at: t,
    snoozed_until: null,
    is_snoozed: false,
    is_overridden: false,
    status: 'active' as const,
    completed_at: null,
    overdue_at: t,
    is_overdue: false,
    title: 'Vitamin D',
    description: 'with food',
    category: '',
    priority: 1,
    override_revision: 0,
    series_revision: 1,
  };
  await svc.db.transaction((tx) => replaceOccurrenceWindow(tx, [occ], past(), future(24 * 40)));
  return { series, occ };
}
const past = () => future(-48);

describe('Windows toasts for specialised reminders', () => {
  test('medication toasts carry Taken / Skip / Snooze; advance warnings carry none; tags are valid', async () => {
    const { tauri, svc } = await setup();
    const meeting = snap({
      id: UUID(5),
      title: 'Review',
      kind: 'meeting',
      due_at: future(48),
      details: { advance_minutes: [15], meeting_status: 'scheduled' },
    });
    await svc.db.transaction((tx) => applyServerReminder(tx, meeting));
    await seedMedication(svc);
    await svc.reconciler.request('t');
    const toasts = [...tauri.toasts.values()];
    expect(toasts.map((t) => t.tag).sort()).toEqual([`occ:${UUID(2)}`, `occ:${UUID(5)}`, `occ:${UUID(5)}+m15`].sort());
    const byTag = (t: string) => toasts.find((x) => x.tag === t)!;
    expect(byTag(`occ:${UUID(2)}`).actions.map((a) => a.label)).toEqual(['Taken', 'Skip', 'Snooze']);
    expect(byTag(`occ:${UUID(5)}+m15`).actions).toEqual([]);
    expect(byTag(`occ:${UUID(5)}`).actions.map((a) => a.label)).toEqual(['Snooze', 'Complete']);
    for (const t of toasts) expect(t.launch.length).toBeLessThan(1800);
  });

  test('activation URLs round-trip the new actions and reject tampering', async () => {
    const { svc } = await setup();
    const { occ } = await seedMedication(svc);
    const items = await svc.db.all<{ occurrence_id: string }>('SELECT occurrence_id FROM occurrences');
    expect(items).toHaveLength(1);
    const item = (await getItem(svc.db, occ.occurrence_id))!;
    const [n] = planNotifications({
      items: [item],
      nowMs: Date.now(),
      horizonDays: 14,
      maxScheduled: 5,
      privacy: false,
      soundEnabled: true,
    });
    for (const a of ['open', 'taken', 'skip', 'snooze', 'complete'] as const) {
      const parsed = parseActivationUrl(buildUrl(n, a));
      expect(parsed).toMatchObject({ action: a, occurrenceId: occ.occurrence_id, kind: 'medication' });
    }
    const good = buildUrl(n, 'taken');
    expect(parseActivationUrl(good.replace('a=taken', 'a=erase'))).toBeNull();
    expect(parseActivationUrl(good.replace('lifesync://action', 'lifesync://open'))).toBeNull(); // host/action must agree
    expect(parseActivationUrl(good + '&adv=zz')).toBeNull();
    expect(parseActivationUrl(good.replace('k=medication', 'k=admin'))).toBeNull();
    expect(parseActivationUrl('https://evil.example/?a=taken')).toBeNull();
    expect(parseActivationUrl('javascript:alert(1)')).toBeNull();
  });

  test('a Taken click records exactly one event even if Windows delivers the URL twice', async () => {
    const { svc } = await setup();
    const { occ } = await seedMedication(svc);
    const item = (await getItem(svc.db, occ.occurrence_id))!;
    const [n] = planNotifications({
      items: [item],
      nowMs: Date.now(),
      horizonDays: 14,
      maxScheduled: 5,
      privacy: false,
      soundEnabled: true,
    });
    const deps = {
      db: svc.db,
      service: svc.reminders,
      adherence: svc.adherence,
      now: Date.now,
      snoozeMinutes: async () => 10,
    };
    const url = buildUrl(n, 'taken');
    const a = await handleNotificationResponse(toResponse(parseActivationUrl(url)!), deps);
    const b = await handleNotificationResponse(toResponse(parseActivationUrl(url)!), deps);
    expect(a).toEqual({ kind: 'taken' });
    expect(b).toMatchObject({ kind: 'ignored', reason: 'duplicate_event' });
    expect(await listAdherence(svc.db)).toHaveLength(1);
    expect((await listOutbox(svc.db)).map((o) => o.entity_type).sort()).toEqual(['adherence', 'occurrence']);
  });

  test('clicking Complete on a medication toast (e.g. a stale pre-update toast) does not mark it taken', async () => {
    const { svc } = await setup();
    const { occ } = await seedMedication(svc);
    const item = (await getItem(svc.db, occ.occurrence_id))!;
    const [n] = planNotifications({
      items: [item],
      nowMs: Date.now(),
      horizonDays: 14,
      maxScheduled: 5,
      privacy: false,
      soundEnabled: true,
    });
    const deps = {
      db: svc.db,
      service: svc.reminders,
      adherence: svc.adherence,
      now: Date.now,
      snoozeMinutes: async () => 10,
    };
    const r = await handleNotificationResponse(toResponse(parseActivationUrl(buildUrl(n, 'complete'))!), deps);
    expect(r).toMatchObject({ kind: 'ignored', reason: 'medication_needs_taken_or_skip' });
    expect(await listAdherence(svc.db)).toHaveLength(0);
    expect((await getItem(svc.db, occ.occurrence_id))?.status).toBe('active');
  });

  test('restart recovery: a new process over the same state re-plans identical notifications without duplicates', async () => {
    const tauri = makeFakeTauri();
    const boot = () =>
      buildServices({
        db: createTauriDb(tauri.call),
        store: new CredentialManagerStore(tauri.call),
        port: new WindowsToastPort(tauri.call),
        fetchImpl: (async () => new Response('{}', { status: 500 })) as typeof fetch,
        baseUrl: 'http://127.0.0.1:1',
      });
    const first = await boot();
    await first.db.transaction((tx) =>
      applyServerReminder(
        tx,
        snap({
          id: UUID(7),
          kind: 'meeting',
          title: 'Review',
          due_at: future(60),
          details: { advance_minutes: [15, 5], meeting_status: 'scheduled' },
        }),
      ),
    );
    await first.reconciler.request('a');
    const before = [...tauri.toasts.keys()].sort();
    const scheduleCalls = before.length;
    const second = await boot(); // "restart"
    await second.reconciler.request('startup');
    expect([...tauri.toasts.keys()].sort()).toEqual(before);
    expect(scheduleCalls).toBeGreaterThan(0);
  });
});
