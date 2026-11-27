import Constants from 'expo-constants';
import * as IntentLauncher from 'expo-intent-launcher';
import { Linking, Platform } from 'react-native';

const pkg = () => Constants.expoConfig?.android?.package ?? 'app.lifesync.mobile';

async function launch(action: string, extra?: Record<string, string>): Promise<void> {
  if (Platform.OS !== 'android') {
    await Linking.openSettings();
    return;
  }
  try {
    await IntentLauncher.startActivityAsync(action, { extra });
  } catch {
    await Linking.openSettings(); // older/odd ROMs without the specific screen
  }
}

/** System notification settings for this app (lets the user re-enable after "Don't allow"). */
export function openAppNotificationSettings(): Promise<void> {
  return launch('android.settings.APP_NOTIFICATION_SETTINGS', {
    'android.provider.extra.APP_PACKAGE': pkg(),
  });
}

/** System settings of one channel (sound/importance can only be changed there after creation). */
export function openChannelSettings(channelId: string): Promise<void> {
  return launch('android.settings.CHANNEL_NOTIFICATION_SETTINGS', {
    'android.provider.extra.APP_PACKAGE': pkg(),
    'android.provider.extra.CHANNEL_ID': channelId,
  });
}

export function openAppSettings(): Promise<void> {
  return Linking.openSettings();
}
