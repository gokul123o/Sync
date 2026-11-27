import { z } from 'zod';
import type { ReminderKind } from '@/api/types';
import type { ReminderRow } from './model';
import type { ReminderPatch } from './ops';
import { WEEKDAY_CODES } from './reminderForm';
import type { NewReminderInput } from './reminderService';
import { isValidTimeZone, isoToLocalFields, localToIso, pad } from './time';

/**
 * Phase 5 form <-> API conversion for birthdays, meetings, daily alerts, alarms and medication.
 * Like reminderForm.ts this only BUILDS rule strings and details objects; recurrence is expanded by the
 * backend (notifications are planned from its occurrences). The one exception is `nextBirthday`, a
 * display-only helper for the "upcoming birthdays" list that mirrors the documented Feb 29 policy.
 */

export type FieldErrors = Record<string, string>;

export function collectErrors(err: z.ZodError): FieldErrors {
  const out: FieldErrors = {};
  for (const issue of err.issues) {
    const key = issue.path.join('.') || 'form';
    if (!(key in out)) out[key] = issue.message;
  }
  return out;
}

const timeRe = /^([01]\d|2[0-3]):[0-5]\d$/;
const dateRe = /^\d{4}-\d{2}-\d{2}$/;
const tzSchema = z.string().refine(isValidTimeZone, 'Unknown time zone (e.g. Asia/Kolkata)');

function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

function weekdayOf(date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7; // Monday = 0
}

/** First date on/after `from` whose weekday (Mon=0) is selected; an empty selection means every day. */
export function firstDateOnWeekdays(from: string, weekdays: number[]): string {
  if (weekdays.length === 0) return from;
  for (let i = 0; i < 7; i++) {
    const d = addDays(from, i);
    if (weekdays.includes(weekdayOf(d))) return d;
  }
  return from;
}

export function todayIn(nowMs: number, tz: string): string {
  return isoToLocalFields(new Date(nowMs).toISOString(), tz).date;
}

/** DAILY when no/all weekdays are selected, otherwise WEEKLY;BYDAY=... */
export function weekdayRrule(weekdays: number[], until: string | null = null): string {
  const days = [...new Set(weekdays)].sort();
  const parts =
    days.length === 0 || days.length === 7
      ? ['FREQ=DAILY']
      : ['FREQ=WEEKLY', `BYDAY=${days.map((d) => WEEKDAY_CODES[d]).join(',')}`];
  if (until) parts.push(`UNTIL=${until.replace(/-/g, '')}`);
  return parts.join(';');
}

/** Inverse of weekdayRrule for editing (null = every day). Anything else falls back to "every day". */
export function rruleWeekdays(rrule: string | undefined): number[] {
  const by = /BYDAY=([A-Z,]+)/.exec(rrule ?? '')?.[1];
  if (!by) return [];
  return by
    .split(',')
    .map((c) => WEEKDAY_CODES.indexOf(c as (typeof WEEKDAY_CODES)[number]))
    .filter((i) => i >= 0);
}

export function rruleUntil(rrule: string | undefined): string | null {
  const u = /UNTIL=(\d{4})(\d{2})(\d{2})/.exec(rrule ?? '');
  return u ? `${u[1]}-${u[2]}-${u[3]}` : null;
}

// ------------------------------------------------------------------ meeting links (untrusted input)

export const MAX_URL_LENGTH = 2000;
/** Extend only deliberately: every added scheme is something the OS may open outside LifeSync. */
export const APPROVED_URL_SCHEMES = ['https:'] as const;

export type UrlCheck = { ok: true; url: string } | { ok: false; reason: string };

/**
 * Meeting links come from other people. Allow only https with a host and no embedded credentials,
 * no whitespace/control characters, bounded length. The result is the normalised URL to open/copy;
 * it is never evaluated inside the app's WebView.
 */
export function checkMeetingUrl(raw: string): UrlCheck {
  const text = raw.trim();
  if (!text) return { ok: false, reason: 'Enter a link.' };
  if (text.length > MAX_URL_LENGTH) return { ok: false, reason: 'The link is too long.' };
  if (/[\u0000- \u007f]/.test(text))
    return { ok: false, reason: 'The link contains invalid characters.' };
  let u: URL;
  try {
    u = new URL(text);
  } catch {
    return { ok: false, reason: 'Not a valid link.' };
  }
  if (!(APPROVED_URL_SCHEMES as readonly string[]).includes(u.protocol)) {
    return { ok: false, reason: 'Only https:// links are allowed.' };
  }
  if (!u.hostname) return { ok: false, reason: 'The link needs a host name.' };
  if (u.username || u.password)
    return { ok: false, reason: 'Links with a user name or password are not allowed.' };
  return { ok: true, url: u.toString() };
}

