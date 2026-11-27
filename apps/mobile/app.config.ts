import type { ExpoConfig } from 'expo/config';

const config: ExpoConfig = {
  name: 'LifeSync',
  slug: 'lifesync',
  scheme: 'lifesync',
  version: '1.0.0',
  orientation: 'portrait',
  userInterfaceStyle: 'automatic',
  newArchEnabled: true,
  android: {
    package: 'app.lifesync.mobile',
    versionCode: 1,
    // Permissions are listed explicitly; see docs/android-notifications.md for why each exists.
    permissions: [
      'android.permission.POST_NOTIFICATIONS', // Android 13+ runtime permission to show notifications
      'android.permission.RECEIVE_BOOT_COMPLETED', // re-register alarms after reboot (expo-notifications receiver)
      'android.permission.SCHEDULE_EXACT_ALARM', // optional, user-grantable on 12+: on-time delivery in Doze
      'android.permission.VIBRATE',
      'android.permission.INTERNET',
      'android.permission.ACCESS_NETWORK_STATE',
      'android.permission.ACCESS_WIFI_STATE',
      'android.permission.FOREGROUND_SERVICE',
      'android.permission.FOREGROUND_SERVICE_DATA_SYNC',
    ],
    // Not needed by this app; keep the manifest minimal.
    blockedPermissions: [
      'android.permission.READ_EXTERNAL_STORAGE',
      'android.permission.WRITE_EXTERNAL_STORAGE',
      'android.permission.SYSTEM_ALERT_WINDOW',
      'android.permission.USE_EXACT_ALARM', // reserved by Play policy for alarm-clock/calendar apps
    ],
  },
  plugins: [
    'expo-router',
    'expo-secure-store',
    'expo-sqlite',
    'expo-background-task',
    [
      'expo-notifications',
      {
        color: '#2563eb',
      },
    ],
  ],
  experiments: { typedRoutes: false },
  extra: {
    // Compiled in at build time from EXPO_PUBLIC_API_URL (see .env.example). Not a secret.
    apiUrl: process.env.EXPO_PUBLIC_API_URL ?? '',
  },
};

export default config;
