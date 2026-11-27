import type { NotificationPort, PermissionState } from '@/notifications/port';
import { CHANNEL_SILENT, type DesiredNotification, type ScheduledInfo } from '@/notifications/planner';
import { findSound } from '@/domain/alarmSounds';
import { buildUrl, fingerprintFromLaunch } from '~/notifications/activation';
import type { Invoke } from './tauriDb';

export interface ToastStatus {
  supported: boolean;
  aumid: string;
  setting: string;
}
interface Scheduled {
  tag: string;
  fireAtMs: number;
  launch: string;
}

/**
 * NotificationPort backed by Windows scheduled toasts (Rust `notif_*` commands, WinRT
 * ScheduledToastNotification). Scheduled toasts are owned by Windows, not by this process.
 */
export class WindowsToastPort implements NotificationPort {
  constructor(private call: Invoke) {}

  status(): Promise<ToastStatus> {
    return this.call<ToastStatus>('notif_status');
  }

  async getPermission(): Promise<PermissionState> {
    const s = await this.status();
    if (!s.supported) return { status: 'denied', canAskAgain: false };
    // Windows has no runtime prompt: notifications are on unless the user/policy disabled them.
    return s.setting === 'enabled'
      ? { status: 'granted', canAskAgain: false }
      : { status: 'denied', canAskAgain: false };
  }

  requestPermission(): Promise<PermissionState> {
    return this.getPermission(); // nothing to request on Windows; the user changes it in Settings
  }

  async ensureChannels(): Promise<void> {
    /* Windows toasts have no channels */
  }

  async listScheduled(): Promise<ScheduledInfo[]> {
    const list = await this.call<Scheduled[]>('notif_list');
    return list.map((s) => ({ identifier: s.tag, fingerprint: fingerprintFromLaunch(s.launch) }));
  }

  async schedule(n: DesiredNotification): Promise<void> {
    const isAlarm = n.kind === 'alarm';
    const soundItem = n.soundId ? findSound(n.soundId) : undefined;
    const audioSrc = isAlarm && n.channelId !== CHANNEL_SILENT
      ? (soundItem?.windowsAudioSrc ?? 'ms-winsoundevent:Notification.Looping.Alarm')
      : undefined;

    await this.call('notif_schedule', {
      req: {
        tag: n.identifier,
        fireAtMs: n.fireAt,
        title: n.title,
        body: n.body,
        launch: buildUrl(n, 'open'),
        actions:
          n.actions === 'info'
            ? [] // advance warnings: clicking opens LifeSync, there is nothing to complete yet
            : n.actions === 'medication'
              ? [
                  { label: 'Taken', url: buildUrl(n, 'taken') },
                  { label: 'Skip', url: buildUrl(n, 'skip') },
                  { label: 'Snooze', url: buildUrl(n, 'snooze') },
                ]
              : [
                  { label: 'Snooze', url: buildUrl(n, 'snooze') },
                  { label: 'Complete', url: buildUrl(n, 'complete') },
                ],
        silent: n.channelId === CHANNEL_SILENT,
        scenario: isAlarm ? 'alarm' : 'reminder',
        audioSrc,
        audioLoop: isAlarm,
      },
    });
  }

  async cancel(identifier: string): Promise<void> {
    await this.call('notif_cancel', { tag: identifier });
  }
}
