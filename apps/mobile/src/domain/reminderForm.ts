import { z } from 'zod';
import type { Recurrence, ReminderRow } from './model';
import { deviceTimeZone, isValidTimeZone, isoToLocalFields, localToIso, pad } from './time';

/**
 * Form <-> API conversion. Note: this only BUILDS and READS rule strings for editing. It never expands
 * a rule into occurrences: the backend is the only recurrence engine (docs/recurrence-and-timezones.md).
 */
export const REPEAT_KINDS = [
  'none',
  'daily',
  'weekdays',
  'weekly',
  'monthly',
  'yearly',
  'custom',
] as const;
export type RepeatKind = (typeof REPEAT_KINDS)[number];
export const WEEKDAY_CODES = ['MO', 'TU', 'WE', 'TH', 'FR', 'SA', 'SU'] as const;
export const WEEKDAY_LABELS = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'] as const;

export interface ReminderFormValues {
  title: string;
  description: string;
  category: string;
  date: string; // YYYY-MM-DD (local, in `timezone`)
  time: string; // HH:mm
  timezone: string;
  allDay: boolean;
  priority: number;
  repeat: RepeatKind;
  interval: number;
  weekdays: number[]; // 0 = Monday
  end: 'never' | 'until' | 'count';
  until: string; // YYYY-MM-DD
  count: number;
  custom: string; // raw RRULE for kind === 'custom'
}

export const PRIORITIES = [
  { value: 0, label: 'Low' },
  { value: 1, label: 'Normal' },
  { value: 2, label: 'High' },
  { value: 3, label: 'Urgent' },
] as const;

const dateRe = /^\d{4}-\d{2}-\d{2}$/;

export const formSchema = z
  .object({
    title: z.string().trim().min(1, 'Title is required').max(200, 'Title is too long (200 max)'),
    description: z.string().max(5000, 'Description is too long'),
    category: z.string().trim().max(50, 'Category is too long (50 max)'),
    date: z.string().regex(dateRe, 'Pick a date'),
    time: z.string().regex(/^\d{2}:\d{2}$/, 'Pick a time'),
    timezone: z.string().refine(isValidTimeZone, 'Unknown time zone (e.g. Asia/Kolkata)'),
    allDay: z.boolean(),
    priority: z.number().int().min(0).max(3),
    repeat: z.enum(REPEAT_KINDS),
    interval: z.number().int().min(1, 'At least 1').max(1000, 'At most 1000'),
    weekdays: z.array(z.number().int().min(0).max(6)),
    end: z.enum(['never', 'until', 'count']),
    until: z.string(),
    count: z.number().int().min(1, 'At least 1').max(5000, 'At most 5000'),
    custom: z.string().max(200),
  })
  .superRefine((v, ctx) => {
    if (v.repeat === 'weekly' && v.weekdays.length === 0) {
      ctx.addIssue({ code: 'custom', path: ['weekdays'], message: 'Pick at least one weekday' });
    }
    if (v.repeat === 'custom' && !v.custom.trim()) {
      ctx.addIssue({
        code: 'custom',
        path: ['custom'],
        message: 'Enter an RRULE, e.g. FREQ=MONTHLY;BYDAY=2TU',
      });
    }
    if (v.repeat !== 'none' && v.repeat !== 'custom' && v.end === 'until') {
      if (!dateRe.test(v.until))
        ctx.addIssue({ code: 'custom', path: ['until'], message: 'Pick an end date' });
      else if (v.until < v.date)
        ctx.addIssue({ code: 'custom', path: ['until'], message: 'End date is before the start' });
    }
  });

export function defaultFormValues(now = new Date(), tz = deviceTimeZone()): ReminderFormValues {
  const soon = new Date(now.getTime() + 60 * 60_000);
  const f = isoToLocalFields(soon.toISOString(), tz);
  return {
    title: '',
    description: '',
    category: '',
    date: f.date,
    time: `${f.time.slice(0, 2)}:00`,
    timezone: tz,
    allDay: false,
    priority: 1,
    repeat: 'none',
    interval: 1,
    weekdays: [],
    end: 'never',
    until: f.date,
    count: 10,
    custom: '',
  };
}

function weekdayOf(date: string): number {
  const [y, m, d] = date.split('-').map(Number);
  return (new Date(Date.UTC(y, m - 1, d)).getUTCDay() + 6) % 7; // Monday = 0
}

function addDays(date: string, n: number): string {
  const [y, m, d] = date.split('-').map(Number);
  const t = new Date(Date.UTC(y, m - 1, d + n));
  return `${t.getUTCFullYear()}-${pad(t.getUTCMonth() + 1)}-${pad(t.getUTCDate())}`;
}

function daysFor(v: Pick<ReminderFormValues, 'repeat' | 'weekdays' | 'date'>): number[] | null {
  if (v.repeat === 'weekdays') return [0, 1, 2, 3, 4];
  if (v.repeat === 'weekly')
    return v.weekdays.length ? [...v.weekdays].sort() : [weekdayOf(v.date)];
  return null;
}

