import type { ReminderKind } from '@/api/types';
import { DEFAULTS } from '@/config';
import type { OccurrenceItem } from '@/domain/model';
import { formatTimeOnly, zonedToInstant } from '@/domain/time';

export const NOTIFICATION_PREFIX = 'occ:';
export const CHANNEL_SOUND = 'reminders-sound';
export const CHANNEL_SILENT = 'reminders-silent';
export const CHANNEL_SOUND_ONLY = 'reminders-sound-only';
export const CHANNEL_VIBRATE_ONLY = 'reminders-vibrate-only';
export const ACTION_CATEGORY = 'reminder';
export const ACTION_CATEGORY_MEDICATION = 'medication';
export const ACTION_CATEGORY_INFO = 'info';
export const ACTION_SNOOZE = 'snooze';
export const ACTION_COMPLETE = 'complete';
export const ACTION_TAKEN = 'taken';
export const ACTION_SKIP = 'skip';

/** Which buttons a notification carries. `info` (advance warnings) has none: tapping opens the app. */
export type ActionSet = 'standard' | 'medication' | 'info';
export type Platform = 'android' | 'windows' | 'other';

/** Payload carried in every notification; validated again before it is trusted (response.ts). */
export interface NotificationPayload {
  v: 1;
  occurrenceId: string;
  reminderId: string;
  seriesId: string | null;
  recurring: boolean;
  fireAt: number;
  fp: string;
  /** Phase 5 (optional: notifications scheduled by older builds simply lack these). */
  k?: ReminderKind;
  /** Advance-warning key, e.g. "m15" (15 minutes before) or "d7" (7 days before); absent for the main alert. */
  adv?: string;
  as?: ActionSet;
}

export interface DesiredNotification {
  occurrenceId: string;
  /** Deterministic OS identifier: scheduling the same one again REPLACES it, so duplicates cannot exist. */
  identifier: string;
  fireAt: number;
  reminderId: string;
  reminderRevision: number;
  title: string;
  body: string;
  channelId: string;
  fingerprint: string;
  kind: ReminderKind;
  actions: ActionSet;
  /** Advance-warning key ('' for the main alert). */
  advance: string;
  data: NotificationPayload;
  soundId?: string;
  soundName?: string;
  soundUri?: string;
}

export interface PlanInput {
  items: OccurrenceItem[];
  nowMs: number;
  horizonDays: number;
  maxScheduled: number;
  privacy: boolean;
  soundEnabled: boolean;
  /** Used to honour a daily alert's per-device setting. Defaults to 'other' (no device filtering). */
  platform?: Platform;
}

/**
 * Compact 64-bit (2 x FNV-1a) fingerprint of everything that defines a notification. Short on purpose:
 * it travels inside OS notification payloads/URLs (Windows limits them), and only equality matters.
 */
export function fingerprintOf(raw: string): string {
  let a = 0x811c9dc5;
  let b = 0x9e3779b9;
  for (let i = 0; i < raw.length; i++) {
    const c = raw.charCodeAt(i);
    a = Math.imul(a ^ c, 0x01000193) >>> 0;
    b = Math.imul(b ^ c, 0x85ebca6b) >>> 0;
    b ^= b >>> 13;
  }
  return a.toString(16).padStart(8, '0') + b.toString(16).padStart(8, '0');
}

export function notificationId(occurrenceId: string, advance = ''): string {
  return NOTIFICATION_PREFIX + occurrenceId + (advance ? `+${advance}` : '');
}

export function isOurNotification(identifier: string): boolean {
  return identifier.startsWith(NOTIFICATION_PREFIX);
}

export function channelFor(sound: boolean, vibrate: boolean, soundId?: string): string {
  if (soundId && soundId !== 'default') {
    const safeSound = soundId.replace(/[^a-zA-Z0-9_-]/g, '_');
    if (sound && vibrate) return `alarm-${safeSound}-vib`;
    if (sound) return `alarm-${safeSound}-novib`;
  }
  if (sound && vibrate) return CHANNEL_SOUND;
  if (sound) return CHANNEL_SOUND_ONLY;
  if (vibrate) return CHANNEL_VIBRATE_ONLY;
  return CHANNEL_SILENT;
}

// ------------------------------------------------------------------ per-kind rules