// ------------------------------------------------------------------ birthdays

export const BIRTHDAY_ADVANCE_CHOICES = [1, 2, 3, 7, 14] as const;

export interface BirthdayForm {
  name: string;
  month: number;
  day: number;
  /** null = year unknown. */
  year: number | null;
  time: string; // HH:mm reminder time
  timezone: string;
  advanceDays: number[];
  enabled: boolean;
}

export function isLeapYear(y: number): boolean {
  return (y % 4 === 0 && y % 100 !== 0) || y % 400 === 0;
}

function daysInMonth(y: number, m: number): number {
  return new Date(Date.UTC(y, m, 0)).getUTCDate();
}

export function birthdayFormSchema(nowYear: number) {
  return z
    .object({
      name: z.string().trim().min(1, 'Enter a name').max(100, 'Name is too long (100 max)'),
      month: z.number().int().min(1, 'Pick a month').max(12, 'Pick a month'),
      day: z.number().int().min(1, 'Pick a day').max(31, 'Pick a day'),
      year: z
        .number()
        .int()
        .min(1900, 'Birth year must be 1900 or later')
        .max(nowYear, 'Birth year cannot be in the future')
        .nullable(),
      time: z.string().regex(timeRe, 'Pick a time'),
      timezone: tzSchema,
      advanceDays: z.array(z.number().int().min(1).max(60)).max(5, 'At most 5 advance reminders'),
      enabled: z.boolean(),
    })
    .superRefine((v, ctx) => {
      // Feb 29 is a valid birthday without a year or in a leap year; Feb 30, Apr 31 ... never are.
      const probeYear = v.year ?? 2000;
      if (v.day > daysInMonth(probeYear, v.month)) {
        ctx.addIssue({ code: 'custom', path: ['day'], message: 'That date does not exist' });
      }
    });
}

/** "YYYY-MM-DD", or "--MM-DD" when the year is unknown (the form the server stores). */
export function birthDateString(f: Pick<BirthdayForm, 'month' | 'day' | 'year'>): string {
  return `${f.year === null ? '-' : String(f.year).padStart(4, '0')}-${pad(f.month)}-${pad(f.day)}`;
}

export function parseBirthDate(
  s: string,
): { year: number | null; month: number; day: number } | null {
  const m = /^(?:(\d{4})-|--)(\d{2})-(\d{2})$/.exec(s);
  return m ? { year: m[1] ? Number(m[1]) : null, month: Number(m[2]), day: Number(m[3]) } : null;
}

/** Last leap year on/before `year`, used as the series start of a Feb 29 birthday with unknown year. */
function leapYearAtOrBefore(year: number): number {
  let y = year;
  while (!isLeapYear(y)) y--;
  return y;
}

/**
 * Policy (docs/phase-5-features.md): a Feb 29 birthday is observed on Feb 28 in common years - the same
 * month-end clamp the backend applies. The series starts in a real calendar year (a leap year for Feb 29).
 */
export function buildBirthday(f: BirthdayForm, nowMs: number): NewReminderInput {
  const nowYear = Number(todayIn(nowMs, f.timezone).slice(0, 4));
  const feb29 = f.month === 2 && f.day === 29;
  const startYear = f.year !== null ? f.year : feb29 ? leapYearAtOrBefore(nowYear) : nowYear;
  const date = `${String(startYear).padStart(4, '0')}-${pad(f.month)}-${pad(f.day)}`;
  return {
    title: `${f.name.trim()}'s birthday`,
    due_at: localToIso(date, f.time, f.timezone),
    timezone: f.timezone,
    all_day: false,
    recurrence: { rrule: 'FREQ=YEARLY', exdates: [] },
    kind: 'birthday',
    enabled: f.enabled,
    details: {
      person_name: f.name.trim(),
      birth_date: birthDateString(f),
      advance_days: [...new Set(f.advanceDays)].sort((a, b) => a - b),
    },
  };
}

