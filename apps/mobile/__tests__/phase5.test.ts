import { createHttp } from '@/api/http';
import type { ApiAdherence, PullResponse, PushResponse, PushResult } from '@/api/types';
import { MIGRATIONS, migrate } from '@/db/migrations';
import {
  adherenceForOccurrence,
  applyServerReminder,
  effectiveDoseStatus,
  getItem,
  getReminder,
  listAdherence,
  listItems,
  listOutbox,
  replaceOccurrenceWindow,
  wipeAll,
} from '@/db/repo';
import type { Db } from '@/db/types';
import { AdherenceService, adherenceEventId } from '@/domain/adherenceService';
import {
  alarmSchema,
  birthdayFormSchema,
  buildAlarm,
  buildBirthday,
  buildDailyAlert,
  buildMedication,
  buildMeeting,
  checkMeetingUrl,
  dailyAlertSchema,
  firstDateOnWeekdays,
  medicationFromRows,
  medicationSchema,
  meetingFormSchema,
  nextBirthday,
  weekdayRrule,
  type MedicationForm,
} from '@/domain/features';
import { ReminderService } from '@/domain/reminderService';
import {
  ACTION_COMPLETE,
  ACTION_SKIP,
  ACTION_SNOOZE,
  ACTION_TAKEN,
  planNotifications,
  type PlanInput,
} from '@/notifications/planner';
import { Reconciler } from '@/notifications/reconciler';
import {
  DEFAULT_ACTION,
  handleNotificationResponse,
  type ResponseLike,
} from '@/notifications/response';
import { SyncEngine } from '@/sync/engine';
import { retryNow } from '@/sync/outbox';
import { createNodeDb } from './helpers/nodeDb';
import { FakePort, T0, makeClock, makeDb, occSnap, reminderSnap, uid } from './helpers/env';

let db: Db;
let port: FakePort;
let clock = makeClock();
let service: ReminderService;
let adherence: AdherenceService;
let reconciler: Reconciler;

beforeEach(async () => {
  db = await makeDb();
  port = new FakePort();
  clock = makeClock();
  service = new ReminderService(db, clock, { afterLocalChange: () => undefined });
  adherence = new AdherenceService(db, clock, service, { afterLocalChange: () => undefined });
  reconciler = new Reconciler(db, port, clock, () => undefined, {
    platform: 'android',
    sweeps: [() => adherence.sweepMissed()],
  });
});

const server = (snap: ReturnType<typeof reminderSnap>) =>
  db.transaction((tx) => applyServerReminder(tx, snap));

async function seedMedication(over: Record<string, unknown> = {}, days = [21, 22]) {
  const series = reminderSnap({
    title: 'Vitamin D',
    description: 'with food',
    kind: 'medication',
    details: { missed_after_minutes: 60, snooze_minutes: 15, hide_on_lock_screen: false },
    due_at: '2030-01-18T03:30:00Z',
    recurrence: { rrule: 'FREQ=DAILY', exdates: [] },
    ...over,
  });
  series.series_id = series.id;
  await server(series);
  const occs = days.map((d) =>
    occSnap(series.id, d, { title: 'Vitamin D', description: 'with food' }),
  );
  await db.transaction((tx) =>
    replaceOccurrenceWindow(tx, occs, '2030-01-10T00:00:00Z', '2030-02-20T00:00:00Z'),
  );
  return { series, occs };
}

// ------------------------------------------------------------------ storage migration

describe('schema v2', () => {
  test('upgrading a v1 database keeps reminders and the outbox and defaults the new columns', async () => {
    const old = createNodeDb();
    await migrate(old, [MIGRATIONS[0]]);
    await old.run(
      `INSERT INTO reminders (id,title,due_at,timezone,revision) VALUES ('r1','Old','2030-01-22T03:30:00Z','UTC',3)`,
    );
    await old.run(
      `INSERT INTO outbox (op_id,idempotency_key,entity_type,entity_id,op_type,data,state,created_at) VALUES ('o1','o1','reminder','r1','update','{}','pending',1)`,
    );
    expect(await migrate(old)).toBe(MIGRATIONS[MIGRATIONS.length - 1].version);
    const row = await getReminder(old, 'r1');
    expect(row).toMatchObject({
      title: 'Old',
      kind: 'reminder',
      enabled: true,
      details: {},
      revision: 3,
    });
    expect(await listOutbox(old)).toHaveLength(1);
    await old.run(
      `INSERT INTO adherence (id,medication_id,medication_name,occurrence_id,original_start,scheduled_at,status,occurred_at) VALUES ('a','m','n','o','s','t','taken','t')`,
    );
  });
});

// ------------------------------------------------------------------ links, forms

describe('meeting links are untrusted input', () => {
  test.each([
    'javascript:alert(1)',
    'file:///etc/passwd',
    'data:text/html;base64,AAAA',
    'http://example.com/x',
    'ftp://example.com/x',
    'https://user:pw@example.com/x',
    'https://exa mple.com',
    'https://example.com/\nfoo',
    '//example.com',
    'not a url',
    `https://example.com/${'a'.repeat(2100)}`,
  ])('rejects %s', (raw) => {
    expect(checkMeetingUrl(raw).ok).toBe(false);
  });

  test('accepts and normalises https links', () => {
    expect(checkMeetingUrl(' https://meet.example.com/abc-def?pwd=1 ')).toEqual({
      ok: true,
      url: 'https://meet.example.com/abc-def?pwd=1',
    });
  });
});

