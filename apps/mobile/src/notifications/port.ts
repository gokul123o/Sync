import type { DesiredNotification, ScheduledInfo } from './planner';

export type PermissionStatus = 'granted' | 'denied' | 'undetermined';

export interface PermissionState {
  status: PermissionStatus;
  /** false once the user chose "don't allow" twice: only system settings can enable notifications. */
  canAskAgain: boolean;
}

/**
 * The OS boundary. The reconciler talks only to this interface, so scheduling logic is
 * fully testable with a fake and the expo-notifications dependency stays in expoPort.ts.
 */
export interface NotificationPort {
  getPermission(): Promise<PermissionState>;
  requestPermission(): Promise<PermissionState>;
  ensureChannels(): Promise<void>;
  /** What the OS really has scheduled (source of truth for diffing). */
  listScheduled(): Promise<ScheduledInfo[]>;
  /** Idempotent by `identifier`: scheduling an existing identifier replaces it. */
  schedule(n: DesiredNotification): Promise<void>;
  cancel(identifier: string): Promise<void>;
}