/** The series start must itself be an occurrence: move the date forward to the first selected weekday. */
export function alignStartDate(
  v: Pick<ReminderFormValues, 'repeat' | 'weekdays' | 'date'>,
): string {
  const days = daysFor(v);
  if (!days) return v.date;
  for (let i = 0; i < 7; i++) {
    const d = addDays(v.date, i);
    if (days.includes(weekdayOf(d))) return d;
  }
  return v.date;
}

export function buildRrule(v: ReminderFormValues): string | null {
  if (v.repeat === 'none') return null;
  if (v.repeat === 'custom') return v.custom.trim().replace(/^RRULE:/i, '');
  const parts: string[] = [];
  const freq = {
    daily: 'DAILY',
    weekdays: 'WEEKLY',
    weekly: 'WEEKLY',
    monthly: 'MONTHLY',
    yearly: 'YEARLY',
  }[v.repeat];
  parts.push(`FREQ=${freq}`);
  if (v.interval > 1 && v.repeat !== 'weekdays') parts.push(`INTERVAL=${v.interval}`);
  const days = daysFor(v);
  if (days) parts.push(`BYDAY=${days.map((d) => WEEKDAY_CODES[d]).join(',')}`);
  if (v.end === 'count') parts.push(`COUNT=${v.count}`);
  if (v.end === 'until') parts.push(`UNTIL=${v.until.replace(/-/g, '')}`);
  return parts.join(';');
}

export interface ReminderPayload {
  title: string;
  description: string;
  category: string;
  due_at: string;
  timezone: string;
  all_day: boolean;
  priority: number;
  recurrence: Recurrence | null;
}

export function toPayload(v: ReminderFormValues, existingExdates: string[] = []): ReminderPayload {
  const date = alignStartDate(v);
  const rrule = buildRrule(v);
  return {
    title: v.title.trim(),
    description: v.description,
    category: v.category.trim(),
    due_at: localToIso(date, v.allDay ? '00:00' : v.time, v.timezone),
    timezone: v.timezone,
    all_day: v.allDay,
    priority: v.priority,
    recurrence: rrule ? { rrule, exdates: existingExdates } : null,
  };
}

export function fromRow(r: ReminderRow): ReminderFormValues {
  const f = isoToLocalFields(r.due_at, r.timezone);
  const base: ReminderFormValues = {
    ...defaultFormValues(new Date(), r.timezone),
    title: r.title,
    description: r.description,
    category: r.category,
    date: f.date,
    time: f.time,
    timezone: r.timezone,
    allDay: r.all_day,
    priority: r.priority,
  };
  if (r.recurrence) Object.assign(base, parseRrule(r.recurrence.rrule));
  return base;
}

/** Best-effort mapping of a stored rule back to the simple form; anything else stays "custom". */
export function parseRrule(rrule: string): Partial<ReminderFormValues> {
  const map = new Map(rrule.split(';').map((p) => p.split('=') as [string, string]));
  const freq = map.get('FREQ');
  const interval = Number(map.get('INTERVAL') ?? '1');
  const known = new Set(['FREQ', 'INTERVAL', 'BYDAY', 'COUNT', 'UNTIL']);
  const simple = [...map.keys()].every((k) => known.has(k)) && Number.isInteger(interval);
  const byday = map.get('BYDAY');
  const days = byday
    ? byday.split(',').map((c) => WEEKDAY_CODES.indexOf(c as (typeof WEEKDAY_CODES)[number]))
    : [];
  const out: Partial<ReminderFormValues> = { interval, custom: rrule };
  if (map.has('COUNT')) Object.assign(out, { end: 'count', count: Number(map.get('COUNT')) });
  if (map.has('UNTIL')) {
    const u = map.get('UNTIL')!;
    Object.assign(out, {
      end: 'until',
      until: `${u.slice(0, 4)}-${u.slice(4, 6)}-${u.slice(6, 8)}`,
    });
  }
  if (!simple || days.some((d) => d < 0) || (byday && freq !== 'WEEKLY'))
    return { ...out, repeat: 'custom' };
  if (freq === 'DAILY' && !byday) return { ...out, repeat: 'daily' };
  if (freq === 'WEEKLY') {
    const isWeekdays =
      days.length === 5 && [0, 1, 2, 3, 4].every((d) => days.includes(d)) && interval === 1;
    return isWeekdays
      ? { ...out, repeat: 'weekdays' }
      : { ...out, repeat: 'weekly', weekdays: days };
  }
  if (freq === 'MONTHLY' && !byday) return { ...out, repeat: 'monthly' };
  if (freq === 'YEARLY' && !byday) return { ...out, repeat: 'yearly' };
  return { ...out, repeat: 'custom' };
}

/** Only changed fields are sent: smaller conflicts, and unrelated server-side edits stay mergeable. */
export function diffPatch(
  before: ReminderPayload,
  after: ReminderPayload,
): Partial<ReminderPayload> {
  const patch: Partial<ReminderPayload> = {};
  for (const k of Object.keys(after) as (keyof ReminderPayload)[]) {
    const same =
      k === 'due_at'
        ? Date.parse(before.due_at) === Date.parse(after.due_at)
        : JSON.stringify(before[k]) === JSON.stringify(after[k]);
    if (!same) (patch as Record<string, unknown>)[k] = after[k];
  }
  return patch;
}