function num(v: unknown): number[] {
  return Array.isArray(v) ? v.filter((x): x is number => Number.isInteger(x) && x > 0) : [];
}

/** Is this item allowed to notify at all? (disabled, cancelled meeting, other device's alert ...) */
export function isNotifiable(it: OccurrenceItem, platform: Platform): boolean {
  if (!it.enabled) return false;
  if (it.kind === 'meeting' && it.details.meeting_status === 'cancelled') return false;
  if (it.kind === 'daily_alert' && platform !== 'other') {
    const devices = it.details.devices;
    if (Array.isArray(devices) && !devices.includes(platform)) return false;
  }
  return true;
}

/** Local calendar date (YYYY-MM-DD, HH:MM:SS) of an occurrence minus whole days, as an instant in its zone. */
export function instantDaysBefore(originalStart: string, days: number, tz: string): number {
  const m = /^(\d{4})-(\d{2})-(\d{2})T(\d{2}):(\d{2})/.exec(originalStart);
  if (!m) return NaN;
  const d = new Date(Date.UTC(Number(m[1]), Number(m[2]) - 1, Number(m[3]) - days));
  return zonedToInstant(
    d.getUTCFullYear(),
    d.getUTCMonth() + 1,
    d.getUTCDate(),
    Number(m[4]),
    Number(m[5]),
    tz,
  );
}

interface Candidate {
  fireAt: number;
  advance: string;
  advanceText: string;
}

function candidates(it: OccurrenceItem, fireAt: number): Candidate[] {
  const out: Candidate[] = [{ fireAt, advance: '', advanceText: '' }];
  if (it.kind === 'meeting') {
    const scheduled = Date.parse(it.scheduled_at);
    for (const m of num(it.details.advance_minutes)) {
      out.push({
        fireAt: scheduled - m * 60_000,
        advance: `m${m}`,
        advanceText: m % 60 === 0 && m >= 60 ? `Starts in ${m / 60} h` : `Starts in ${m} min`,
      });
    }
  } else if (it.kind === 'birthday') {
    for (const d of num(it.details.advance_days)) {
      out.push({
        fireAt: instantDaysBefore(it.original_start, d, it.timezone),
        advance: `d${d}`,
        advanceText: d === 1 ? 'Tomorrow' : `In ${d} days`,
      });
    }
  }
  return out;
}

function ageText(it: OccurrenceItem): string {
  const m = /^(\d{4})-/.exec(String(it.details.birth_date ?? ''));
  const y = /^(\d{4})-/.exec(it.original_start);
  return m && y ? ` (turns ${Number(y[1]) - Number(m[1])})` : '';
}

function textFor(
  it: OccurrenceItem,
  c: Candidate,
  privacy: boolean,
): { title: string; body: string } {
  const hide = privacy || (it.kind === 'medication' && it.details.hide_on_lock_screen === true);
  if (hide) return { title: 'LifeSync reminder', body: 'Tap to view' };
  const time = formatTimeOnly(it.scheduled_at, it.timezone);
  switch (it.kind) {
    case 'birthday':
      return {
        title: it.title,
        body: c.advance ? `${c.advanceText}${ageText(it)}` : `Today${ageText(it)}`,
      };
    case 'meeting': {
      const where =
        typeof it.details.location === 'string' && it.details.location
          ? ` · ${it.details.location}`
          : '';
      return {
        title: it.title,
        body: c.advance ? `${c.advanceText} (${time})${where}` : `${time}${where}`,
      };
    }
    case 'medication':
      return {
        title: it.title,
        body: it.description.trim()
          ? it.description.trim().slice(0, 140)
          : `Time to take it (${time})`,
      };
    case 'alarm':
      return {
        title: it.title,
        body: it.description.trim() ? it.description.trim().slice(0, 140) : time,
      };
    default:
      return {
        title: it.title,
        body: it.description.trim()
          ? it.description.trim().slice(0, 140)
          : it.all_day
            ? 'All day'
            : `Due ${time}`,
      };
  }
}

/**
 * Pure function: which notifications SHOULD exist right now.
 * Only active, enabled occurrences whose effective time (snooze-aware) lies in (now+minLead, now+horizon]
 * qualify, soonest first, capped at maxScheduled. Completed/skipped/deleted/disabled/cancelled items never
 * appear, which is exactly how their notifications get cancelled by the reconciler's diff.
 * Meetings and birthdays additionally get one informational notification per configured advance warning
 * (same occurrence id + advance key, so they dedupe and cancel exactly like the main alert).
 */