export function birthdayFromDetails(
  details: Record<string, unknown>,
  dueAt: string,
  timezone: string,
  enabled: boolean,
): BirthdayForm {
  const b = parseBirthDate(String(details.birth_date ?? '')) ?? { year: null, month: 1, day: 1 };
  return {
    name: String(details.person_name ?? ''),
    month: b.month,
    day: b.day,
    year: b.year,
    time: isoToLocalFields(dueAt, timezone).time,
    timezone,
    advanceDays: Array.isArray(details.advance_days) ? (details.advance_days as number[]) : [],
    enabled,
  };
}

export interface UpcomingBirthday {
  date: string; // YYYY-MM-DD local date of the next observance
  daysUntil: number;
  turns: number | null;
}

/** Next observance on/after `today` (YYYY-MM-DD). Date-only: no instants, so no UTC shifting. */
export function nextBirthday(
  birth: { year: number | null; month: number; day: number },
  today: string,
): UpcomingBirthday {
  const [ty] = today.split('-').map(Number);
  const observed = (y: number) =>
    `${String(y).padStart(4, '0')}-${pad(birth.month)}-${pad(Math.min(birth.day, daysInMonth(y, birth.month)))}`;
  let year = ty;
  let date = observed(year);
  if (date < today) date = observed(++year);
  const [a, b, c] = today.split('-').map(Number);
  const [x, y2, z] = date.split('-').map(Number);
  const daysUntil = Math.round((Date.UTC(x, y2 - 1, z) - Date.UTC(a, b - 1, c)) / 86_400_000);
  return { date, daysUntil, turns: birth.year === null ? null : year - birth.year };
}

// ------------------------------------------------------------------ meetings

export const MEETING_ADVANCE_CHOICES = [5, 10, 15, 30, 60, 1440] as const;

export interface MeetingForm {
  title: string;
  description: string;
  date: string;
  time: string;
  /** Optional end; same time zone as the start. */
  endDate: string;
  endTime: string;
  timezone: string;
  location: string;
  url: string;
  advanceMinutes: number[];
  cancelled: boolean;
  enabled: boolean;
}

export const meetingFormSchema = z
  .object({
    title: z.string().trim().min(1, 'Enter a title').max(200, 'Title is too long (200 max)'),
    description: z.string().max(5000, 'Notes are too long'),
    date: z.string().regex(dateRe, 'Pick a date'),
    time: z.string().regex(timeRe, 'Pick a time'),
    endDate: z.string(),
    endTime: z.string(),
    timezone: tzSchema,
    location: z.string().trim().max(200, 'Location is too long (200 max)'),
    url: z.string().trim(),
    advanceMinutes: z
      .array(z.number().int().min(1).max(10080))
      .max(5, 'At most 5 advance reminders'),
    cancelled: z.boolean(),
    enabled: z.boolean(),
  })
  .superRefine((v, ctx) => {
    if (v.url) {
      const c = checkMeetingUrl(v.url);
      if (!c.ok) ctx.addIssue({ code: 'custom', path: ['url'], message: c.reason });
    }
    const hasEnd = v.endDate !== '' || v.endTime !== '';
    if (hasEnd) {
      if (!dateRe.test(v.endDate) || !timeRe.test(v.endTime)) {
        ctx.addIssue({
          code: 'custom',
          path: ['endTime'],
          message: 'Pick both an end date and time, or neither',
        });
      } else if (dateRe.test(v.date) && timeRe.test(v.time) && isValidTimeZone(v.timezone)) {
        const start = Date.parse(localToIso(v.date, v.time, v.timezone));
        const end = Date.parse(localToIso(v.endDate, v.endTime, v.timezone));
        if (end <= start)
          ctx.addIssue({
            code: 'custom',
            path: ['endTime'],
            message: 'The end must be after the start',
          });
        else if ((end - start) / 60_000 > 10080)
          ctx.addIssue({
            code: 'custom',
            path: ['endTime'],
            message: 'A meeting can last at most 7 days',
          });
      }
    }
  });

export function buildMeeting(f: MeetingForm): NewReminderInput {
  const start = Date.parse(localToIso(f.date, f.time, f.timezone));
  const end =
    f.endDate && f.endTime ? Date.parse(localToIso(f.endDate, f.endTime, f.timezone)) : null;
  const url = f.url.trim() ? checkMeetingUrl(f.url) : null;
  return {
    title: f.title.trim(),
    description: f.description,
    due_at: localToIso(f.date, f.time, f.timezone),
    timezone: f.timezone,
    all_day: false,
    kind: 'meeting',
    enabled: f.enabled,
    details: {
      location: f.location.trim() || null,
      url: url && url.ok ? url.url : null,
      duration_minutes: end === null ? null : Math.round((end - start) / 60_000),
      advance_minutes: [...new Set(f.advanceMinutes)].sort((a, b) => a - b),
      meeting_status: f.cancelled ? 'cancelled' : 'scheduled',
    },
  };
}

