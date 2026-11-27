# Android notifications: design, OS limits, and what is NOT guaranteed

Everything here describes `apps/mobile`. Items marked **[UNVERIFIED ON DEVICE]** were implemented and unit/integration tested with a fake OS layer,
but no physical Android device was available in this phase, so real delivery has not been observed. See [mobile-testing.md](mobile-testing.md) for the on-device checklist.

## 1. How reminders reach the user

```
SQLite (reminders + cached occurrences + pending operations)
   -> planNotifications()       pure: which occurrences SHOULD alert (active, effective time in (now, now+horizon], capped)
   -> Reconciler.diff           against what the OS reports (getAllScheduledNotificationsAsync), never against SQLite
   -> expo-notifications        scheduleNotificationAsync({identifier: "occ:<occurrenceId>", trigger: DATE})
   -> Android AlarmManager      owned by the OS; the app does NOT need to be running when the alarm fires
```

* **Identity.** The OS identifier is `occ:` + the backend occurrence id (`uuid5(series:original_start)` for repeating reminders, the reminder id for one-time ones).
  Scheduling an identifier that already exists *replaces* it, so re-running reconciliation can never create duplicates. `notif_map` in SQLite is only a *report* of what we believe is scheduled.
* **Occurrences come from the backend.** The app never expands recurrence rules. It caches the backend feed (`view=window` for 30 days, `overdue`, `completed`) and applies pulled overrides.
  Consequence: a repeating reminder **created or whose rule was edited while offline** gets no notifications until the next successful sync (its old notifications are removed, because they are no longer trustworthy).
  One-time reminders are fully offline-capable.
* **Bounded scheduling.** Default horizon **14 days**, maximum **60** simultaneous notifications (settings: 3/7/14/30 days). Reasons: AlarmManager and OEM schedulers degrade with hundreds of pending alarms, a daily
  series would otherwise need thousands, and the backend feed is bounded to 366 days anyway. The window slides forward on every reconciliation (app start/foreground, every sync, background task).
* **Snooze** is a per-occurrence override (`snoozed_until`), never a change to the series. The notification keeps the same identifier and moves to the snooze time.

## 2. Reconciliation triggers

| Trigger | Where |
|---|---|
| App start, return to foreground (also catches permission changes and device time-zone/clock changes) | `runtime.ts` `onForeground` |
| Any local change (create/edit/complete/reopen/snooze/reschedule/delete/skip) | `ReminderService` hook -> `afterLocalChange` |
| After every sync round (initial, incremental, retry, reconnect, background) including failed rounds | `SyncEngine.runOnce` |
| Settings change (sound, privacy, horizon) | notification settings screen |
| Permission granted/denied | settings screen + foreground |
| Notification action (snooze/complete) | `handleNotificationResponse` -> `ReminderService` |
| Periodic WorkManager job (every ~12 h, OS decides) | `background.ts` |
| Reboot | handled by the expo-notifications boot receiver (re-registers its stored alarms) **[UNVERIFIED ON DEVICE]**; our own re-check runs at next app start |

Calls coalesce: at most one reconciliation runs at a time plus one queued follow-up, so bursts never loop. Event listeners (`runtime.ts`) are registered once per JS runtime behind a module-level guard.

## 3. Notification content, privacy and actions

* Title = reminder title; body = description (140 chars) or "Due 9:00 AM". **Privacy mode** replaces them with "LifeSync reminder / Tap to view" *inside the scheduled payload*, so nothing sensitive is stored in the OS notification store or shown on the lock screen.
* Channels (Android 8+; created on every launch, idempotent): `reminders-sound` (HIGH, default sound, vibration) and `reminders-silent` (DEFAULT, no sound). Android makes channel importance/sound **immutable after creation**, so the "Play sound" switch selects a channel;
  fine-grained control is in system settings (button provided).
* Buttons: **Snooze** (default 10 min; 5/10/15/30/60) and **Complete**; tapping the body opens `/reminder/<id>?occ=<occurrenceId>`. **Dismissing/swiping never completes anything.**
* Payload `{v, occurrenceId, reminderId, seriesId, recurring, fireAt, fp}` is validated with zod before it is trusted; malformed/forged payloads are ignored and routes are built only from validated UUIDs.
* **Action buttons open the app** (`opensAppToForeground: true`). Decision: it is the only way to guarantee our JS handler runs on every Android version without a custom native receiver; background-only handling of action buttons in expo-notifications is not reliable when the process is dead.
  Trade-off: the app flashes to the foreground and shows a toast. **[UNVERIFIED ON DEVICE]**
* Idempotency: the outbox operation id is derived deterministically from `<notification instance>|<action>|<notification date>`, plus an `action_log` table. Double taps, cold-start replays and duplicate events create exactly one operation.
  The snooze target is computed once (absolute instant) and stored in the operation, so retries never drift.

## 4. Permissions and Android versions

