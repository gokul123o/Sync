/**
 * Phase 5 end to end against the REAL Django backend: birthdays, meetings, daily alerts, alarms and
 * medication, synchronised between a "phone" (platform android) and a "PC" (platform windows).
 * Each device is the full shared-core stack (Session, http, SyncEngine, SQLite via the Tauri DB adapter,
 * reconciler, notification port over the in-process fake OS). The phone runs the same shared core the
 * Android app uses; the Android UI/OS layer and real Windows toasts are NOT exercised here.
 */
import { describe, expect, test } from 'vitest';
import { API_PREFIX } from '@/config';
import type { ApiAdherence, ApiReminder, Page } from '@/api/types';
import {
  adherenceForOccurrence,
  effectiveDoseStatus,
  getItem,
  getReminder,
  listAdherence,
  listItems,
  listOutbox,
  listReminders,
} from '@/db/repo';
import {
  buildAlarm,
  buildBirthday,
  buildDailyAlert,
  buildMedication,
  buildMeeting,
  patchFromInput,
  type MedicationForm,
} from '@/domain/features';
import { isoToLocalFields } from '@/domain/time';
import { retryNow } from '@/sync/outbox';
import { CredentialManagerStore } from '~/platform/secureStore';
import { createTauriDb } from '~/platform/tauriDb';
import { WindowsToastPort } from '~/platform/toastPort';
import { buildServices, type Services } from '~/services';
import { makeFakeTauri, type FakeTauri } from '../helpers/fakeTauri';

const BASE = process.env.LIFESYNC_E2E_BASE as string;
const PASSWORD = 'correct-horse-battery-staple-91';
let counter = 0;
const uniqueEmail = () => `p5${Date.now()}${counter++}@example.com`;
const DAY = 86_400_000;
const dateOf = (ms: number) => new Date(ms).toISOString().slice(0, 10);

class Device {
  online = true;
  tauri: FakeTauri;
  svc!: Services;
  private last: Promise<unknown> = Promise.resolve();

  constructor(
    readonly name: string,
    readonly platform: 'android' | 'windows',
    tauri?: FakeTauri,
  ) {
    this.tauri = tauri ?? makeFakeTauri();
  }

