# Android app architecture (`apps/mobile`)

Expo SDK 54 (React Native 0.81, React 19.1, New Architecture), TypeScript strict, Expo Router, TanStack Query 5, Zustand 5, React Hook Form + Zod, `expo-sqlite`, `expo-secure-store`, `expo-notifications`,
`expo-background-task`. All versions are pinned by `expo install` for SDK 54 (`npx expo install --check` is clean). One local native module: `modules/exact-alarm`.

Why SDK 54 and not the newest SDK on npm: it is the stable line the toolchain was verified against; upgrading the whole stack was not needed.

## Layers

```
app/                     Expo Router screens (UI only)
src/hooks/data.ts        TanStack Query hooks: every query reads SQLite; any local change invalidates them (events.ts)
src/services.ts          lazily-built singletons: db, session, http, engine, reconciler, reminders, port
src/domain/              pure logic: model, ops (optimistic apply), reminderService (all mutations), reminderForm, time
src/db/                  Db interface, expo-sqlite adapter, versioned migrations, repo (all SQL)
src/sync/                outbox (durable queue) + engine (push/pull/occurrence cache)
src/notifications/       planner (pure) + reconciler + port (OS boundary) + expoPort + response (taps/actions)
src/auth/, src/api/      Session (token refresh, SecureStore), typed http client + error classes
src/runtime.ts           one-time listeners: notification responses, AppState, NetInfo, background task
```

The UI never calls the network. **SQLite is the source of truth for the UI**; the network only feeds SQLite through the sync engine (TanStack Query is used for cache/refetch/loading states over those local reads, and `useInfiniteQuery` paging for large lists).

## Local storage (SQLite, schema v1, `PRAGMA user_version`)

| Table | Purpose |
|---|---|
| `reminders` | Effective local view of each reminder = last server snapshot (`server_json`) + this device's pending operations. `local_only` = never confirmed, `deleted_local` = pending delete (hidden, restorable if the delete is rejected). |
| `occurrences` | Cached recurring occurrences from the backend feed (id, local start, scheduled/effective/overdue instants, status, override revision) + pending ops applied. One-time reminders are projected from `reminders`. |
| `outbox` | Pending operations: `op_id` (= idempotency key), entity, type, `base_revision`, `depends_on`, patch, `state` (pending/blocked/conflict/rejected), `attempts`, `next_attempt_at`, last error, conflict details. |
| `notif_map` | Report of the notifications we believe are scheduled (occurrence, OS id, fire time, reminder revision, fingerprint, status). Rebuilt each reconciliation; the OS list is the truth. |
| `action_log` | Dedupe of notification action events. |
| `kv` | Sync cursor, device/user ids, last sync/reconcile times, last errors, settings JSON, flags (`occ_refresh_needed`). |

Migrations are append-only, each runs in a transaction together with the `user_version` bump, a newer database than the app is refused, and the outbox is never rewritten destructively (tests cover rollback and upgrade-with-pending-ops).
Tokens are **only** in SecureStore (Keystore-backed); passwords are never stored; diagnostics/logs contain neither tokens nor reminder text.

## Offline queue and sync (implements docs/sync-protocol.md; nothing new on the wire)

* **Mutation path.** `ReminderService.*` runs ONE SQLite transaction: insert/merge the outbox op + optimistic local change. Only after commit are UI/notification/sync hooks fired, so "saved" always means durably queued.
* **Coalescing/chaining.** An unsent (attempts = 0) update is merged into the unsent update/create of the same entity. Anything after an already-attempted op is chained (`depends_on`); its base revision is filled in from the predecessor's server result. Attempted ops keep their op id forever.
* **Retries.** HTTP/network failures, 5xx and 429 keep every op, increment `attempts`, and schedule `next_attempt_at` = min(15 min, 5 s * 2^attempts) with jitter (Retry-After respected). Foreground retry timer + WorkManager + reconnect/foreground triggers.
  Idempotency keys are reused, so a response lost after the server applied a request cannot duplicate anything (e2e-tested).
* **Results per op:** `applied`/`already_applied` -> apply server snapshot, drop op, release dependents. `conflict` -> op stays visible (state `conflict`), the **server version is shown locally**, dependents are blocked; user chooses *Keep newer version* (discard) or *Keep my change*
  (re-issued with a **new** op id on the server revision). `rejected` -> stays visible with the server's reason, optimistic change rolled back; user can discard. Request-level 4xx are surfaced the same way. Nothing is ever dropped silently.
* **Pull.** `GET /sync/pull` pages applied in one transaction with the cursor, then `ack`. `410 cursor_expired` / `400 invalid_cursor` -> mirror reset and full resync from 0 with the outbox intact; local-only reminders are rebuilt from their pending create ops.
* **Occurrence cache.** After a round the engine refreshes the backend feed when flagged (series rule/start changed on any device), when stale (6 h) or on first run. Pulled occurrence overrides update the cache immediately.
* **Session.** `Session.refreshAccessToken` is single-flight (refresh tokens rotate). Offline/5xx during refresh keeps the session; an explicit rejection clears SecureStore, fires `onExpired` and the UI returns to sign-in. Pending ops stay in SQLite and resume after re-login by the same user; a different user triggers a wipe (`adoptUser`).

## Screens (all wired; no placeholders)

Login/Register (validation, server errors, device registration) - Dashboard (overdue + next 7 days, quick complete/snooze/skip, offline/permission/sync-problem banners, pull-to-refresh) - All reminders (search, category chips, paging) - Completed - Reminder details (complete/reopen, snooze sheet, edit/reschedule,
delete with confirmation, per-occurrence actions for series, "waiting to sync"/conflict banners) - Create/Edit (title, notes, category, date/time pickers, time zone, all-day, priority, repeat presets/weekdays/interval/end/custom RRULE, DST-aware conversion, patch-only updates) -
Notification settings (permission flow, exact-alarm and battery status, sound, privacy, snooze length, horizon, diagnostics, reconcile now, test notification) - Sync status (queue, retry, conflict resolution) - Settings (account, sign out, device info, erase local data).

Known UI limits: editing a *single* occurrence's title/time is supported by the data layer and backend but has no screen (complete/skip/reopen/snooze per occurrence do); "this and future" edits do not exist in the backend; no theme switch beyond following the system; Android only.

## Native Android surface (kept minimal)

`app.config.ts` permissions/plugins; `modules/exact-alarm` (Kotlin, read-only probe + two settings intents). No custom receivers, services or manifest edits beyond config plugins. `expo prebuild --platform android` completes and autolinking resolves `exact-alarm`, `expo-notifications`, `expo-background-task`, `expo-sqlite`.
