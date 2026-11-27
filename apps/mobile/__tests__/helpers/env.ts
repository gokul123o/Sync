import type { ApiOccurrence, ApiReminder } from '@/api/types';
import { migrate } from '@/db/migrations';
import type { Db } from '@/db/types';
import type { Clock } from '@/sync/outbox';
import type { DesiredNotification, ScheduledInfo } from '@/notifications/planner';
import type { NotificationPort, PermissionState } from '@/notifications/port';
import { createNodeDb } from './nodeDb';

export const T0 = Date.parse('2030-01-20T12:00:00Z');

export interface TestClock extends Clock {
  advance(ms: number): void;
  set(ms: number): void;
}

export function makeClock(start = T0): TestClock {
  let t = start;
  return {
    now: () => t,
    random: () => 0.5,
    uuid: () => globalThis.crypto.randomUUID(),
    advance: (ms) => {
      t += ms;
    },
    set: (ms) => {
      t = ms;
    },
  };
}

export async function makeDb(): Promise<Db> {
  const db = createNodeDb();
  await migrate(db);
  return db;
}

export class FakePort implements NotificationPort {
  permission: PermissionState = { status: 'granted', canAskAgain: true };
  scheduled = new Map<string, DesiredNotification>();
  scheduleCalls = 0;
  cancelCalls = 0;
  failSchedule = false;
  channelCalls = 0;

  async getPermission() {
    return this.permission;
  }
  async requestPermission() {
    return this.permission;
  }
  async ensureChannels() {
    this.channelCalls++;
  }
  async listScheduled(): Promise<ScheduledInfo[]> {
    return [...this.scheduled.values()].map((n) => ({
      identifier: n.identifier,
      fingerprint: n.fingerprint,
    }));
  }
  async schedule(n: DesiredNotification) {
    this.scheduleCalls++;
    if (this.failSchedule) throw new Error('boom');
    this.scheduled.set(n.identifier, n); // same identifier REPLACES, like the real OS API
  }
  async cancel(identifier: string) {
    this.cancelCalls++;
    this.scheduled.delete(identifier);
  }
  /** Simulates a foreign notification that must never be touched. */
  addForeign(identifier: string) {
    this.scheduled.set(identifier, { identifier, fingerprint: 'x' } as DesiredNotification);
  }
  ids(): string[] {
    return [...this.scheduled.keys()].sort();
  }
}

let n = 0;
export function uid(): string {
  n++;
  return `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`;
}

export function reminderSnap(over: Partial<ApiReminder> = {}): ApiReminder {
  const id = over.id ?? uid();
  return {
    id,
    title: 'Pay rent',
    description: '',
    category: '',
    due_at: '2030-01-22T03:30:00Z',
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

export function occSnap(
  seriesId: string,
  day: number,
  over: Partial<ApiOccurrence> = {},
): ApiOccurrence {
  const d = String(day).padStart(2, '0');
  return {
    occurrence_id: over.occurrence_id ?? uid(),
    series_id: seriesId,
    reminder_id: seriesId,
    recurring: true,
    original_start: `2030-01-${d}T09:00:00`,
    timezone: 'Asia/Kolkata',
    all_day: false,
    scheduled_at: `2030-01-${d}T03:30:00Z`,
    original_scheduled_at: `2030-01-${d}T03:30:00Z`,
    effective_at: `2030-01-${d}T03:30:00Z`,
    snoozed_until: null,
    is_snoozed: false,
    is_overridden: false,
    status: 'active',
    completed_at: null,
    overdue_at: `2030-01-${d}T03:30:00Z`,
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