describe('birthday forms and leap-day policy', () => {
  const form = {
    name: 'Asha',
    month: 3,
    day: 14,
    year: 2000 as number | null,
    time: '09:00',
    timezone: 'Asia/Kolkata',
    advanceDays: [7, 1],
    enabled: true,
  };

  test('validates impossible dates but allows Feb 29 without a year or in a leap year', () => {
    const schema = birthdayFormSchema(2030);
    expect(schema.safeParse(form).success).toBe(true);
    expect(schema.safeParse({ ...form, month: 2, day: 30 }).success).toBe(false);
    expect(schema.safeParse({ ...form, month: 4, day: 31 }).success).toBe(false);
    expect(schema.safeParse({ ...form, month: 2, day: 29, year: null }).success).toBe(true);
    expect(schema.safeParse({ ...form, month: 2, day: 29, year: 2000 }).success).toBe(true);
    expect(schema.safeParse({ ...form, month: 2, day: 29, year: 2001 }).success).toBe(false);
    expect(schema.safeParse({ ...form, year: 2031 }).success).toBe(false);
    expect(schema.safeParse({ ...form, name: '  ' }).success).toBe(false);
  });

  test('builds a yearly series on the local birthday; the date is never shifted by UTC', () => {
    const b = buildBirthday({ ...form, timezone: 'Pacific/Kiritimati', time: '09:00' }, T0);
    expect(b.recurrence?.rrule).toBe('FREQ=YEARLY');
    expect(b.details).toEqual({
      person_name: 'Asha',
      birth_date: '2000-03-14',
      advance_days: [1, 7],
    });
    // 09:00 at UTC+14 is 19:00 UTC on the PREVIOUS UTC day: the instant moves, the local date does not.
    expect(b.due_at).toBe('2000-03-13T19:00:00Z');
  });

  test('year-less birthday is stored as --MM-DD', () => {
    expect(buildBirthday({ ...form, year: null }, T0).details?.birth_date).toBe('--03-14');
  });

  test('a Feb 29 birthday starts in a real leap year and is observed on Feb 28 in common years', () => {
    const b = buildBirthday({ ...form, month: 2, day: 29, year: null }, T0);
    expect(b.due_at.startsWith('2028-02-29')).toBe(true); // last leap year on/before 2030
    const birth = { year: null, month: 2, day: 29 };
    expect(nextBirthday(birth, '2030-01-20')).toMatchObject({ date: '2030-02-28', daysUntil: 39 });
    expect(nextBirthday(birth, '2031-03-01')).toMatchObject({ date: '2032-02-29' });
    expect(nextBirthday(birth, '2032-02-29')).toMatchObject({ date: '2032-02-29', daysUntil: 0 });
  });

  test('upcoming list: today counts, past dates roll to next year, age is derived from the year', () => {
    expect(nextBirthday({ year: 1990, month: 3, day: 14 }, '2030-03-14')).toEqual({
      date: '2030-03-14',
      daysUntil: 0,
      turns: 40,
    });
    expect(nextBirthday({ year: 1990, month: 3, day: 14 }, '2030-03-15')).toMatchObject({
      date: '2031-03-14',
      turns: 41,
    });
    expect(nextBirthday({ year: null, month: 12, day: 31 }, '2030-12-31').daysUntil).toBe(0);
  });
});

