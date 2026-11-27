# Windows desktop app architecture (`apps/desktop`)

Tauri 2 shell (Rust) + React 19 + TypeScript + Vite 6. All versions are pinned (`package-lock.json`, `src-tauri/Cargo.lock`).
No Tailwind: the UI is a small hand-written stylesheet with light/dark following the system.

## Shared core (no second sync system)

The platform-neutral logic is the same code the Android app uses and lives in `apps/mobile/src`:
API client + error classes, `Session` (token refresh), outbox, `SyncEngine`, repository/SQL, migrations, domain (reminder service, form helpers, time), planner, reconciler, notification-response handler, settings.
Desktop imports it through an alias (`@/` -> `../mobile/src`, desktop-only code uses `~/`; see `vite.config.ts` and `tsconfig.json`). Decision: moving it into a `packages/core` workspace is the cleaner end state, but would have required restructuring the verified Android build (Metro workspace config); that is a follow-up, not a Phase 4 requirement.

Desktop-only code (`apps/desktop/src`):

| File | Role |
|---|---|
| `platform/tauriDb.ts` | `Db` over the Rust `db_*` commands; async lock + BEGIN/COMMIT as plain statements |
| `platform/secureStore.ts` | `TokenStore` in Windows Credential Manager (`secret_*` commands, 4-name allow-list) |
| `platform/toastPort.ts` | `NotificationPort` over `notif_*` (Windows scheduled toasts) |
| `notifications/activation.ts` | build + strictly validate `lifesync://` URLs; map to the shared response handler |
| `realtime.ts` | WebSocket wake-up client (bounded backoff, never trusts frames as data) |
| `runtime.ts` | one-time listeners/timers: activation, tray, focus, online/offline, resume detection, realtime, polling |
| `services.ts` | composition root (`buildServices`) with everything platform-specific injected (hence testable) |
| `tauriApp.ts` | the only file that imports Tauri APIs for wiring |
| `pages/*`, `ui/*`, `hooks.ts` | screens; every query reads SQLite; any local change invalidates queries |

## Rust side (`src-tauri/src`)

| Module | Commands | Notes |
|---|---|---|
| `db.rs` | `db_exec`, `db_run`, `db_all` | one `rusqlite` (bundled SQLite) connection in `app_data_dir/lifesync.db`, WAL, FKs on; refuses `ATTACH`/`DETACH`/`load_extension`, caps SQL/params, plain value types only |
| `secrets.rs` | `secret_get/set/delete` | `keyring` crate -> Windows Credential Manager; names `access|refresh|user|device` only; values <= 2400 bytes; never logged |
| `toast.rs` | `notif_status/list/schedule/cancel/history_count` | WinRT scheduled toasts, strict validation of tag/URLs/text, XML-escaped |
| `external.rs` | `open_external` | https-only link validator (no credentials, no whitespace, <= 2000 chars) then `ShellExecuteW open`; 2 unit tests |
| `lib.rs` | `set_close_to_tray`, `show_main_window`, `quit_app` | tray, window events, single-instance, deep-link, autostart, http + websocket plugins |

### Security boundaries

* **CSP** (release): `default-src 'self'; script-src 'self'; connect-src ipc: http://ipc.localhost; object-src 'none'; frame-ancestors 'none'` - the page can only run its own bundled script and talk to Tauri IPC.
* **API traffic** goes through `tauri-plugin-http` (Rust), not the webview, so no CORS exposure, and its URL scope in `capabilities/default.json` allows only `http://127.0.0.1:*`, `http://localhost:*` and `https://*`. Add another plain-http host there if you must.
* **Capabilities** (`capabilities/default.json`) list exactly the window/event/autostart/deep-link/websocket/http permissions and the 15 app commands (declared in `build.rs`, so any other command is impossible). There is **no** filesystem, shell, opener-plugin, dialog or arbitrary process permission; the only way out of the app is `open_external`, which re-validates an https URL in Rust before calling `ShellExecute` (Phase 5 meeting links).
* WebSocket plugin: `allow-connect`/`allow-send` only; auth header is a bearer token, never in the URL. The plugin itself has no URL scope; the only caller is the bundled app. (Documented trade-off.)
* Secrets only in Credential Manager; tests dump every SQLite table to prove no token or password is stored there.
* `lifesync://` input is untrusted: strict parse (zod), UUIDs, exact action names, length caps, both in TypeScript and again in Rust before building toast XML.

## Local storage and sync

Same schema (v1) and protocol as Android: `reminders` (server snapshot + pending ops folded in), `occurrences` (backend feed cache), `outbox` (durable ops: op id = idempotency key, base revision, chaining, attempts, backoff, conflict/rejected state), `notif_map`, `action_log`, `kv` (cursor, user id, last sync/reconcile, settings).
Migrations are append-only, transactional and refuse a newer database. See docs/android-app.md for the full offline-queue rules; they are identical here. Desktop additions: realtime wake-ups (WebSocket `changes_available`/`hello` trigger a normal pull), a polling fallback (every minute while the socket is down, every 10 min while connected), sync on reconnect (`online` event), on focus, on resume-from-sleep, and from the tray.
Account isolation: signing in as a different user wipes the previous user's data and cancels its toasts (`adoptUser`); logout cancels toasts; "Erase local data" wipes everything.

## Screens

Sign in / Register - Dashboard (overdue + next 7 days, banners for offline/notifications off/revoked device/conflicts/sync error) - All reminders (search, `/` focuses search, category chips, paging) - Reminder details (complete/reopen, snooze menu, edit/reschedule, delete, per-occurrence actions for series) - New/Edit (date/time inputs, time zone, all-day, priority, repeat presets, weekdays, interval, end, custom RRULE, patch-only updates) - Completed - Sync status (queue, retry, conflict resolution) - Notifications (permission state, sound/privacy/snooze/horizon, startup + tray options, diagnostics, reconcile now, test toast) - Settings (account, sign out, erase data, quit).
Keyboard: Ctrl+N new reminder, `/` search, Esc cancels the form/menu, standard tab order, visible focus rings, labelled controls, `role=alert/status` for banners and toasts, skip link.

Known UI limits: editing a single occurrence's title/time has data-layer support but no screen (complete/skip/reopen/snooze per occurrence exist); no theme switch beyond following the system; Windows 10 1809+/11 only (WebView2).