export function planNotifications(input: PlanInput): DesiredNotification[] {
  const lo = input.nowMs + DEFAULTS.minLeadMs;
  const hi = input.nowMs + input.horizonDays * 24 * 3600_000;
  const platform = input.platform ?? 'other';
  const all: DesiredNotification[] = [];
  const seen = new Set<string>();
  for (const it of input.items) {
    if (it.status !== 'active' || !isNotifiable(it, platform)) continue;
    const mainAt = Date.parse(it.effective_at);
    if (!Number.isFinite(mainAt)) continue;
    const sound = input.soundEnabled && (it.kind !== 'alarm' || it.details.sound !== false);
    // Only alarms have their own vibration switch; everything else follows the global sound setting.
    const vibrate = it.kind === 'alarm' ? it.details.vibrate !== false : input.soundEnabled;
    const soundId = typeof it.details.sound_id === 'string' ? it.details.sound_id : 'default';
    const soundName = typeof it.details.sound_name === 'string' ? it.details.sound_name : 'Default Chime';
    const soundUri = typeof it.details.sound_uri === 'string' ? it.details.sound_uri : '';
    for (const c of candidates(it, mainAt)) {
      if (!Number.isFinite(c.fireAt) || c.fireAt < lo || c.fireAt > hi) continue;
      const identifier = notificationId(it.occurrence_id, c.advance);
      if (seen.has(identifier)) continue;
      seen.add(identifier);
      const { title, body } = textFor(it, c, input.privacy);
      const channelId = channelFor(sound, vibrate, it.kind === 'alarm' ? soundId : undefined);
      const actions: ActionSet = c.advance
        ? 'info'
        : it.kind === 'medication'
          ? 'medication'
          : 'standard';
      const fingerprint = fingerprintOf(`${c.fireAt}|${title}|${body}|${channelId}|${actions}`);
      all.push({
        occurrenceId: it.occurrence_id,
        identifier,
        fireAt: c.fireAt,
        reminderId: it.reminder_id,
        reminderRevision: it.reminder_revision,
        title,
        body,
        channelId,
        fingerprint,
        kind: it.kind,
        actions,
        advance: c.advance,
        soundId,
        soundName,
        soundUri,
        data: {
          v: 1,
          occurrenceId: it.occurrence_id,
          reminderId: it.reminder_id,
          seriesId: it.series_id,
          recurring: it.recurring,
          fireAt: c.fireAt,
          fp: fingerprint,
          k: it.kind,
          as: actions,
          ...(c.advance ? { adv: c.advance } : {}),
        },
      });
    }
  }
  all.sort((a, b) => a.fireAt - b.fireAt || a.identifier.localeCompare(b.identifier));
  return all.slice(0, input.maxScheduled);
}

export interface ScheduledInfo {
  identifier: string;
  fingerprint: string | null;
}

export interface Diff {
  toCancel: string[];
  toSchedule: DesiredNotification[];
  unchanged: number;
}

/** Deterministic diff between desired and what the OS actually holds (never trusts SQLite for this). */
export function diffSchedule(desired: DesiredNotification[], scheduled: ScheduledInfo[]): Diff {
  const have = new Map<string, ScheduledInfo>();
  const toCancel: string[] = [];
  const duplicated = new Set<string>();
  for (const s of scheduled) {
    if (!isOurNotification(s.identifier)) continue; // never touch foreign notifications
    if (have.has(s.identifier)) duplicated.add(s.identifier); // defensive: duplicate registrations
    have.set(s.identifier, s);
  }
  const want = new Set(desired.map((d) => d.identifier));
  for (const id of have.keys()) if (!want.has(id)) toCancel.push(id);
  // A duplicated id is cancelled (all copies) and scheduled again exactly once.
  for (const id of duplicated) toCancel.push(id);
  const toSchedule = desired.filter(
    (d) => duplicated.has(d.identifier) || have.get(d.identifier)?.fingerprint !== d.fingerprint,
  );
  return {
    toCancel: [...new Set(toCancel)],
    toSchedule,
    unchanged: desired.length - toSchedule.length,
  };
}