describe('other forms', () => {
  test('meeting: validates URL, end after start, and stores a duration', () => {
    const base = {
      title: 'Design review',
      description: '',
      date: '2030-02-01',
      time: '10:00',
      endDate: '2030-02-01',
      endTime: '10:45',
      timezone: 'Asia/Kolkata',
      location: 'Room 4',
      url: 'https://meet.example.com/x',
      advanceMinutes: [15, 5],
      cancelled: false,
      enabled: true,
    };
    expect(meetingFormSchema.safeParse(base).success).toBe(true);
    expect(meetingFormSchema.safeParse({ ...base, url: 'javascript:alert(1)' }).success).toBe(
      false,
    );
    expect(meetingFormSchema.safeParse({ ...base, endTime: '09:00' }).success).toBe(false);
    expect(meetingFormSchema.safeParse({ ...base, endTime: '' }).success).toBe(false); // both or neither
    const built = buildMeeting(base);
    expect(built.details).toMatchObject({
      duration_minutes: 45,
      advance_minutes: [5, 15],
      meeting_status: 'scheduled',
      url: 'https://meet.example.com/x',
    });
    expect(built.due_at).toBe('2030-02-01T04:30:00Z');
  });

  test('daily alert: weekdays -> WEEKLY rule, start aligned to the first selected weekday', () => {
    expect(weekdayRrule([0, 1, 2, 3, 4])).toBe('FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR');
    expect(weekdayRrule([])).toBe('FREQ=DAILY');
    expect(weekdayRrule([0, 1, 2, 3, 4, 5, 6])).toBe('FREQ=DAILY');
    expect(firstDateOnWeekdays('2030-01-19', [0])).toBe('2030-01-21'); // Saturday -> next Monday
    const a = buildDailyAlert(
      {
        title: 'Review',
        description: '',
        time: '09:30',
        timezone: 'Asia/Kolkata',
        weekdays: [0, 1, 2, 3, 4],
        devices: ['windows'],
        enabled: true,
      },
      T0, // Sunday 2030-01-20 17:30 IST
    );
    expect(a.due_at).toBe('2030-01-21T04:00:00Z'); // Monday 09:30 IST
    expect(a.details).toEqual({ devices: ['windows'] });
    expect(
      dailyAlertSchema.safeParse({
        ...{
          title: 'x',
          description: '',
          time: '25:00',
          timezone: 'UTC',
          weekdays: [],
          devices: ['android'],
          enabled: true,
        },
      }).success,
    ).toBe(false);
    expect(
      dailyAlertSchema.safeParse({
        title: 'x',
        description: '',
        time: '09:00',
        timezone: 'UTC',
        weekdays: [],
        devices: [],
        enabled: true,
      }).success,
    ).toBe(false);
  });

  test('alarm: one-time needs a date, repeating needs weekdays; snooze bounded', () => {
    const f = {
      label: 'Wake',
      time: '06:00',
      timezone: 'UTC',
      repeat: false,
      weekdays: [],
      date: '2030-02-01',
      snoozeMinutes: 10,
      sound: true,
      vibrate: true,
      enabled: true,
    };
    expect(alarmSchema.safeParse(f).success).toBe(true);
    expect(alarmSchema.safeParse({ ...f, date: '' }).success).toBe(false);
    expect(alarmSchema.safeParse({ ...f, repeat: true, weekdays: [] }).success).toBe(false);
    expect(alarmSchema.safeParse({ ...f, snoozeMinutes: 0 }).success).toBe(false);
    expect(buildAlarm(f, T0).recurrence).toBeUndefined();
    expect(buildAlarm({ ...f, repeat: true, weekdays: [0, 2] }, T0).recurrence?.rrule).toBe(
      'FREQ=WEEKLY;BYDAY=MO,WE',
    );
  });

  test('medication: one series per time sharing a group, end date via UNTIL, round-trips to the form', () => {
    const f: MedicationForm = {
      name: 'Vitamin D',
      instructions: 'with food',
      times: ['20:00', '08:00'],
      startDate: '2030-02-01',
      endDate: '2030-02-28',
      weekdays: [],
      timezone: 'Asia/Kolkata',
      hideOnLockScreen: true,
      missedAfterMinutes: 90,
      snoozeMinutes: 10,
      enabled: true,
    };
    expect(medicationSchema.safeParse(f).success).toBe(true);
    expect(medicationSchema.safeParse({ ...f, times: [] }).success).toBe(false);
    expect(medicationSchema.safeParse({ ...f, times: ['08:00', '08:00'] }).success).toBe(false);
    expect(medicationSchema.safeParse({ ...f, endDate: '2030-01-01' }).success).toBe(false);
    const rows = buildMedication(f, 'g1');
    expect(rows).toHaveLength(2);
    expect(rows.map((r) => r.due_at)).toEqual(['2030-02-01T02:30:00Z', '2030-02-01T14:30:00Z']);
    expect(rows[0].recurrence?.rrule).toBe('FREQ=DAILY;UNTIL=20300228');
    expect(rows.every((r) => r.details?.group_id === 'g1' && r.kind === 'medication')).toBe(true);
    const back = medicationFromRows(
      rows.map((r, i) => ({
        id: String(i),
        title: r.title,
        description: r.description ?? '',
        due_at: r.due_at,
        timezone: r.timezone,
        enabled: true,
        recurrence: r.recurrence ?? null,
        details: r.details ?? {},
      })),
    );
    expect(back).toMatchObject({
      times: ['08:00', '20:00'],
      endDate: '2030-02-28',
      hideOnLockScreen: true,
      missedAfterMinutes: 90,
    });
  });
});

// ------------------------------------------------------------------ planner