export function meetingFromRow(r: {
  title: string;
  description: string;
  due_at: string;
  timezone: string;
  enabled: boolean;
  details: Record<string, unknown>;
}): MeetingForm {
  const s = isoToLocalFields(r.due_at, r.timezone);
  const dur = typeof r.details.duration_minutes === 'number' ? r.details.duration_minutes : null;
  const e = dur
    ? isoToLocalFields(new Date(Date.parse(r.due_at) + dur * 60_000).toISOString(), r.timezone)
    : null;
  return {
    title: r.title,
    description: r.description,
    date: s.date,
    time: s.time,
    endDate: e?.date ?? '',
    endTime: e?.time ?? '',
    timezone: r.timezone,
    location: typeof r.details.location === 'string' ? r.details.location : '',
    url: typeof r.details.url === 'string' ? r.details.url : '',
    advanceMinutes: Array.isArray(r.details.advance_minutes)
      ? (r.details.advance_minutes as number[])
      : [],
    cancelled: r.details.meeting_status === 'cancelled',
    enabled: r.enabled,
  };
}

// ------------------------------------------------------------------ daily alerts

export interface DailyAlertForm {
  title: string;
  description: string;
  time: string;
  /** Wall-clock time in THIS zone (fixed zone behaviour; see docs). */
  timezone: string;
  /** Mon=0; empty or all seven = every day. */
  weekdays: number[];
  devices: ('android' | 'windows')[];
  enabled: boolean;
}

export const dailyAlertSchema = z.object({
  title: z.string().trim().min(1, 'Enter a title').max(200, 'Title is too long (200 max)'),
  description: z.string().max(5000, 'Description is too long'),
  time: z.string().regex(timeRe, 'Pick a time'),
  timezone: tzSchema,
  weekdays: z.array(z.number().int().min(0).max(6)),
  devices: z.array(z.enum(['android', 'windows'])).min(1, 'Pick at least one device'),
  enabled: z.boolean(),
});

export function buildDailyAlert(f: DailyAlertForm, nowMs: number): NewReminderInput {
  const date = firstDateOnWeekdays(todayIn(nowMs, f.timezone), f.weekdays);
  return {
    title: f.title.trim(),
    description: f.description,
    due_at: localToIso(date, f.time, f.timezone),
    timezone: f.timezone,
    all_day: false,
    recurrence: { rrule: weekdayRrule(f.weekdays), exdates: [] },
    kind: 'daily_alert',
    enabled: f.enabled,
    details: { devices: [...new Set(f.devices)].sort() },
  };
}

// ------------------------------------------------------------------ alarms

export interface AlarmForm {
  label: string;
  time: string;
  timezone: string;
  /** Mon=0. `repeat=false` makes a one-time alarm on `date`. */
  repeat: boolean;
  weekdays: number[];
  date: string;
  snoozeMinutes: number;
  sound: boolean;
  soundId?: string;
  soundName?: string;
  soundUri?: string;
  vibrate: boolean;
  enabled: boolean;
}

export const SNOOZE_CHOICES = [1, 5, 10, 15, 30] as const;

export const alarmSchema = z
  .object({
    label: z.string().trim().min(1, 'Enter a label').max(200, 'Label is too long (200 max)'),
    time: z.string().regex(timeRe, 'Pick a time'),
    timezone: tzSchema,
    repeat: z.boolean(),
    weekdays: z.array(z.number().int().min(0).max(6)),
    date: z.string(),
    snoozeMinutes: z.number().int().min(1, 'At least 1 minute').max(120, 'At most 120 minutes'),
    sound: z.boolean(),
    soundId: z.string().optional(),
    soundName: z.string().optional(),
    soundUri: z.string().optional(),
    vibrate: z.boolean(),
    enabled: z.boolean(),
  })
  .superRefine((v, ctx) => {
    if (!v.repeat && !dateRe.test(v.date))
      ctx.addIssue({ code: 'custom', path: ['date'], message: 'Pick a date' });
    if (v.repeat && v.weekdays.length === 0)
      ctx.addIssue({ code: 'custom', path: ['weekdays'], message: 'Pick at least one weekday' });
  });

