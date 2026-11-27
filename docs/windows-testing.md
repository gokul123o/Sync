# Windows testing: what is automated, what is real, what is not verified

Be careful with the word "tested". Three different things exist here.

## 1. Automated, no Windows features involved (fake OS)

`apps/desktop/tests/helpers/fakeTauri.ts` is an **in-process fake of the Rust commands** (SQLite via `node:sqlite`,
a Map for the credential store, a Map for scheduled toasts). It proves the TypeScript logic (storage adapter,
planner/reconciler, account isolation, activation URL parsing, action handling, restart recovery). It is **not**
evidence about Windows behaviour.

| Command (in `apps/desktop`) | Covers | Last result |
|---|---|---|
| `npm test` | storage, notifications/activation, runtime, Phase 5 toasts and actions | 51 passed |
| `npm run test:e2e` | a "phone" (platform android) and a "PC" (platform windows) through the **real Django backend**: auth, sync, conflicts, tombstones, recurrence, WebSocket wake-ups, Phase 5 kinds/adherence | 29 passed |
| `npm run typecheck`, `npm run lint`, `prettier --check`, `npm run build` | static + production frontend build | clean / built |

## 2. Automated, real Rust

`cargo test --lib` in `src-tauri`: SQLite command guards, credential-name allow-list, toast validation/XML
escaping, `lifesync://` and tag validation, the https link validator in `external.rs`. Result: 15 passed, 3 ignored.

The 3 ignored tests talk to the **real Windows notification platform** (`cargo test --lib -- --ignored --nocapture`):

| Test | What it proves | Result on the development PC |
|---|---|---|
| `os_cancel_removes_the_scheduled_toast` | `AddToSchedule` registers a toast with the OS and `RemoveFromSchedule` removes it | passes (verified against the real OS) |
| `os_immediate_toast_diagnostic` | reports `ToastNotifier.Setting` and the Action Center history count | runs; reports `NotificationSetting(2)` = `DisabledForUser` |
| `os_schedules_and_delivers` | a scheduled toast is **delivered** (appears in Action Center history) | **FAILS on this PC** (0 delivered) |

Reason for the failure: on this machine Windows reports `DisabledForUser` for **every** app identity (PowerShell,
Explorer and LifeSync alike), i.e. the notification platform is suppressed system-wide. A machine policy
`HKLM\SOFTWARE\Policies\Microsoft\Windows\Explorer\DisableNotificationCenter = 1` was found and removed by the
user; after sign-out/sign-in the setting still read `DisabledForUser`. The cause on this PC is therefore **not
fully identified** (Windows 11 build 10.0.26300, a Settings page policy `SettingsPageVisibility` is also present,
which suggests managed/hardened settings). **Toast delivery has not been verified on real hardware.**
Registration, replacement by tag, cancellation and removal at delivery time were verified. Do not treat
"the app shows notifications on Windows" as proven until `os_schedules_and_delivers` passes on a PC where
`ToastNotifier.Setting` is `Enabled`.

## 3. Not verified (needs a real, interactive Windows session)

* A toast actually appearing, and the Snooze/Complete/Taken/Skip buttons launching `lifesync://...` into the running app.
* `lifesync://` protocol registration by the installer and activation of an app that is not running.
* Installing and uninstalling the NSIS/MSI packages (registry cleanup, Start menu, uninstall of autostart).
* Start-at-login (`HKCU\...\Run`) and the `--minimized` launch.
* Tray icon, tray menu, close-to-tray and Quit.
* Behaviour on sleep/resume, sign-out, power-off, Focus assist.
* Windows 10 and non-English Windows.
* WebView2 runtime absent.

Use the checklist in [phase-5-manual-tests.md](phase-5-manual-tests.md) (section W) and record results there.

## Reproducing the build

```bash
cd apps/desktop && npm ci
set VITE_API_URL=http://127.0.0.1:8000
npm run tauri -- build        # NSIS + MSI in src-tauri/target/release/bundle/
```

Prerequisites: Node, Rust (MSVC toolchain), Visual Studio Build Tools with the Windows SDK, WebView2.
Installers are **unsigned** (SmartScreen will warn) and nothing has been published.