describe('planner: specialised kinds', () => {
  const base: Omit<PlanInput, 'items'> = {
    nowMs: T0,
    horizonDays: 14,
    maxScheduled: 60,
    privacy: false,
    soundEnabled: true,
  };
  const item = (over: Record<string, unknown> = {}) => ({
    occurrence_id: uid(),
    reminder_id: uid(),
    series_id: null,
    recurring: false,
    original_start: '2030-01-25T09:00:00',
    timezone: 'UTC',
    all_day: false,
    scheduled_at: '2030-01-25T09:00:00Z',
    effective_at: '2030-01-25T09:00:00Z',
    overdue_at: '2030-01-25T09:00:00Z',
    snoozed_until: null,
    status: 'active' as const,
    completed_at: null,
    title: 'T',
    description: '',
    category: '',
    priority: 1,
    kind: 'reminder' as const,
    details: {} as Record<string, unknown>,
    enabled: true,
    base_revision: 1,
    reminder_revision: 1,
    pending: false,
    ...over,
  });

  test("a disabled reminder, a cancelled meeting and another device's alert never notify", () => {
    const items = [
      item({ enabled: false }),
      item({ kind: 'meeting', details: { meeting_status: 'cancelled', advance_minutes: [10] } }),
      item({ kind: 'daily_alert', details: { devices: ['windows'] } }),
      item({ kind: 'daily_alert', details: { devices: ['android', 'windows'] } }),
    ];
    const out = planNotifications({ ...base, items, platform: 'android' });
    expect(out).toHaveLength(1);
    expect(planNotifications({ ...base, items, platform: 'windows' })).toHaveLength(2);
  });

  test('meeting advance warnings: deterministic ids, informational, same cancel path', () => {
    const m = item({
      kind: 'meeting',
      title: 'Review',
      details: { advance_minutes: [15, 5], location: 'Room 4' },
    });
    const out = planNotifications({ ...base, items: [m] });
    expect(out.map((o) => o.identifier)).toEqual([
      `occ:${m.occurrence_id}+m15`,
      `occ:${m.occurrence_id}+m5`,
      `occ:${m.occurrence_id}`,
    ]);
    expect(out.map((o) => o.actions)).toEqual(['info', 'info', 'standard']);
    expect(new Date(out[0].fireAt).toISOString()).toBe('2030-01-25T08:45:00.000Z');
    expect(out[0].body).toContain('Starts in 15 min');
    expect(out[2].body).toContain('Room 4');
    // same input -> identical plan (idempotent)
    expect(planNotifications({ ...base, items: [m] })).toEqual(out);
  });

  test('advance warnings in the past or beyond the horizon are skipped individually', () => {
    const m = item({
      kind: 'meeting',
      effective_at: '2030-01-20T12:10:00Z',
      scheduled_at: '2030-01-20T12:10:00Z',
      details: { advance_minutes: [60, 5] },
    });
    const ids = planNotifications({ ...base, items: [m] }).map(
      (o) => o.identifier.split('+')[1] ?? 'main',
    );
    expect(ids).toEqual(['m5', 'main']); // 11:10 (m60) is already in the past; 12:05 (m5) is still ahead
  });

  test('birthday advance days use local calendar arithmetic (DST-safe) at the reminder time', () => {
    const b = item({
      kind: 'birthday',
      recurring: true,
      series_id: uid(),
      original_start: '2030-03-14T09:00:00',
      timezone: 'America/New_York',
      scheduled_at: '2030-03-14T13:00:00Z', // EDT (UTC-4) after the 10 Mar change
      effective_at: '2030-03-14T13:00:00Z',
      title: "Asha's birthday",
      details: { person_name: 'Asha', birth_date: '1990-03-14', advance_days: [7, 1] },
    });
    const out = planNotifications({
      ...base,
      nowMs: Date.parse('2030-03-01T00:00:00Z'),
      items: [b],
    });
    const iso = out.map((o) => new Date(o.fireAt).toISOString());
    // 7 days before = Mar 7, still EST (UTC-5) -> 14:00Z, not 13:00Z (a fixed 7*24h subtraction would be 1 h off)
    expect(iso).toEqual([
      '2030-03-07T14:00:00.000Z',
      '2030-03-13T13:00:00.000Z',
      '2030-03-14T13:00:00.000Z',
    ]);
    expect(out[0].body).toBe('In 7 days (turns 40)');
    expect(out[1].body).toBe('Tomorrow (turns 40)');
  });

  test('medication: Taken/Skip/Snooze buttons, generic text when hidden, never in the plan after an action', () => {
    const med = item({
      kind: 'medication',
      title: 'Metformin',
      description: 'after lunch',
      recurring: true,
      series_id: uid(),
      details: { hide_on_lock_screen: true },
    });
    const [hidden] = planNotifications({ ...base, items: [med] });
    expect(hidden.actions).toBe('medication');
    expect(JSON.stringify(hidden)).not.toMatch(/Metformin|after lunch/);
    const shown = planNotifications({ ...base, items: [{ ...med, details: {} }] })[0];
    expect(shown.title).toBe('Metformin');
    expect(
      planNotifications({ ...base, items: [{ ...med, status: 'completed' as const }] }),
    ).toHaveLength(0);
    expect(
      planNotifications({ ...base, items: [{ ...med, status: 'skipped' as const }] }),
    ).toHaveLength(0);
    // global privacy also hides it
    expect(
      JSON.stringify(
        planNotifications({ ...base, items: [{ ...med, details: {} }], privacy: true }),
      ),
    ).not.toMatch(/Metformin/);
  });

  test('alarm sound/vibrate select the channel', () => {
    const chan = (d: Record<string, unknown>) =>
      planNotifications({ ...base, items: [item({ kind: 'alarm', details: d })] })[0].channelId;
    expect(chan({ sound: true, vibrate: true })).toBe('reminders-sound');
    expect(chan({ sound: true, vibrate: false })).toBe('reminders-sound-only');
    expect(chan({ sound: false, vibrate: true })).toBe('reminders-vibrate-only');
    expect(chan({ sound: false, vibrate: false })).toBe('reminders-silent');
  });

  test('the fingerprint changes with text, time and actions so edits are re-scheduled', () => {
    const a = planNotifications({ ...base, items: [item({ title: 'A' })] })[0];
    const b = planNotifications({
      ...base,
      items: [item({ occurrence_id: a.occurrenceId, title: 'B' })],
    })[0];
    expect(a.identifier).toBe(b.identifier);
    expect(a.fingerprint).not.toBe(b.fingerprint);
  });
});

// ------------------------------------------------------------------ reconciliation