export function buildAlarm(f: AlarmForm, nowMs: number): NewReminderInput {
  const date = f.repeat ? firstDateOnWeekdays(todayIn(nowMs, f.timezone), f.weekdays) : f.date;
  return {
    title: f.label.trim(),
    due_at: localToIso(date, f.time, f.timezone),
    timezone: f.timezone,
    all_day: false,
    ...(f.repeat ? { recurrence: { rrule: weekdayRrule(f.weekdays), exdates: [] } } : {}),
    kind: 'alarm',
    enabled: f.enabled,
    details: {
      snooze_minutes: f.snoozeMinutes,
      sound: f.sound,
      sound_id: f.soundId ?? 'default',
      sound_name: f.soundName ?? 'Default Chime',
      sound_uri: f.soundUri ?? '',
      vibrate: f.vibrate,
    },
  };
}

// ------------------------------------------------------------------ medication

export interface MedicationForm {
  name: string;
  /** User-entered notes. Shown as typed; the app never suggests or checks doses. */
  instructions: string;
  /** One reminder per time, HH:mm, unique. */
  times: string[];
  startDate: string;
  endDate: string; // '' = no end
  /** Mon=0; empty = every day. */
  weekdays: number[];
  timezone: string;
  hideOnLockScreen: boolean;
  missedAfterMinutes: number;
  snoozeMinutes: number;
  enabled: boolean;
}

export const MISSED_AFTER_CHOICES = [30, 60, 120, 240] as const;

export const medicationSchema = z
  .object({
    name: z.string().trim().min(1, 'Enter a name').max(200, 'Name is too long (200 max)'),
    instructions: z.string().max(5000, 'Notes are too long'),
    times: z
      .array(z.string().regex(timeRe, 'Pick valid times'))
      .min(1, 'Add at least one time')
      .max(12, 'At most 12 times a day'),
    startDate: z.string().regex(dateRe, 'Pick a start date'),
    endDate: z.string(),
    weekdays: z.array(z.number().int().min(0).max(6)),
    timezone: tzSchema,
    hideOnLockScreen: z.boolean(),
    missedAfterMinutes: z.number().int().min(5).max(1440),
    snoozeMinutes: z.number().int().min(1).max(120),
    enabled: z.boolean(),
  })
  .superRefine((v, ctx) => {
    if (new Set(v.times).size !== v.times.length)
      ctx.addIssue({
        code: 'custom',
        path: ['times'],
        message: 'Each time can only be added once',
      });
    if (v.endDate && (!dateRe.test(v.endDate) || v.endDate < v.startDate))
      ctx.addIssue({
        code: 'custom',
        path: ['endDate'],
        message: 'The end date is before the start',
      });
  });

/**
 * One reminder series per dose time (the engine has one time of day per series), tied together by a
 * shared `group_id` so the UI edits them as one medication. Every dose occurrence has a stable id.
 */
export function buildMedication(f: MedicationForm, groupId: string): NewReminderInput[] {
  const date = firstDateOnWeekdays(f.startDate, f.weekdays);
  return [...f.times].sort().map((time) => ({
    title: f.name.trim(),
    description: f.instructions,
    due_at: localToIso(date, time, f.timezone),
    timezone: f.timezone,
    all_day: false,
    recurrence: { rrule: weekdayRrule(f.weekdays, f.endDate || null), exdates: [] },
    kind: 'medication' as ReminderKind,
    enabled: f.enabled,
    details: {
      group_id: groupId,
      hide_on_lock_screen: f.hideOnLockScreen,
      missed_after_minutes: f.missedAfterMinutes,
      snooze_minutes: f.snoozeMinutes,
    },
  }));
}

export interface MedicationRowLike {
  id: string;
  title: string;
  description: string;
  due_at: string;
  timezone: string;
  enabled: boolean;
  recurrence: { rrule: string } | null;
  details: Record<string, unknown>;
}

