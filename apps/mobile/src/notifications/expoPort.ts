import * as Notifications from 'expo-notifications';
import { Platform } from 'react-native';
import type { NotificationPort, PermissionState } from './port';
import {
  ACTION_CATEGORY,
  ACTION_CATEGORY_INFO,
  ACTION_CATEGORY_MEDICATION,
  ACTION_COMPLETE,
  ACTION_SKIP,
  ACTION_SNOOZE,
  ACTION_TAKEN,
  CHANNEL_SILENT,
  CHANNEL_SOUND,
  CHANNEL_SOUND_ONLY,
  CHANNEL_VIBRATE_ONLY,
  type DesiredNotification,
  type NotificationPayload,
  type ScheduledInfo,
} from './planner';

function toState(p: Notifications.NotificationPermissionsStatus): PermissionState {
  return {
    status: p.granted
      ? 'granted'
      : p.status === Notifications.PermissionStatus.UNDETERMINED
        ? 'undetermined'
        : 'denied',
    canAskAgain: p.canAskAgain,
  };
}

export class ExpoNotificationPort implements NotificationPort {
  async getPermission(): Promise<PermissionState> {
    return toState(await Notifications.getPermissionsAsync());
  }

  async requestPermission(): Promise<PermissionState> {
    return toState(await Notifications.requestPermissionsAsync());
  }

  /**
   * Android channels are immutable after creation (importance/sound can only be changed by the user
   * in system settings), so the "sound" preference selects between two channels.
   */
  async ensureChannels(): Promise<void> {
    if (Platform.OS === 'android') {
      await Notifications.setNotificationChannelAsync(CHANNEL_SOUND, {
        name: 'Reminders',
        description: 'Reminder alerts with sound and vibration',
        importance: Notifications.AndroidImportance.HIGH,
        sound: 'default',
        vibrationPattern: [0, 250, 250, 250],
        lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
      });
      await Notifications.setNotificationChannelAsync(CHANNEL_SOUND_ONLY, {
        name: 'Reminders (sound only)',
        description: 'Alerts with sound but no vibration',
        importance: Notifications.AndroidImportance.HIGH,
        sound: 'default',
        vibrationPattern: null,
        lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
      });
      await Notifications.setNotificationChannelAsync(CHANNEL_VIBRATE_ONLY, {
        name: 'Reminders (vibrate only)',
        description: 'Alerts that vibrate without sound',
        importance: Notifications.AndroidImportance.HIGH,
        sound: null,
        vibrationPattern: [0, 250, 250, 250],
        lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
      });
      await Notifications.setNotificationChannelAsync(CHANNEL_SILENT, {
        name: 'Reminders (silent)',
        description: 'Reminder alerts without sound',
        importance: Notifications.AndroidImportance.DEFAULT,
        sound: null,
        vibrationPattern: null,
        lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
      });
    }
    await Notifications.setNotificationCategoryAsync(ACTION_CATEGORY, [
      // Actions open the app: this is the only way to guarantee our JS handler runs on every Android version
      // (see docs/android-notifications.md). Dismissing never completes anything.
      { identifier: ACTION_SNOOZE, buttonTitle: 'Snooze', options: { opensAppToForeground: true } },
      {
        identifier: ACTION_COMPLETE,
        buttonTitle: 'Complete',
        options: { opensAppToForeground: true },
      },
    ]);
    // Medication: explicit Taken / Skip / Snooze. There is deliberately no action that means
    // "dismissed"; swiping the notification away records nothing.
    await Notifications.setNotificationCategoryAsync(ACTION_CATEGORY_MEDICATION, [
      { identifier: ACTION_TAKEN, buttonTitle: 'Taken', options: { opensAppToForeground: true } },
      { identifier: ACTION_SKIP, buttonTitle: 'Skip', options: { opensAppToForeground: true } },
      { identifier: ACTION_SNOOZE, buttonTitle: 'Snooze', options: { opensAppToForeground: true } },
    ]);
    // Advance warnings (meetings, birthdays): informational, tapping opens the app.
    // Android rejects a category with no actions; without it the warning just shows no buttons,
    // which is the intended behavior, so the rejection is expected and ignored.
    await Notifications.setNotificationCategoryAsync(ACTION_CATEGORY_INFO, []).catch(
      () => undefined,
    );
  }

  async listScheduled(): Promise<ScheduledInfo[]> {
    const all = await Notifications.getAllScheduledNotificationsAsync();
    return all.map((n) => ({
      identifier: n.identifier,
      fingerprint: (n.content.data as Partial<NotificationPayload> | undefined)?.fp ?? null,
    }));
  }

  async schedule(n: DesiredNotification): Promise<void> {
    if (Platform.OS === 'android' && n.kind === 'alarm' && n.channelId.startsWith('alarm-')) {
      const isVibrate = n.channelId.endsWith('-vib');
      await Notifications.setNotificationChannelAsync(n.channelId, {
        name: `Alarm (${n.soundName || 'Default'})`,
        description: 'Alarm ring and vibration',
        importance: Notifications.AndroidImportance.MAX,
        sound: n.soundUri && n.soundUri.length > 0 ? n.soundUri : 'default',
        audioAttributes: {
          usage: Notifications.AndroidAudioUsage.ALARM,
          contentType: Notifications.AndroidAudioContentType.SONIFICATION,
        },
        bypassDnd: true,
        vibrationPattern: isVibrate ? [0, 500, 250, 500, 250, 500] : null,
        lockscreenVisibility: Notifications.AndroidNotificationVisibility.PUBLIC,
      }).catch(() => undefined);
    }

    await Notifications.scheduleNotificationAsync({
      identifier: n.identifier,
      content: {
        title: n.title,
        body: n.body,
        data: n.data as unknown as Record<string, unknown>,
        categoryIdentifier:
          n.actions === 'medication'
            ? ACTION_CATEGORY_MEDICATION
            : n.actions === 'info'
              ? ACTION_CATEGORY_INFO
              : ACTION_CATEGORY,
        sound:
          n.channelId === CHANNEL_SOUND || n.channelId === CHANNEL_SOUND_ONLY
            ? 'default'
            : n.channelId.startsWith('alarm-')
              ? (n.soundUri || 'default')
              : false,
        priority:
          n.kind === 'alarm'
            ? Notifications.AndroidNotificationPriority.MAX
            : Notifications.AndroidNotificationPriority.HIGH,
      },
      trigger: {
        type: Notifications.SchedulableTriggerInputTypes.DATE,
        date: new Date(n.fireAt),
        channelId: n.channelId,
      },
    });
  }

  async cancel(identifier: string): Promise<void> {
    await Notifications.cancelScheduledNotificationAsync(identifier);
  }
}