describe('reconciler: specialised reminders', () => {
  test('edit, cancel, disable and delete of a meeting reconcile its notifications (incl. advance ones)', async () => {
    const m = reminderSnap({
      title: 'Review',
      kind: 'meeting',
      due_at: '2030-01-25T09:00:00Z',
      details: { advance_minutes: [15, 5], meeting_status: 'scheduled' },
    });
    await server(m);
    await reconciler.request('t');
    expect(port.ids()).toEqual([`occ:${m.id}`, `occ:${m.id}+m15`, `occ:${m.id}+m5`].sort());

    // idempotent: nothing is re-scheduled
    port.scheduleCalls = 0;
    await reconciler.request('again');
    expect(port.scheduleCalls).toBe(0);

    // edit: fewer advance warnings -> exactly the obsolete one is cancelled
    await server({
      ...m,
      revision: 2,
      details: { advance_minutes: [15], meeting_status: 'scheduled' },
    });
    await reconciler.request('edit');
    expect(port.ids()).toEqual([`occ:${m.id}`, `occ:${m.id}+m15`].sort());

    // reschedule: every fire time moves, nothing duplicated
    await server({
      ...m,
      revision: 3,
      due_at: '2030-01-26T09:00:00Z',
      details: { advance_minutes: [15], meeting_status: 'scheduled' },
    });
    await reconciler.request('move');
    expect(port.ids()).toHaveLength(2);
    expect(new Date(port.scheduled.get(`occ:${m.id}+m15`)!.fireAt).toISOString()).toBe(
      '2030-01-26T08:45:00.000Z',
    );

    // cancel -> all notifications removed, the meeting stays in the list
    await server({
      ...m,
      revision: 4,
      details: { advance_minutes: [15], meeting_status: 'cancelled' },
    });
    await reconciler.request('cancel');
    expect(port.ids()).toEqual([]);
    expect(await getReminder(db, m.id)).toBeDefined();

    // un-cancel then disable
    await server({
      ...m,
      revision: 5,
      details: { advance_minutes: [15], meeting_status: 'scheduled' },
    });
    await reconciler.request('restore');
    expect(port.ids()).toHaveLength(2);
    await server({
      ...m,
      revision: 6,
      enabled: false,
      details: { advance_minutes: [15], meeting_status: 'scheduled' },
    });
    await reconciler.request('disable');
    expect(port.ids()).toEqual([]);

    // re-enable then delete (tombstone)
    await server({
      ...m,
      revision: 7,
      details: { advance_minutes: [15], meeting_status: 'scheduled' },
    });
    await reconciler.request('enable');
    expect(port.ids()).toHaveLength(2);
    await server({ ...m, revision: 8, deleted_at: '2030-01-20T12:30:00Z' });
    await reconciler.request('delete');
    expect(port.ids()).toEqual([]);
  });

  test('a repeating alarm: snoozing one occurrence moves only that notification', async () => {
    const series = reminderSnap({
      title: 'Gym',
      kind: 'alarm',
      details: { snooze_minutes: 10, sound: true, vibrate: true },
      due_at: '2030-01-18T03:30:00Z',
      recurrence: { rrule: 'FREQ=DAILY', exdates: [] },
    });
    series.series_id = series.id;
    await server(series);
    const occs = [21, 22, 23].map((d) => occSnap(series.id, d, { title: 'Gym' }));
    await db.transaction((tx) =>
      replaceOccurrenceWindow(tx, occs, '2030-01-10T00:00:00Z', '2030-02-20T00:00:00Z'),
    );
    await reconciler.request('t');
    const before = new Map([...port.scheduled].map(([k, v]) => [k, v.fireAt]));
    expect(before.size).toBe(3);

    const item = (await getItem(db, occs[0].occurrence_id))!;
    await service.snooze(item, '2030-01-21T04:00:00Z');
    await reconciler.request('snooze');
    expect(port.scheduled.get(`occ:${occs[0].occurrence_id}`)!.fireAt).toBe(
      Date.parse('2030-01-21T04:00:00Z'),
    );
    expect(port.scheduled.get(`occ:${occs[1].occurrence_id}`)!.fireAt).toBe(
      before.get(`occ:${occs[1].occurrence_id}`),
    );
    expect(port.scheduled.get(`occ:${occs[2].occurrence_id}`)!.fireAt).toBe(
      before.get(`occ:${occs[2].occurrence_id}`),
    );
    // the series row itself is untouched (still revision 1, same due_at)
    expect((await getReminder(db, series.id))?.due_at).toBe(series.due_at);
  });

  test('missed alarms never create an unbounded backlog: only future occurrences are scheduled', async () => {
    const series = reminderSnap({
      kind: 'alarm',
      details: {},
      due_at: '2030-01-01T03:30:00Z',
      recurrence: { rrule: 'FREQ=DAILY', exdates: [] },
    });
    series.series_id = series.id;
    await server(series);
    const occs = [2, 5, 10, 15, 19, 21].map((d) => occSnap(series.id, d));
    await db.transaction((tx) =>
      replaceOccurrenceWindow(tx, occs, '2030-01-01T00:00:00Z', '2030-02-20T00:00:00Z'),
    );
    await reconciler.request('t');
    expect(port.ids()).toEqual([`occ:${occs[5].occurrence_id}`]);
    const overdue = await listItems(db, {
      status: 'active',
      overdueBefore: new Date(T0).toISOString(),
    });
    expect(overdue.filter((i) => i.kind === 'alarm')).toHaveLength(5); // visible to the user as missed
  });

  test('device-specific daily alert is scheduled only on the selected platform', async () => {
    const a = reminderSnap({
      title: 'Break',
      kind: 'daily_alert',
      details: { devices: ['windows'] },
      due_at: '2030-01-25T09:00:00Z',
    });
    await server(a);
    await reconciler.request('android');
    expect(port.ids()).toEqual([]);
    const win = new Reconciler(db, port, clock, () => undefined, { platform: 'windows' });
    await win.request('windows');
    expect(port.ids()).toEqual([`occ:${a.id}`]);
  });

  test('permission revoked: nothing scheduled, error reported, data intact', async () => {
    const m = reminderSnap({
      title: 'x',
      kind: 'meeting',
      due_at: '2030-01-25T09:00:00Z',
      details: { advance_minutes: [10] },
    });
    await server(m);
    port.permission = { status: 'denied', canAskAgain: false };
    const r = await reconciler.request('denied');
    expect(r.permission).toBe('denied');
    expect(r.errors.join()).toMatch(/permission/i);
    expect(port.ids()).toEqual([]);
    port.permission = { status: 'granted', canAskAgain: true };
    await reconciler.request('granted');
    expect(port.ids()).toHaveLength(2);
  });

  test('timezone: the same wall-clock alert keeps its zone when the device zone differs', async () => {
    const a = reminderSnap({
      title: 'Standup',
      kind: 'daily_alert',
      timezone: 'Asia/Tokyo',
      due_at: '2030-01-25T00:30:00Z',
      details: { devices: ['android', 'windows'] },
    });
    await server(a);
    await reconciler.request('t');
    expect(new Date(port.scheduled.get(`occ:${a.id}`)!.fireAt).toISOString()).toBe(
      '2030-01-25T00:30:00.000Z',
    );
  });
});

// ------------------------------------------------------------------ adherence

