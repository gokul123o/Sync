# Mobile testing: what is automated, what is not

## Automated (all run in this repository)

From `apps/mobile`:

```bash
npm run typecheck       # tsc --noEmit (strict)
npm run lint            # eslint --max-warnings=0
npx prettier --check .
npm test                # unit/integration, real SQLite (node:sqlite) behind the app's Db interface: 99 tests
npm run test:e2e        # same code against the REAL Django backend (starts it automatically): 24 tests
```

`test:e2e` needs Python with `backend/requirements-dev.txt` (repo `.venv` is found automatically; otherwise `LIFESYNC_PYTHON=/path/to/python`). It runs `manage.py migrate` on a temp SQLite file and starts `runserver` on 127.0.0.1:8765 with `config.settings_test`
(set `LIFESYNC_E2E_URL=http://host:port` to target a server you started yourself).

| Area | Where | Covered |
|---|---|---|
| Auth/API | `auth.test.ts`, e2e | login, registration, invalid credentials, device registration/fallback, refresh rotation + single-flight, refresh failure vs offline, expiry -> SessionExpiredError, logout, timeouts, Retry-After, non-JSON errors, 5xx/429 classification |
| Storage/migrations | `domain.test.ts`, `outbox.test.ts` | migrations (fresh, idempotent, future refused, failing one rolls back, upgrade keeps pending ops), restart persistence (file DB reopened), optimistic local state over server snapshots, hidden/restored deletes, paging 1,500 rows |
| Outbox | `outbox.test.ts`, `engine.test.ts`, e2e | durable before "queued", merge/chain, frozen op ids on retry, bounded backoff, Retry-After floor, conflict/rejected visibility, keep-mine reissue, discard, no silent loss, rollback with local change |
| Sync | `engine.test.ts`, e2e | offline create -> reconnect, retry with identical idempotency key, lost-response exactly-once, conflicts (server wins locally), disjoint auto-merge, paging + ack, tombstones, cursor_expired recovery, revoked device, expired session leaves queue intact, occurrence feed cache |
| Notification planning/reconcile | `notifications.test.ts`, e2e | schedule, reschedule (replace), cancel, idempotent re-runs (no extra OS calls), concurrent requests, recurring occurrences, skip/complete/snooze one occurrence, changed rule, permission denied then granted, failing scheduler, stale metadata both ways, foreign notifications untouched, horizon/cap/sliding, privacy, overdue not re-notified, offline pending changes folded in |
| Notification actions | `response.test.ts` | tap opens correct reminder/occurrence, snooze/complete target exact occurrence (never the series), duplicate delivery -> one operation, dismiss does nothing, malformed/forged/stale payloads ignored, offline durability |
| Cross-device | e2e (two simulated devices, real backend) | create/edit/reschedule/complete/reopen/delete on one device reflected + notifications reconciled on the other; series rule change; series delete; occurrence skip/snooze/complete across devices; offline completion uploaded later |
| Form logic | included in e2e/domain | DST gap/ambiguity conversion matches the backend policy |

The backend suite (`backend/`, 303 tests on SQLite, 315 on PostgreSQL) must stay green; Phase 3 added one backend regression test (sub-second `due_at`) and an additive `overdue_at` field.

## NOT automated / NOT verified in this phase (no physical device or Android SDK was available)

These were **not run**; do not treat them as passing:

1. A **release** APK/AAB and EAS cloud builds. (A local **debug APK build succeeded**: `gradlew assembleDebug -PreactNativeArchitectures=arm64-v8a`, BUILD SUCCESSFUL in 13m23s, 46.7 MB, arm64-v8a only; the Kotlin `exact-alarm` module compiled and is in the dex; manifest contains POST_NOTIFICATIONS, RECEIVE_BOOT_COMPLETED, SCHEDULE_EXACT_ALARM and the expo-notifications BOOT_COMPLETED receivers. The debug variant additionally merges SYSTEM_ALERT_WINDOW and cleartext HTTP for the dev menu; release builds do not.)
2. **Real notification delivery** (scheduled fire, sound/vibration, channels, lock-screen privacy).
3. **Notification action buttons** (snooze/complete) and tap-to-open from a killed/background/foreground app.
4. **Reboot recovery**, Doze/battery-saver behaviour, force-stop behaviour, OEM battery managers.
5. Runtime permission dialogs on Android 13+/14+, exact-alarm grant flow, system settings deep links.
6. The WorkManager periodic job (`expo-background-task`).
7. UI rendering/accessibility on a device (screens are type-checked and logic-tested; no component/screenshot tests were run).

### On-device checklist (run on a physical Android 13/14 phone with a dev build)

```
1  Install dev build, sign in. Create reminder due in 2 min -> notification at ~2 min (screen off, app swiped away).
2  Notification settings: permission Allowed, exact alarms state shown; toggle exact alarms; Send test notification (5 s).
3  Tap body -> opens correct reminder. Tap Snooze -> toast, notification re-fires in 10 min; tap Complete -> reminder completed, no further alerts.
4  Swipe a notification away -> reminder stays active (not completed).
5  Daily repeating reminder: tomorrow+ occurrences get alerts; Skip one -> only that one is gone; Snooze one -> only that time changes.
6  Airplane mode: create/complete/snooze; Sync status shows "waiting"; disable airplane -> queue empties, other device sees changes.
7  Edit on a second device while phone is online -> phone alert time updates within a sync round.
8  Reboot the phone (do NOT open the app) -> do alerts still fire? (expected yes via boot receiver); then Force stop -> alerts stop until the app is opened (expected).
9  Revoke notification permission in system settings -> dashboard banner appears on next foreground; re-enable -> alerts return.
10 Change device time zone and clock -> open app -> schedule reconciles; reminder instants unchanged (they use the reminder's own zone).
11 Privacy mode on -> lock-screen shows generic text; off -> real text.
12 Battery saver / Doze (adb shell dumpsys deviceidle force-idle) with exact alarms allowed vs not: compare delivery delay.
```
Record results here when done; until then Phase 3's device-level acceptance criteria are unverified.