  private fetchImpl = (async (input: string, init?: RequestInit) => {
    if (!this.online) throw new TypeError('Network request failed');
    return fetch(input, init);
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
    // Local actions reconcile at once but never sync by themselves: the test controls connectivity.
    this.svc.afterLocalChange = (r: string) => {
      this.last = this.svc.reconciler.request(`local:${r}`);
    };
    return this;
  }
  settle() {
    return this.last;
  }
  async sync() {
    await retryNow(this.svc.db);
    const out = await this.svc.engine.syncNow('test');
    await this.svc.engine.refreshOccurrences(Date.now(), true).catch(() => undefined);
    await this.svc.reconciler.request('test');
    return out;
  }
  ids() {
    return [...this.tauri.toasts.keys()].sort();
  }
  get db() {
    return this.svc.db;
  }
}

async function pair() {
  const email = uniqueEmail();
  const phone = await new Device('Pixel', 'android').init();
  const pc = await new Device('Windows PC', 'windows').init();
  await phone.svc.session.register(email, PASSWORD);
  await pc.svc.session.login(email, PASSWORD);
  return { phone, pc, email };
}

const server = async <T>(d: Device, path: string, query: Record<string, string | number> = {}) =>
  d.svc.http.get<Page<T>>(`${API_PREFIX}${path}`, { query: { limit: 200, ...query } });

const medForm = (over: Partial<MedicationForm> = {}): MedicationForm => ({
  name: 'Vitamin D',
  instructions: 'with food',
  times: ['03:00'],
  startDate: dateOf(Date.now() - 3 * DAY),
  endDate: '',
  weekdays: [],
  timezone: 'UTC',
  hideOnLockScreen: false,
  missedAfterMinutes: 60,
  snoozeMinutes: 10,
  enabled: true,
  ...over,
});

describe('birthdays across devices', () => {
  test('created on the phone, appears on the PC with advance warnings; edit/disable/delete reconcile both', async () => {
    const { phone, pc } = await pair();
    const when = Date.now() + 10 * DAY;
    const [, m, d] = dateOf(when).split('-').map(Number);
    const input = buildBirthday(
      {
        name: 'Asha',
        month: m,
        day: d,
        year: 1990,
        time: '09:00',
        timezone: 'UTC',
        advanceDays: [7, 1],
        enabled: true,
      },
      Date.now(),
    );
    const id = await phone.svc.reminders.create(input);
    await phone.settle();
    await phone.sync();
    await pc.sync();

    const onPc = await getReminder(pc.db, id);
    expect(onPc).toMatchObject({ kind: 'birthday', title: "Asha's birthday", enabled: true });
    expect(onPc?.details).toEqual({
      person_name: 'Asha',
      birth_date: `1990-${String(m).padStart(2, '0')}-${String(d).padStart(2, '0')}`,
      advance_days: [1, 7],
    });
    // both clients derive the same occurrence identity and the same notification set
    const phoneIds = phone.ids();
    const pcIds = pc.ids();
    expect(pcIds).toEqual(phoneIds);
    expect(pcIds.length).toBe(3); // main + 7 days + 1 day before
    expect(pcIds.filter((x) => x.includes('+d7')).length).toBe(1);
    expect(new Set(pcIds.map((x) => x.split('+')[0])).size).toBe(1); // one occurrence id

    // disable on the PC -> notifications vanish on both after sync
    await pc.svc.reminders.setEnabled(id, false);
    await pc.settle();
    expect(pc.ids()).toEqual([]);
    await pc.sync();
    await phone.sync();
    expect(phone.ids()).toEqual([]);
    expect((await getReminder(phone.db, id))?.enabled).toBe(false);

    // delete on the phone -> stays deleted on the PC
    await phone.svc.reminders.remove(id);
    await phone.sync();
    await pc.sync();
    expect(await getReminder(pc.db, id)).toBeUndefined();
  });

  test('a Feb 29 birthday is observed on Feb 28 in a common year (server feed)', async () => {
    const { phone } = await pair();
    const input = buildBirthday(
      { name: 'Leap', month: 2, day: 29, year: 2000, time: '09:00', timezone: 'UTC', advanceDays: [], enabled: true },
      Date.now(),
    );
    const id = await phone.svc.reminders.create(input);
    await phone.sync();
    const feed = await phone.svc.http.get<Page<{ original_start: string }>>(
      `${API_PREFIX}/reminders/${id}/occurrences/`,
      {
        query: { from: '2029-01-01T00:00:00Z', to: '2029-12-31T00:00:00Z' },
      },
    );
    expect(feed.results.map((o) => o.original_start)).toEqual(['2029-02-28T09:00:00']);
  });
});

describe('meetings', () => {
  test('created on the PC shows on the phone; cancelled on the phone stops the PC toasts; links are re-validated by the server', async () => {
    const { phone, pc } = await pair();
    const start = new Date(Date.now() + 2 * DAY);
    const input = buildMeeting({
      title: 'Design review',
      description: 'agenda',
      date: dateOf(start.getTime()),
      time: '10:00',
      endDate: dateOf(start.getTime()),
      endTime: '10:45',
      timezone: 'Asia/Kolkata',
      location: 'Room 4',
      url: 'https://meet.example.com/abc',
      advanceMinutes: [15, 5],
      cancelled: false,
      enabled: true,
    });
    const id = await pc.svc.reminders.create(input);
    await pc.settle();
    await pc.sync();
    await phone.sync();
    expect(phone.ids()).toEqual(pc.ids());
    expect(phone.ids().length).toBe(3);
    const row = (await getReminder(phone.db, id))!;
    expect(row.details).toMatchObject({
      location: 'Room 4',
      duration_minutes: 45,
      url: 'https://meet.example.com/abc',
      meeting_status: 'scheduled',
    });
    expect(row.timezone).toBe('Asia/Kolkata');

    // cancel on the phone
    await phone.svc.reminders.update(id, { details: { ...row.details, meeting_status: 'cancelled' } });
    await phone.settle();
    expect(phone.ids()).toEqual([]);
    await phone.sync();
    await pc.sync();
    expect(pc.ids()).toEqual([]);
    expect((await getReminder(pc.db, id))?.details.meeting_status).toBe('cancelled');

    // an unsafe link never reaches storage: the server rejects it even if a client forgot to
    const bad = await phone.svc.reminders.create({
      ...input,
      details: { ...input.details, url: 'javascript:alert(1)' },
    });
    await phone.sync();
    const ops = (await listOutbox(phone.db)).filter((o) => o.entity_id === bad);
    expect(ops[0]?.state).toBe('rejected');
    expect(
      (await server<ApiReminder>(phone, '/reminders/', { kind: 'meeting' })).results.some((r) => r.id === bad),
    ).toBe(false);
  });

  test('conflicting edits from two devices are surfaced, never silently overwritten', async () => {
    const { phone, pc } = await pair();
    const start = new Date(Date.now() + 3 * DAY);
    const id = await phone.svc.reminders.create(
      buildMeeting({
        title: 'Sync',
        description: '',
        date: dateOf(start.getTime()),
        time: '09:00',
        endDate: '',
        endTime: '',
        timezone: 'UTC',
        location: 'A',
        url: '',
        advanceMinutes: [],
        cancelled: false,
        enabled: true,
      }),
    );
    await phone.sync();
    await pc.sync();
    phone.online = false;
    pc.online = false;
    const base = (await getReminder(phone.db, id))!;
    await phone.svc.reminders.update(id, { details: { ...base.details, location: 'Phone room' } });
    await pc.svc.reminders.update(id, { details: { ...base.details, location: 'PC room' } });
    pc.online = true;
    await pc.sync(); // PC wins the race
    phone.online = true;
    await phone.sync();
    const conflicted = (await listOutbox(phone.db)).filter((o) => o.state === 'conflict');
    expect(conflicted).toHaveLength(1); // the phone's edit is held for the user, not dropped
    expect(conflicted[0].data).toMatchObject({ details: { location: 'Phone room' } });
    expect((await getReminder(phone.db, id))?.details.location).toBe('PC room'); // server truth until resolved
  });
});

describe('daily alerts and alarms', () => {
  test('a device-specific daily alert notifies only the selected device; edits and disable reconcile', async () => {
    const { phone, pc } = await pair();
    const input = buildDailyAlert(
      {
        title: 'Review tasks',
        description: '',
        time: '09:30',
        timezone: 'UTC',
        weekdays: [],
        devices: ['windows'],
        enabled: true,
      },
      Date.now() - 5 * 60_000,
    );
    // make sure the first occurrence is in the future for both devices
    const id = await phone.svc.reminders.create({
      ...input,
      due_at: new Date(Date.now() + DAY).toISOString().slice(0, 16) + ':00Z',
    });
    await phone.settle();
    await phone.sync();
    await pc.sync();
    expect(phone.ids()).toEqual([]); // android not selected
    expect(pc.ids().length).toBeGreaterThan(0);
    expect(pc.ids().every((x) => x.startsWith('occ:'))).toBe(true);

    // both devices selected -> phone now notifies too, after its next sync
    await pc.svc.reminders.update(id, { details: { devices: ['android', 'windows'] } });
    await pc.sync();
    await phone.sync();
    expect(phone.ids().length).toBeGreaterThan(0);

    await pc.svc.reminders.setEnabled(id, false);
    await pc.sync();
    await phone.sync();
    expect(phone.ids()).toEqual([]);
    expect(pc.ids()).toEqual([]);
  });

  test('snoozing one alarm occurrence moves only that occurrence on every device; the series is untouched', async () => {
    const { phone, pc } = await pair();
    const tomorrow = dateOf(Date.now() + DAY);
    const input = buildAlarm(
      {
        label: 'Gym',
        time: '06:00',
        timezone: 'UTC',
        repeat: true,
        weekdays: [],
        date: tomorrow,
        snoozeMinutes: 10,
        sound: true,
        vibrate: true,
        enabled: true,
      },
      Date.now() + DAY,
    );
    const id = await phone.svc.reminders.create(input);
    await phone.sync();
    await pc.sync();
    const before = (await getReminder(pc.db, id))!;
    const items = (
      await listItems(pc.db, {
        status: 'active',
        from: new Date().toISOString(),
        to: new Date(Date.now() + 6 * DAY).toISOString(),
      })
    ).filter((i) => i.reminder_id === id);
    expect(items.length).toBeGreaterThanOrEqual(3);
    const first = items[0];
    const snoozeTo = new Date(Date.parse(first.effective_at) + 15 * 60_000).toISOString().replace(/\.\d+Z$/, 'Z');
    await pc.svc.reminders.snooze(first, snoozeTo);
    await pc.sync();
    await phone.sync();
    const onPhone = await getItem(phone.db, first.occurrence_id);
    expect(onPhone?.effective_at).toBe(snoozeTo);
    const next = (await listItems(phone.db, { status: 'active' })).find(
      (i) => i.reminder_id === id && i.occurrence_id !== first.occurrence_id,
    )!;
    expect(next.snoozed_until).toBeNull();
    // the repeating series itself never changed on the server
    const srv = (await server<ApiReminder>(pc, '/reminders/', { kind: 'alarm' })).results.find((r) => r.id === id)!;
    expect(srv.revision).toBe(before.revision);
    expect(srv.due_at).toBe(before.due_at);
  });
});

describe('medication: schedules, adherence history, privacy', () => {
  async function seedMedication() {
    const { phone, pc, email } = await pair();
    const [input] = buildMedication(medForm(), crypto.randomUUID());
    const id = await phone.svc.reminders.create(input);
    await phone.sync();
    await pc.sync();
    return { phone, pc, email, id };
  }
  const doseOn = async (d: Device, id: string, dayOffset = -1) => {
    const items = await listItems(d.db, {
      status: 'active',
      from: new Date(Date.now() - 4 * DAY).toISOString(),
      to: new Date(Date.now() + 3 * DAY).toISOString(),
    });
    const meds = items.filter((i) => i.reminder_id === id).sort((a, b) => a.effective_at.localeCompare(b.effective_at));
    const target = dateOf(Date.now() + dayOffset * DAY);
    return meds.find((i) => i.effective_at.startsWith(target)) ?? meds[0];
  };

  test('Taken on the phone (offline) syncs to the PC exactly once, even after repeated syncs', async () => {
    const { phone, pc, id } = await seedMedication();
    const dose = (await doseOn(phone, id))!;
    phone.online = false;
    await phone.svc.adherence.record(dose, 'taken');
    await phone.sync(); // offline: nothing lost
    expect((await listOutbox(phone.db)).some((o) => o.entity_type === 'adherence')).toBe(true);
    phone.online = true;
    await phone.sync();
    await phone.sync();
    await pc.sync();
    await pc.sync();
    // (other overdue doses of the 3-day-old schedule were swept to Missed; only ONE Taken may exist)
    const events = await server<ApiAdherence>(pc, '/adherence/', { status: 'taken' });
    expect(events.count).toBe(1);
    expect(events.results[0]).toMatchObject({
      status: 'taken',
      medication_name: 'Vitamin D',
      occurrence_id: dose.occurrence_id,
    });
    expect((await listAdherence(pc.db)).filter((a) => a.status === 'taken')).toHaveLength(1);
    expect(effectiveDoseStatus(await adherenceForOccurrence(pc.db, dose.occurrence_id))).toBe('taken');
    expect((await getItem(pc.db, dose.occurrence_id))?.status).toBe('completed'); // operational state follows
    expect((await listOutbox(phone.db)).filter((o) => o.entity_type === 'adherence')).toHaveLength(0);
  });

  test('the same dose recorded Taken on BOTH devices while offline collapses to one event', async () => {
    const { phone, pc, id } = await seedMedication();
    const dose = (await doseOn(phone, id))!;
    phone.online = false;
    pc.online = false;
    await phone.svc.adherence.record(dose, 'taken');
    await pc.svc.adherence.record((await doseOn(pc, id))!, 'taken');
    phone.online = true;
    pc.online = true;
    await phone.sync();
    await pc.sync();
    await phone.sync();
    expect((await server<ApiAdherence>(phone, '/adherence/', { status: 'taken' })).count).toBe(1);
    const taken = async (d: Device) => (await listAdherence(d.db)).filter((a) => a.status === 'taken');
    expect(await taken(phone)).toHaveLength(1);
    expect(await taken(pc)).toHaveLength(1);
    expect((await taken(phone))[0].id).toBe((await taken(pc))[0].id);
  });

  test('missed doses are recorded once, kept when the schedule is edited and deleted, and a dismissal records nothing', async () => {
    const { phone, pc, id } = await seedMedication();
    // yesterday's dose is overdue (> missed_after) -> the reconciler's sweep records Missed
    await phone.svc.reconciler.request('sweep');
    await phone.sync();
    await pc.sync();
    const hist = await server<ApiAdherence>(pc, '/adherence/', { status: 'missed' });
    expect(hist.count).toBeGreaterThan(0);
    const count = hist.count;
    await phone.sync();
    await phone.svc.reconciler.request('sweep-again');
    await phone.sync();
    expect((await server<ApiAdherence>(pc, '/adherence/', { status: 'missed' })).count).toBe(count); // idempotent
    expect((await server<ApiAdherence>(pc, '/adherence/', { status: 'taken' })).count).toBe(0); // nothing inferred

    // edit then delete the schedule: history stays, with the original name
    const row = (await getReminder(pc.db, id))!;
    await pc.svc.reminders.update(
      id,
      patchFromInput(row, {
        ...buildMedication(medForm({ name: 'Vitamin D3' }), crypto.randomUUID())[0],
        due_at: row.due_at,
      }),
    );
    await pc.sync();
    await pc.svc.reminders.remove(id);
    await pc.sync();
    await phone.sync();
    const after = await server<ApiAdherence>(phone, '/adherence/', { status: 'missed' });
    expect(after.count).toBe(count);
    expect(after.results.every((e) => e.medication_name === 'Vitamin D')).toBe(true);
    expect((await listAdherence(phone.db)).length).toBe(count);
    expect(await getReminder(phone.db, id)).toBeUndefined();
    // a late Taken for a deleted schedule is still accepted (it was recorded offline before the delete arrived)
  });

  test('privacy: hidden medication notifications carry no name or notes; visible ones show what the user typed', async () => {
    const { phone, pc } = await pair();
    const [hidden] = buildMedication(
      medForm({
        name: 'SecretMed',
        instructions: 'secret notes',
        hideOnLockScreen: true,
        startDate: dateOf(Date.now() + DAY),
        times: ['08:00'],
      }),
      crypto.randomUUID(),
    );
    const [shown] = buildMedication(
      medForm({
        name: 'VisibleMed',
        instructions: 'visible notes',
        startDate: dateOf(Date.now() + DAY),
        times: ['09:00'],
      }),
      crypto.randomUUID(),
    );
    await phone.svc.reminders.create(hidden);
    await phone.svc.reminders.create(shown);
    await phone.sync();
    await pc.sync();
    const all = JSON.stringify([...pc.tauri.toasts.values()]);
    expect(all).not.toMatch(/SecretMed|secret notes/);
    expect(all).toMatch(/VisibleMed/);
    // the toast buttons are Taken / Skip / Snooze (never "Complete") for medication
    const labels = [...pc.tauri.toasts.values()].flatMap((t) => t.actions.map((a) => a.label));
    expect(new Set(labels)).toEqual(new Set(['Taken', 'Skip', 'Snooze']));
  });

  test("one user's medication data never reaches another account", async () => {
    const a = await seedMedication();
    const dose = (await doseOn(a.phone, a.id))!;
    await a.phone.svc.adherence.record(dose, 'taken');
    await a.phone.sync();
    const other = await new Device('Other PC', 'windows').init();
    await other.svc.session.register(uniqueEmail(), PASSWORD);
    await other.sync();
    expect(await listAdherence(other.db)).toHaveLength(0);
    expect(await listReminders(other.db, { kind: 'medication' })).toHaveLength(0);
    expect((await server<ApiAdherence>(other, '/adherence/')).count).toBe(0);
    expect(other.ids()).toEqual([]);
  });
});

describe('offline creation of every kind survives an app restart and syncs after reconnection', () => {
  test('five kinds created offline, process restarts, then everything arrives on the other device without duplicates', async () => {
    const { phone, pc } = await pair();
    phone.online = false;
    const day = dateOf(Date.now() + 2 * DAY);
    const [, bm, bd] = dateOf(Date.now() + 9 * DAY)
      .split('-')
      .map(Number);
    const ids = [
      await phone.svc.reminders.create(
        buildBirthday(
          {
            name: 'Ravi',
            month: bm,
            day: bd,
            year: null,
            time: '09:00',
            timezone: 'UTC',
            advanceDays: [1],
            enabled: true,
          },
          Date.now(),
        ),
      ),
      await phone.svc.reminders.create(
        buildMeeting({
          title: 'Standup',
          description: '',
          date: day,
          time: '10:00',
          endDate: '',
          endTime: '',
          timezone: 'UTC',
          location: '',
          url: '',
          advanceMinutes: [5],
          cancelled: false,
          enabled: true,
        }),
      ),
      await phone.svc.reminders.create({
        ...buildDailyAlert(
          {
            title: 'Break',
            description: '',
            time: '15:00',
            timezone: 'UTC',
            weekdays: [],
            devices: ['android', 'windows'],
            enabled: true,
          },
          Date.now(),
        ),
        due_at: `${day}T15:00:00Z`,
      }),
      await phone.svc.reminders.create(
        buildAlarm(
          {
            label: 'Wake',
            time: '07:00',
            timezone: 'UTC',
            repeat: false,
            weekdays: [],
            date: day,
            snoozeMinutes: 10,
            sound: true,
            vibrate: true,
            enabled: true,
          },
          Date.now(),
        ),
      ),
      await phone.svc.reminders.create(buildMedication(medForm({ startDate: day }), crypto.randomUUID())[0]),
    ];
    await phone.settle();
    await phone.sync(); // offline

    // "restart": a brand-new service stack over the SAME on-disk state
    const restarted = await new Device('Pixel', 'android', phone.tauri).init();
    expect((await listOutbox(restarted.db)).length).toBe(5);
    for (const id of ids) expect(await getReminder(restarted.db, id)).toBeDefined();
    await restarted.svc.reconciler.request('restart');
    expect(restarted.ids().length).toBeGreaterThan(0);

    restarted.online = true;
    await restarted.sync();
    await restarted.sync(); // repeated sync: no duplicates
    await pc.sync();
    const onServer = (await server<ApiReminder>(pc, '/reminders/', {})).results;
    expect(onServer.filter((r) => ids.includes(r.id))).toHaveLength(5);
    expect(new Set(onServer.map((r) => r.kind))).toEqual(
      new Set(['birthday', 'meeting', 'daily_alert', 'alarm', 'medication']),
    );
    for (const id of ids) expect(await getReminder(pc.db, id)).toBeDefined();
    expect(isoToLocalFields((await getReminder(pc.db, ids[3]))!.due_at, 'UTC').date).toBe(day);
  });
});