describe('medication adherence', () => {
  test('Taken completes the dose and records ONE immutable event, atomically with its outbox ops', async () => {
    const { occs } = await seedMedication();
    const item = (await getItem(db, occs[0].occurrence_id))!;
    expect(item.kind).toBe('medication');
    await adherence.record(item, 'taken');
    const ops = await listOutbox(db);
    expect(ops.map((o) => o.entity_type).sort()).toEqual(['adherence', 'occurrence']);
    const adh = ops.find((o) => o.entity_type === 'adherence')!;
    expect(adh.data).toMatchObject({
      status: 'taken',
      medication_name: 'Vitamin D',
      occurrence_id: item.occurrence_id,
    });
    expect((await getItem(db, item.occurrence_id))?.status).toBe('completed');
    const rows = await adherenceForOccurrence(db, item.occurrence_id);
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({
      status: 'taken',
      local_only: true,
      medication_name: 'Vitamin D',
    });
    expect(effectiveDoseStatus(rows)).toBe('taken');
  });

  test('Skipped and Snoozed are recorded; snoozing keeps the dose pending', async () => {
    const { occs } = await seedMedication();
    const a = (await getItem(db, occs[0].occurrence_id))!;
    await adherence.record(a, 'snoozed', { snoozeUntilIso: '2030-01-21T04:00:00Z' });
    let rows = await adherenceForOccurrence(db, a.occurrence_id);
    expect(effectiveDoseStatus(rows)).toBe('snoozed');
    expect((await getItem(db, a.occurrence_id))?.status).toBe('active');
    const b = (await getItem(db, occs[1].occurrence_id))!;
    await adherence.record(b, 'skipped');
    rows = await adherenceForOccurrence(db, b.occurrence_id);
    expect(effectiveDoseStatus(rows)).toBe('skipped');
    expect((await getItem(db, b.occurrence_id))?.status).toBe('skipped');
  });

  test('repeating the same action (double tap / retry / replay) never duplicates the event', async () => {
    const { occs } = await seedMedication();
    const item = (await getItem(db, occs[0].occurrence_id))!;
    await adherence.record(item, 'taken', { opId: 'n1' });
    await adherence.record(item, 'taken', { opId: 'n1' });
    expect((await listOutbox(db)).filter((o) => o.entity_type === 'adherence')).toHaveLength(1);
    expect(await adherenceForOccurrence(db, item.occurrence_id)).toHaveLength(1);
    // two devices computing the id independently agree on it
    expect(adherenceEventId(item.occurrence_id, 'taken')).toBe(
      adherenceEventId(item.occurrence_id, 'taken'),
    );
    expect(adherenceEventId(item.occurrence_id, 'taken')).not.toBe(
      adherenceEventId(item.occurrence_id, 'skipped'),
    );
  });

  test('only medication occurrences can be recorded', async () => {
    const plain = reminderSnap({ due_at: '2030-01-25T09:00:00Z' });
    await server(plain);
    const item = (await getItem(db, plain.id))!;
    await expect(adherence.record(item, 'taken')).rejects.toThrow(/not a medication dose/);
  });

  test('missed sweep: records Missed once, never completes the dose, late Taken keeps both facts', async () => {
    const { occs } = await seedMedication({}, [19]);
    // dose 2030-01-19 03:30Z, missed_after 60 min, now = 2030-01-20 12:00Z -> overdue
    expect(await adherence.sweepMissed()).toBe(1);
    expect(await adherence.sweepMissed()).toBe(0); // idempotent
    const item = (await getItem(db, occs[0].occurrence_id))!;
    expect(item.status).toBe('active'); // still actionable
    let rows = await adherenceForOccurrence(db, item.occurrence_id);
    expect(effectiveDoseStatus(rows)).toBe('missed');
    expect(rows[0].occurred_at).toBe('2030-01-19T04:30:00Z'); // when it BECAME missed, not "now"
    clock.advance(60_000);
    await adherence.record(item, 'taken');
    rows = await adherenceForOccurrence(db, item.occurrence_id);
    expect(rows.map((r) => r.status).sort()).toEqual(['missed', 'taken']);
    expect(effectiveDoseStatus(rows)).toBe('taken');
    expect(await adherence.sweepMissed()).toBe(0);
  });

  test('missed sweep ignores future doses, disabled schedules and already-final doses', async () => {
    const future = await seedMedication({}, [22]);
    expect(await adherence.sweepMissed()).toBe(0);
    const off = await seedMedication({ enabled: false }, [19]);
    void off;
    expect(await adherence.sweepMissed()).toBe(0);
    const done = await seedMedication({}, [18]);
    const it = (await getItem(db, done.occs[0].occurrence_id))!;
    await adherence.record(it, 'skipped');
    expect(await adherence.sweepMissed()).toBe(0);
    void future;
  });

  test('the reconciler sweeps missed doses before planning', async () => {
    await seedMedication({}, [19]);
    await reconciler.request('t');
    expect((await listAdherence(db)).map((a) => a.status)).toEqual(['missed']);
  });

  test('history survives schedule edits, deletion and sign-out wipes only on explicit wipe', async () => {
    const { series, occs } = await seedMedication();
    const item = (await getItem(db, occs[0].occurrence_id))!;
    await adherence.record(item, 'taken');
    await server({ ...series, revision: 2, title: 'Vitamin D3' });
    await server({ ...series, revision: 3, deleted_at: '2030-01-20T13:00:00Z' });
    expect(await getReminder(db, series.id)).toBeUndefined();
    const rows = await listAdherence(db);
    expect(rows).toHaveLength(1);
    expect(rows[0].medication_name).toBe('Vitamin D'); // snapshot, not the later title
    await wipeAll(db);
    expect(await listAdherence(db)).toHaveLength(0);
  });

  test('effective status precedence', () => {
    const e = (status: any, at: string) => ({ status, occurred_at: at });
    expect(effectiveDoseStatus([])).toBe('pending');
    expect(effectiveDoseStatus([e('snoozed', '2030-01-01T00:00:00Z')])).toBe('snoozed');
    expect(
      effectiveDoseStatus([
        e('snoozed', '2030-01-01T00:00:00Z'),
        e('missed', '2030-01-01T01:00:00Z'),
      ]),
    ).toBe('missed');
    expect(
      effectiveDoseStatus([
        e('missed', '2030-01-01T01:00:00Z'),
        e('taken', '2030-01-01T02:00:00Z'),
      ]),
    ).toBe('taken');
    expect(
      effectiveDoseStatus([
        e('taken', '2030-01-01T02:00:00Z'),
        e('skipped', '2030-01-01T03:00:00Z'),
      ]),
    ).toBe('skipped');
  });
});

