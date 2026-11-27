# LifeSync Android app

Expo (React Native + TypeScript) client for the LifeSync backend: offline-first reminders with local notifications. Architecture: [../../docs/android-app.md](../../docs/android-app.md) - OS limits and notification design:
[../../docs/android-notifications.md](../../docs/android-notifications.md) - tests and the on-device checklist: [../../docs/mobile-testing.md](../../docs/mobile-testing.md).

## Prerequisites

- Node 20+ (developed on 24) and npm.
- The backend running (repo root: `docker compose up --build`, see ../../docs/local-development.md).
- For a real app build: JDK 17, Android SDK (platform 36, build-tools, NDK as requested by Gradle) or an Expo/EAS account. **Expo Go cannot run this app** (it needs expo-notifications actions, a local native module and a background task): use a development build.

## Configure the API address (no secrets)

```bash
cp .env.example .env      # PowerShell: Copy-Item .env.example .env
```

`EXPO_PUBLIC_API_URL` is compiled into the bundle (never put secrets in it). Without the `/api/v1` suffix.

| Where the app runs          | Value                                                                                                                   |
| --------------------------- | ----------------------------------------------------------------------------------------------------------------------- |
| Android emulator -> your PC | `http://10.0.2.2:8000`                                                                                                  |
| Physical phone, same Wi-Fi  | `http://<PC LAN IP>:8000` (add the IP to the backend `DJANGO_ALLOWED_HOSTS`; the Windows firewall must allow port 8000) |
| Production                  | `https://api.your-domain` (release builds block cleartext http)                                                         |

## Run / build

```bash
npm install
npm run check                  # typecheck + lint + unit tests
npx expo prebuild --platform android   # optional: generates android/ (git-ignored); verified to succeed

# Local debug APK (verified): set ANDROID_HOME (SDK 36, build-tools 36.0.0, NDK 27.1.12297006, CMake 3.22.1), then
#   npx expo prebuild --platform android; cd android; gradlew assembleDebug -PreactNativeArchitectures=arm64-v8a
#   -> android/app/build/outputs/apk/debug/app-debug.apk (sideload with: adb install -r app-debug.apk)
# Development build on a connected device/emulator (needs the Android SDK):
npm run android                # = expo run:android
npm run dev-client             # then open the installed dev build and connect

# Cloud builds (needs an Expo account; log in with `npx eas login`):
npx eas build -p android --profile development   # installable APK with the dev client
npx eas build -p android --profile preview       # standalone APK
```

Signing keys, keystores and `.env` are git-ignored; do not commit them. EAS manages credentials for cloud builds. `EXPO_PUBLIC_API_URL` for EAS builds comes from `eas.json` / EAS environment variables (the `development` profile defaults to the emulator address).

## Tests and quality

```bash
npm test            # 99 unit/integration tests (real SQLite via node:sqlite)
npm run test:e2e    # 24 end-to-end tests against the real Django backend (auto-started; see docs/mobile-testing.md)
npm run typecheck && npm run lint && npx prettier --check .
```

## Android permissions (declared in app.config.ts)

`POST_NOTIFICATIONS` (runtime, Android 13+), `RECEIVE_BOOT_COMPLETED`, `SCHEDULE_EXACT_ALARM` (optional, user-grantable), `VIBRATE`, `INTERNET`. Rationale and limits: docs/android-notifications.md.

## Troubleshooting

| Problem                               | Fix                                                                                                                                                                  |
| ------------------------------------- | -------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| "Cannot reach the server"             | Check `EXPO_PUBLIC_API_URL` (emulator: 10.0.2.2, not localhost), the backend is running, same network/firewall, and **rebuild/restart Metro** after changing `.env`. |
| Login works but nothing syncs         | Settings -> Synchronization status shows the last error; "device revoked" means sign out and in again.                                                               |
| No notifications                      | docs/android-notifications.md section 6; use Notification settings -> Send test notification.                                                                        |
| `npm run test:e2e` cannot find Python | `LIFESYNC_PYTHON=/path/to/python` (3.13 with `backend/requirements-dev.txt`).                                                                                        |
| Metro cache oddities                  | `npx expo start -c`                                                                                                                                                  |
