/**
 * Calendar and agenda helpers shared by the Android and Windows apps (pure functions, no UI).
 * Dates are plain "YYYY-MM-DD" strings in an explicit IANA zone; arithmetic is done on calendar
 * dates (UTC midnight), never "+24h", so DST days stay correct.
 */
import type { OccurrenceItem } from './model';
import { formatTimeOnly, isoToLocalFields, pad, zonedToInstant } from './time';

export type DateString = string; // YYYY-MM-DD

const MONTHS = [
  'January',
  'February',
  'March',
  'April',
  'May',
  'June',
  'July',
  'August',
  'September',
  'October',
  'November',
  'December',
];
const WEEKDAYS = ['Sunday', 'Monday', 'Tuesday', 'Wednesday', 'Thursday', 'Friday', 'Saturday'];

function parse(d: DateString): { y: number; m: number; day: number } {
  const [y, m, day] = d.split('-').map(Number);
  return { y, m, day };
}

function utc(d: DateString): Date {
  const { y, m, day } = parse(d);
  return new Date(Date.UTC(y, m - 1, day));
}

function fmt(date: Date): DateString {
  return `${date.getUTCFullYear()}-${pad(date.getUTCMonth() + 1)}-${pad(date.getUTCDate())}`;
}

export function addDays(d: DateString, n: number): DateString {
  const t = utc(d);
  t.setUTCDate(t.getUTCDate() + n);
  return fmt(t);
}

export function addMonths(d: DateString, n: number): DateString {
  const { y, m, day } = parse(d);
  const first = new Date(Date.UTC(y, m - 1 + n, 1));
  const last = new Date(Date.UTC(first.getUTCFullYear(), first.getUTCMonth() + 1, 0)).getUTCDate();
  first.setUTCDate(Math.min(day, last));
  return fmt(first);
}

/** 0 = Sunday .. 6 = Saturday. */
export function weekdayIndex(d: DateString): number {
  return utc(d).getUTCDay();
}

/** The Monday on or before `d` (weeks start Monday, like the recurrence engine). */
export function weekStart(d: DateString): DateString {
  const wd = (weekdayIndex(d) + 6) % 7;
  return addDays(d, -wd);
}

export function weekDates(d: DateString): DateString[] {
  const s = weekStart(d);
  return Array.from({ length: 7 }, (_, i) => addDays(s, i));
}

export function monthStart(d: DateString): DateString {
  const { y, m } = parse(d);
  return `${y}-${pad(m)}-01`;
}

/** Six Monday-first weeks covering the month of `d` (always 42 cells, stable grid height). */
export function monthGrid(d: DateString): DateString[][] {
  const start = weekStart(monthStart(d));
  return Array.from({ length: 6 }, (_, w) =>
    Array.from({ length: 7 }, (_, i) => addDays(start, w * 7 + i)),
  );
}

export function sameMonth(a: DateString, b: DateString): boolean {
  return a.slice(0, 7) === b.slice(0, 7);
}

export function todayString(nowMs: number, tz: string): DateString {
  return isoToLocalFields(new Date(nowMs).toISOString(), tz).date;
}

/** UTC instant of local midnight at the start of `d` in `tz` (ISO, whole seconds). */
export function dayStartIso(d: DateString, tz: string): string {
  const { y, m, day } = parse(d);
  return new Date(zonedToInstant(y, m, day, 0, 0, tz)).toISOString();
}

/** [from, to) ISO range covering local days `first`..`last` inclusive. */
export function rangeIso(first: DateString, last: DateString, tz: string) {
  return { from: dayStartIso(first, tz), to: dayStartIso(addDays(last, 1), tz) };
}

/** The local calendar day an item belongs to (its effective time, or its date for all-day items). */
export function itemDay(item: OccurrenceItem, tz: string): DateString {
  // All-day items keep their own zone's date: they are "a date", not an instant.
  return isoToLocalFields(item.effective_at, item.all_day ? item.timezone : tz).date;
}

export function groupItemsByDay(
  items: OccurrenceItem[],
  tz: string,
): Map<DateString, OccurrenceItem[]> {
  const map = new Map<DateString, OccurrenceItem[]>();
  for (const it of items) {
    const k = itemDay(it, tz);
    const list = map.get(k);
    if (list) list.push(it);
    else map.set(k, [it]);
  }
  for (const list of map.values()) list.sort(compareItems);
  return map;
}

/** All-day first, then by effective time, then title: a stable agenda order. */
export function compareItems(a: OccurrenceItem, b: OccurrenceItem): number {
  const ad = a.all_day && !a.snoozed_until ? 0 : 1;
  const bd = b.all_day && !b.snoozed_until ? 0 : 1;
  return (
    ad - bd ||
    a.effective_at.localeCompare(b.effective_at) ||
    a.title.localeCompare(b.title) ||
    a.occurrence_id.localeCompare(b.occurrence_id)
  );
}

/** "9:00 AM", or "All day" for date-only items. */
export function timeLabel(item: OccurrenceItem, tz: string): string {
  if (item.all_day && !item.snoozed_until) return 'All day';
  return formatTimeOnly(item.effective_at, tz);
}

export interface DateHeading {
  weekday: string;
  day: number;
  month: string;
  year: number;
}

export function dateHeading(d: DateString): DateHeading {
  const { y, m, day } = parse(d);
  return { weekday: WEEKDAYS[weekdayIndex(d)], day, month: MONTHS[m - 1], year: y };
}

/** "Friday, 16 October" style label with "Today"/"Tomorrow"/"Yesterday" where they apply. */
export function relativeDayLabel(d: DateString, today: DateString): string {
  const h = dateHeading(d);
  const base = `${h.weekday.slice(0, 3)}, ${h.month.slice(0, 3)} ${h.day}`;
  if (d === today) return `Today · ${base}`;
  if (d === addDays(today, 1)) return `Tomorrow · ${base}`;
  if (d === addDays(today, -1)) return `Yesterday · ${base}`;
  return base;
}

export function monthTitle(d: DateString): string {
  const h = dateHeading(d);
  return `${h.month} ${h.year}`;
}

export function weekTitle(d: DateString): string {
  const days = weekDates(d);
  const a = dateHeading(days[0]);
  const b = dateHeading(days[6]);
  return a.month === b.month
    ? `${a.month.slice(0, 3)} ${a.day} – ${b.day}, ${b.year}`
    : `${a.month.slice(0, 3)} ${a.day} – ${b.month.slice(0, 3)} ${b.day}, ${b.year}`;
}

export function dayPart(hour: number): 'morning' | 'afternoon' | 'evening' {
  return hour < 12 ? 'morning' : hour < 18 ? 'afternoon' : 'evening';
}

export const WEEKDAY_INITIALS = ['M', 'T', 'W', 'T', 'F', 'S', 'S'];
export const WEEKDAY_SHORT = ['Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat', 'Sun'];

/** "gokul.b@x.com" -> "Gokul". Falls back to the whole local part. */
export function friendlyName(email: string | null | undefined): string {
  const local = (email ?? '').split('@')[0] ?? '';
  const first = local.split(/[._\-+0-9]/).find((s) => s.length > 0) ?? local;
  return first ? first.charAt(0).toUpperCase() + first.slice(1) : '';
}