// ------------------------------------------------------------------ notification responses

describe('notification actions for medication', () => {
  const respond = (
    item: { occurrence_id: string; reminder_id: string },
    action: string,
    at = T0,
  ): ResponseLike => ({
    actionIdentifier: action,
    notification: {
      date: at,
      request: {
        identifier: `occ:${item.occurrence_id}`,
        content: {
          data: {
            v: 1,
            occurrenceId: item.occurrence_id,
            reminderId: item.reminder_id,
            seriesId: item.reminder_id,
            recurring: true,
            fireAt: at,
            fp: 'x',
            k: 'medication',
            as: 'medication',
          },
        },
      },
    },
  });
  const deps = () => ({
    db,
    service,
    adherence,
    now: () => clock.now(),
    snoozeMinutes: async () => 10,
  });

  test('Taken / Skip / Snooze create the matching events; Complete is refused for medication', async () => {
    const { occs } = await seedMedication({}, [21, 22, 23]);
    const [a, b, c] = occs;
    expect(await handleNotificationResponse(respond(a, ACTION_TAKEN), deps())).toEqual({
      kind: 'taken',
    });
    expect(await handleNotificationResponse(respond(b, ACTION_SKIP), deps())).toEqual({
      kind: 'skipped',
    });
    const snoozed = await handleNotificationResponse(respond(c, ACTION_SNOOZE), deps());
    expect(snoozed).toMatchObject({ kind: 'snoozed' });
    expect((await adherenceForOccurrence(db, c.occurrence_id))[0].snoozed_until).toBe(
      '2030-01-20T12:15:00Z',
    ); // 15 = the medication's own snooze
    expect(await handleNotificationResponse(respond(c, ACTION_COMPLETE), deps())).toMatchObject({
      kind: 'ignored',
      reason: 'medication_needs_taken_or_skip',
    });
    expect((await listAdherence(db)).map((r) => r.status).sort()).toEqual([
      'skipped',
      'snoozed',
      'taken',
    ]);
  });

  test('dismissing (or any unknown action) records nothing and changes nothing', async () => {
    const { occs } = await seedMedication();
    for (const action of [
      'expo.modules.notifications.actions.DISMISS',
      'dismiss',
      'com.apple.UNNotificationDismissActionIdentifier',
    ]) {
      const r = await handleNotificationResponse(respond(occs[0], action), deps());
      expect(r).toMatchObject({ kind: 'ignored' });
    }
    expect(await listAdherence(db)).toHaveLength(0);
    expect(await listOutbox(db)).toHaveLength(0);
    expect((await getItem(db, occs[0].occurrence_id))?.status).toBe('active');
    expect(
      await handleNotificationResponse(respond(occs[0], DEFAULT_ACTION), deps()),
    ).toMatchObject({ kind: 'open' });
    expect(await listOutbox(db)).toHaveLength(0); // opening is not an action either
  });

  test('a duplicate delivery of the same button press is one event', async () => {
    const { occs } = await seedMedication();
    const r = respond(occs[0], ACTION_TAKEN);
    await handleNotificationResponse(r, deps());
    expect(await handleNotificationResponse(r, deps())).toMatchObject({
      kind: 'ignored',
      reason: 'duplicate_event',
    });
    expect(await listAdherence(db)).toHaveLength(1);
    expect(await listOutbox(db)).toHaveLength(2);
  });

  test('advance warnings carry no actions: pressing anything on one is ignored', async () => {
    const { occs } = await seedMedication();
    const r = respond(occs[0], ACTION_TAKEN);
    (r.notification.request.content.data as any).adv = 'm15';
    expect(await handleNotificationResponse(r, deps())).toMatchObject({
      kind: 'ignored',
      reason: 'advance_warning_has_no_actions',
    });
    expect(await listAdherence(db)).toHaveLength(0);
  });

  test('a stale notification for a deleted schedule is ignored safely', async () => {
    const r = respond({ occurrence_id: uid(), reminder_id: uid() }, ACTION_TAKEN);
    expect(await handleNotificationResponse(r, deps())).toMatchObject({
      kind: 'ignored',
      reason: 'stale_notification',
    });
  });
});

// ------------------------------------------------------------------ sync

