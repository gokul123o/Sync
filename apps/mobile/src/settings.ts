import { DEFAULTS } from '@/config';
import { getJson, setJson } from '@/db/repo';
import type { Db } from '@/db/types';

export interface AppSettings {
  /** Days ahead to keep notifications scheduled. */
  horizonDays: number;
  /** Cap on simultaneously scheduled notifications. */
  maxScheduled: number;
  snoozeMinutes: number;
  soundEnabled: boolean;
  /** Hide title/description in notifications (generic text instead). */
  privacyMode: boolean;
}

export const DEFAULT_SETTINGS: AppSettings = {
  horizonDays: DEFAULTS.horizonDays,
  maxScheduled: DEFAULTS.maxScheduled,
  snoozeMinutes: DEFAULTS.snoozeMinutes,
  soundEnabled: true,
  privacyMode: false,
};

export const HORIZON_OPTIONS = [3, 7, 14, 30] as const;
export const SNOOZE_OPTIONS = [5, 10, 15, 30, 60] as const;

export async function getSettings(db: Db): Promise<AppSettings> {
  const stored = await getJson<Partial<AppSettings>>(db, 'settings', {});
  return { ...DEFAULT_SETTINGS, ...stored };
}

export async function updateSettings(db: Db, patch: Partial<AppSettings>): Promise<AppSettings> {
  const next = { ...(await getSettings(db)), ...patch };
  await setJson(db, 'settings', next);
  return next;
}