| Permission | Why | Notes |
|---|---|---|
| `POST_NOTIFICATIONS` | Android 13+ (API 33) runtime permission to show any notification | Requested from the settings screen after an explanation. Below 13 it is granted at install. If the user chose "Don't allow" twice, Android will not show the dialog again: the app shows a banner and a button to the system notification settings. |
| `RECEIVE_BOOT_COMPLETED` | Re-register alarms after reboot | Used by the expo-notifications receiver. |
| `SCHEDULE_EXACT_ALARM` | On-time delivery in Doze (Android 12+) | **Optional, user-grantable** ("Alarms & reminders"). From Android 14 it is denied by default for newly installed apps. The app works without it (inexact delivery). |
| `VIBRATE` | Channel vibration | |
| `INTERNET` | API access | added by Expo |
| removed: `USE_EXACT_ALARM`, external storage, `SYSTEM_ALERT_WINDOW` | not needed / `USE_EXACT_ALARM` is reserved by Play policy for alarm-clock and calendar apps | `blockedPermissions` in `app.config.ts` |

### Exact alarms: what we do and why (verified in library source)
`expo-notifications` (v0.32) schedules with `AlarmManager.setExactAndAllowWhileIdle` **only if** `canScheduleExactAlarms()` is true (always true below Android 12), otherwise `setAndAllowWhileIdle` (inexact: may be deferred by minutes in Doze/battery saver).
We therefore request `SCHEDULE_EXACT_ALARM` (appropriate for a reminders app) but never *require* it. A tiny local native module (`modules/exact-alarm`, Kotlin, ~60 lines, schedules nothing) only **reads** `canScheduleExactAlarms()` / battery-optimization state and opens the matching system settings screens, because Expo has no JS API for them.
The settings screen shows "Exact alarms allowed / Approximate timing" and a button when it is off. If the module is absent (Expo Go) the UI says the state is unknown. The native module is **compiled by Gradle only in a dev/APK build; it has not been compiled in this phase** (no Android SDK available).
Play Store note: apps using `SCHEDULE_EXACT_ALARM` must justify it in the Data safety/permissions declaration; reminders are an accepted use.

## 5. What Android will NOT let us guarantee

* **Not exact to the second, not guaranteed.** Even with exact alarms Doze maintenance windows, OEM task killers and OS bugs can delay or drop notifications. We promise best-effort delivery at the scheduled minute when exact alarms are allowed, and "within a few minutes" otherwise.
* **Force stop.** After *Settings -> Force stop* Android cancels all of the app's alarms and blocks its receivers until the user opens the app again. Nothing can fix this; the next launch (or background task, which also needs a launch) reschedules everything. Reconciliation treats the OS as truth, so lost alarms are detected and re-created at that point.
* **Revoked permission / disabled channel / Do Not Disturb.** Alarms fire but nothing is shown. The permission state is checked on every reconciliation and surfaced as a banner on the dashboard and in the notification settings; per-channel disabling is only visible to the user in system settings.
* **Manufacturer battery managers** (Xiaomi MIUI/HyperOS, Huawei, Oppo/Realme/OnePlus ColorOS/OxygenOS, Vivo, Samsung "sleeping apps"): can kill the app and clear alarms or block boot receivers without a force-stop. We cannot detect it reliably; the settings screen shows the battery-optimization status and a shortcut, and troubleshooting below lists the usual switches (see dontkillmyapp.com).
* **Reboot.** Alarms are wiped by a reboot; the expo-notifications boot receiver re-registers the alarms it stored **[UNVERIFIED ON DEVICE]**. On devices that block boot receivers for non-launched apps the alarms return only after the next app launch.
* **Time-zone / clock changes.** Reminder fire times are absolute instants resolved by the backend from each reminder's own IANA zone (docs/recurrence-and-timezones.md), so changing the *device* zone does not move them (it only changes how times are displayed). We reconcile on foreground to catch clock jumps.
* **Background work.** `expo-background-task` (WorkManager) runs roughly every 12 h at the OS's discretion, only a safety net for horizon advancement and syncing. Reminders do not depend on it and the app does not run continuously.

## 6. Troubleshooting

| Symptom | Check |
|---|---|
| Nothing ever appears | Settings -> Notifications: permission "Allowed"? Android system settings: app notifications on, channel "Reminders" not silenced, Do Not Disturb off. Use **Send test notification**. |
| Delayed by minutes | "Exact timing" shows "Approximate": tap **Allow exact alarms**. Battery optimization: set the app to "Unrestricted". |
| Stopped after reboot / force stop | Open the app once; it reschedules. On Xiaomi/Huawei/Oppo/Vivo enable "autostart" and disable battery restriction for LifeSync. |
| Repeating reminder has no alerts | It must be synced at least once (occurrences come from the server) and be inside the horizon; open Sync status and **Sync now**. |
| "Scheduled notifications: 0" but reminders exist | Reminders are overdue/completed/outside the horizon, or permission is blocked: see the "Scheduling problem" line. |
| Duplicate alerts | Should be impossible (deterministic identifiers); if seen, capture Settings -> Notifications -> Status and file a bug. |