/** Medication rows sharing a group id (or a lone row) -> one editable form. */
export function medicationFromRows(rows: MedicationRowLike[]): MedicationForm {
  const first = rows[0];
  const times = rows.map((r) => isoToLocalFields(r.due_at, r.timezone).time).sort();
  const d = first.details;
  return {
    name: first.title,
    instructions: first.description,
    times,
    startDate: isoToLocalFields(first.due_at, first.timezone).date,
    endDate: rruleUntil(first.recurrence?.rrule) ?? '',
    weekdays: rruleWeekdays(first.recurrence?.rrule),
    timezone: first.timezone,
    hideOnLockScreen: d.hide_on_lock_screen === true,
    missedAfterMinutes: typeof d.missed_after_minutes === 'number' ? d.missed_after_minutes : 120,
    snoozeMinutes: typeof d.snooze_minutes === 'number' ? d.snooze_minutes : 10,
    enabled: first.enabled,
  };
}

// ------------------------------------------------------------------ editing

/** Only the fields that actually changed (smaller conflicts; `kind` is never sent: it is immutable). */
export function patchFromInput(
  row: Pick<
    ReminderRow,
    | 'title'
    | 'description'
    | 'due_at'
    | 'timezone'
    | 'all_day'
    | 'recurrence'
    | 'details'
    | 'enabled'
  >,
  input: NewReminderInput,
): ReminderPatch {
  const patch: ReminderPatch = {};
  if (input.title !== row.title) patch.title = input.title;
  if ((input.description ?? '') !== row.description) patch.description = input.description ?? '';
  if (Date.parse(input.due_at) !== Date.parse(row.due_at)) patch.due_at = input.due_at;
  if (input.timezone !== row.timezone) patch.timezone = input.timezone;
  if ((input.all_day ?? false) !== row.all_day) patch.all_day = input.all_day ?? false;
  // Keep exclusion dates the user may have added elsewhere: only the rule text is ours.
  const nextRule = input.recurrence
    ? { ...input.recurrence, exdates: row.recurrence?.exdates ?? [] }
    : null;
  if (JSON.stringify(nextRule) !== JSON.stringify(row.recurrence)) patch.recurrence = nextRule;
  if (JSON.stringify(input.details ?? {}) !== JSON.stringify(row.details))
    patch.details = input.details ?? {};
  if ((input.enabled ?? true) !== row.enabled) patch.enabled = input.enabled ?? true;
  return patch;
}

/**
 * Editing a repeating series must not move its start just because today's date changed: keep the stored
 * start when time zone, wall-clock time and rule are unchanged (the schedule is the same schedule).
 */
export function keepStartIfSameSchedule(
  row: Pick<ReminderRow, 'due_at' | 'timezone' | 'recurrence' | 'details'>,
  input: NewReminderInput,
): NewReminderInput {
  if (!row.recurrence || !input.recurrence) return input;
  const sameRule = row.recurrence.rrule === input.recurrence.rrule;
  const sameTime =
    isoToLocalFields(row.due_at, row.timezone).time ===
    isoToLocalFields(input.due_at, input.timezone).time;
  const sameBirth = (row.details.birth_date ?? null) === (input.details?.birth_date ?? null);
  return row.timezone === input.timezone && sameRule && sameTime && sameBirth
    ? { ...input, due_at: row.due_at }
    : input;
}

export interface MedicationEditPlan {
  create: NewReminderInput[];
  update: { id: string; patch: ReminderPatch }[];
  /** Schedules whose time was removed. Deleting a schedule never deletes adherence history. */
  remove: string[];
}

/** Reconcile an edited medication form with its existing per-time rows (matched by wall-clock time). */
export function planMedicationEdit(
  existing: MedicationRowLike[],
  form: MedicationForm,
  groupId: string,
): MedicationEditPlan {
  const desired = buildMedication(form, groupId);
  const byTime = new Map(existing.map((r) => [isoToLocalFields(r.due_at, r.timezone).time, r]));
  const plan: MedicationEditPlan = { create: [], update: [], remove: [] };
  const used = new Set<string>();
  for (const d of desired) {
    const time = isoToLocalFields(d.due_at, d.timezone).time;
    const match = byTime.get(time);
    if (!match) {
      plan.create.push(d);
      continue;
    }
    used.add(match.id);
    const patch = patchFromInput(match as unknown as ReminderRow, d);
    if (Object.keys(patch).length) plan.update.push({ id: match.id, patch });
  }
  for (const r of existing) if (!used.has(r.id)) plan.remove.push(r.id);
  return plan;
}

export const KIND_LABELS: Record<ReminderKind, string> = {
  reminder: 'Reminder',
  birthday: 'Birthday',
  meeting: 'Meeting',
  daily_alert: 'Daily alert',
  alarm: 'Alarm',
  medication: 'Medication',
};