describe('sync of specialised data', () => {
  type Handler = (url: URL, body: any) => { status?: number; body?: unknown } | 'offline';
  function engineWith(handler: Handler) {
    const requests: { path: string; body: any }[] = [];
    const fetchImpl = (async (input: string, init: RequestInit) => {
      const url = new URL(input);
      const body = init.body ? JSON.parse(String(init.body)) : undefined;
      requests.push({ path: url.pathname, body });
      const out = handler(url, body);
      if (out === 'offline') throw new TypeError('Network request failed');
      return new Response(JSON.stringify(out.body ?? {}), {
        status: out.status ?? 200,
        headers: { 'Content-Type': 'application/json' },
      });
    }) as unknown as typeof fetch;
    const http = createHttp({
      baseUrl: 'http://x',
      fetchImpl,
      getAccessToken: async () => 't',
      refreshAccessToken: async () => 't',
    });
    const engine = new SyncEngine({
      db,
      http,
      getDeviceId: async () => 'dev',
      clock,
      onDataChanged: () => undefined,
      reconcile: async () => undefined,
    });
    return { engine, requests };
  }
  const emptyPull = (c = 0): PullResponse => ({
    changes: [],
    next_cursor: c,
    has_more: false,
    server_cursor: c,
  });
  const snapOf = (data: any, id: string, over: Partial<ApiAdherence> = {}): ApiAdherence => ({
    id,
    medication_id: data.medication_id,
    medication_name: data.medication_name,
    occurrence_id: data.occurrence_id,
    original_start: data.original_start,
    scheduled_at: data.scheduled_at,
    status: data.status,
    occurred_at: data.occurred_at,
    snoozed_until: data.snoozed_until ?? null,
    origin_device_id: 'dev',
    created_at: '2030-01-20T12:00:00Z',
    revision: 1,
    ...over,
  });

  test('an offline Taken survives, is pushed on reconnect, and is confirmed exactly once', async () => {
    const { occs } = await seedMedication();
    const item = (await getItem(db, occs[0].occurrence_id))!;
    await adherence.record(item, 'taken');
    let online = false;
    const h = engineWith((url, body) => {
      if (!online) return 'offline';
      if (url.pathname.endsWith('/sync/push/')) {
        const results: PushResult[] = body.operations.map((op: any, index: number) => ({
          index,
          op_id: op.op_id,
          entity_id: op.entity_id,
          status: 'applied',
          revision: 1,
          change_seq: index + 1,
          entity:
            op.entity_type === 'adherence'
              ? snapOf(op.data, op.entity_id)
              : occs.length
                ? { ...occs[0], status: 'completed', revision: 1, override_revision: 1 }
                : null,
          auto_merged: false,
          error: null,
          conflict: null,
        }));
        return { body: { results, server_cursor: 2 } as PushResponse };
      }
      if (url.pathname.endsWith('/sync/pull/')) return { body: emptyPull(2) };
      return { body: { count: 0, next: null, previous: null, results: [] } };
    });
    expect((await h.engine.syncNow('offline')).ok).toBe(false);
    expect(await listOutbox(db)).toHaveLength(2); // nothing lost
    expect((await listAdherence(db))[0].local_only).toBe(true);

    online = true;
    await retryNow(db);
    expect((await h.engine.syncNow('online')).ok).toBe(true);
    expect(await listOutbox(db)).toHaveLength(0);
    const rows = await listAdherence(db);
    expect(rows).toHaveLength(1);
    expect(rows[0].local_only).toBe(false);
    const pushes = h.requests.filter((r) => r.path.endsWith('/sync/push/') && r.body);
    const sentAdh = pushes
      .flatMap((p) => p.body.operations)
      .filter((o: any) => o.entity_type === 'adherence');
    // the failed offline attempt and the retry carry the SAME op id + idempotency key (one logical event)
    expect(new Set(sentAdh.map((o: any) => o.op_id)).size).toBe(1);
    expect(new Set(sentAdh.map((o: any) => o.idempotency_key)).size).toBe(1);
    expect(sentAdh[0]).toMatchObject({
      type: 'create',
      data: { status: 'taken', occurrence_id: item.occurrence_id },
    });
    expect(sentAdh[0].base_revision).toBeUndefined();
  });

  test('server-side dedupe: a canonical event under another id replaces the local copy', async () => {
    const { occs } = await seedMedication();
    const item = (await getItem(db, occs[0].occurrence_id))!;
    await adherence.record(item, 'taken');
    const canonical = uid();
    const h = engineWith((url, body) => {
      if (url.pathname.endsWith('/sync/push/')) {
        return {
          body: {
            results: body.operations.map((op: any, index: number) => ({
              index,
              op_id: op.op_id,
              entity_id: op.entity_id,
              status: 'applied',
              revision: 1,
              change_seq: null,
              entity:
                op.entity_type === 'adherence'
                  ? snapOf(op.data, canonical, { origin_device_id: 'other' })
                  : null,
              auto_merged: false,
              error: null,
              conflict: null,
            })),
            server_cursor: 1,
          },
        };
      }
      if (url.pathname.endsWith('/sync/pull/')) return { body: emptyPull(1) };
      return { body: { count: 0, next: null, previous: null, results: [] } };
    });
    await h.engine.syncNow('x');
    const rows = await listAdherence(db);
    expect(rows.map((r) => r.id)).toEqual([canonical]); // one event, not two
  });

  test('events recorded on another device arrive through pull and survive a full resync', async () => {
    const { occs } = await seedMedication();
    const data = {
      medication_id: occs[0].series_id,
      medication_name: 'Vitamin D',
      occurrence_id: occs[0].occurrence_id,
      original_start: occs[0].original_start,
      scheduled_at: occs[0].scheduled_at,
      status: 'taken',
      occurred_at: '2030-01-21T04:00:00Z',
    };
    const ev = snapOf(data, uid(), { origin_device_id: 'windows-pc' });
    const h = engineWith((url) => {
      if (url.pathname.endsWith('/sync/pull/')) {
        return {
          body: {
            changes: [
              {
                seq: 1,
                entity_type: 'adherence',
                entity_id: ev.id,
                operation: 'create',
                revision: 1,
                changed_at: '2030-01-21T04:00:01Z',
                origin_device_id: 'windows-pc',
                entity: ev,
              },
            ],
            next_cursor: 1,
            has_more: false,
            server_cursor: 1,
          },
        };
      }
      return { body: { count: 0, next: null, previous: null, results: [] } };
    });
    await h.engine.syncNow('pull');
    expect((await listAdherence(db)).map((r) => [r.id, r.status])).toEqual([[ev.id, 'taken']]);
    await h.engine.resetMirror();
    expect(await listAdherence(db)).toHaveLength(0);
    await h.engine.syncNow('resync');
    expect((await listAdherence(db)).map((r) => r.id)).toEqual([ev.id]);
  });
});
