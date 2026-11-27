# Windows notifications: mechanism, startup/tray behaviour, and limits

## Mechanism (what the code actually does)

`apps/desktop/src-tauri/src/toast.rs` uses the WinRT API **`ToastNotifier.AddToSchedule(ScheduledToastNotification)`**.
A scheduled toast is handed to Windows with a delivery time; Windows (the notification platform) shows it at that time.
It is **not** a JavaScript timer and **not** an in-process thread, so it does not depend on LifeSync still running.

* **Identity.** The toast `Tag` is `occ:<occurrence id>` (the stable id from the backend: `uuid5(series:original_start)` for repeating reminders, the reminder id for one-time ones). `Group` is `lifesync`.
  Scheduling replaces any toast with the same tag first, so the same identity can never exist twice.
* **Reconciliation.** `notif_list` returns what Windows really holds; the shared TypeScript `Reconciler` diffs that against the plan built from SQLite (active occurrences whose effective time is in `(now, now+horizon]`, capped) and cancels/schedules the difference.
  SQLite's `notif_map` is only a report. The fingerprint (hash of time + text + sound) rides in the toast's `launch` URL, so a changed title or time is detected without trusting SQLite.
* **Window.** Default 14 days ahead, at most 60 toasts (settings: 3/7/14/30 days). Slides forward on startup, foreground, every sync, a 15-minute timer, and after resume from sleep.
* **Registration.** Unpackaged apps need an AppUserModelID to own toasts. The app writes `HKCU\Software\Classes\AppUserModelId\app.lifesync.desktop` (DisplayName "LifeSync"). The uninstaller does not remove this one harmless key.
* **Privacy mode** replaces title/notes with "LifeSync reminder" in the scheduled payload itself (nothing sensitive is stored in the Windows notification store). "Play sound" off sets `<audio silent="true"/>`.
* **Phase 5 variants.** Medication toasts have **Taken / Skip / Snooze** (never Complete) and record an immutable adherence event; advance warnings for meetings/birthdays (tag `occ:<uuid>+m15` / `+d7`) have no buttons. Dismissing a toast records nothing. Details: phase-5-features.md.
* **Buttons.** Tap, **Snooze** (default 10 min; 5/10/15/30/60) and **Complete** use *protocol activation*: they launch `lifesync://action?...` / `lifesync://open?...`. The single-instance plugin forwards the URL to the running app (or Windows starts LifeSync).
  The URL is validated strictly (UUIDs, exact action names, length) before anything happens; anything else is ignored. A **dismissed toast never completes anything.**
  Snooze/Complete go through the same durable outbox as the UI (operation written to SQLite first, then "queued/applied" shown) with a deterministic operation id from `<occurrence>|<action>|<scheduled time>`, so a double click or replay creates exactly one operation.
  Snooze acts on that one occurrence; for a repeating reminder it is a per-occurrence override, never a change to the series.

## What Windows does and does not guarantee

| Situation | Behaviour |
|---|---|
| Window closed, app still in the tray | Works. Live updates and sync keep running. |
| App fully exited (tray "Quit", or crashed) | **Already scheduled toasts still appear** (OS-owned) **[to be confirmed on a real install, see windows-testing.md]**. New changes from other devices are NOT picked up until LifeSync runs again, and clicking a button starts LifeSync. |
| Windows user signed out | No notifications for that user; they resume at next sign-in (toasts whose time passed while signed out may be shown late or dropped by Windows). With "Start at login" on, LifeSync restarts and reconciles. |
| PC asleep / hibernating | **Notifications do not wake the PC.** After resume Windows may show or drop missed toasts; LifeSync detects the resume (timer gap) and reconciles. |
| PC shut down | Nothing fires. After boot, scheduled toasts whose time passed are not guaranteed to appear. |
| Focus assist / Do Not Disturb | Toasts are suppressed or go straight to the Action Center. The settings screen shows `disabled_*` states but cannot see Focus assist. |
| Notifications disabled for LifeSync in Windows Settings | Reported ("Turned off"), nothing is scheduled; fixed by enabling in Settings, then re-checking. |
| Exact timing | Windows delivers "at about" the time. It is not a real-time guarantee and not an alarm clock. |
| Unpackaged vs MSIX | Unpackaged (NSIS/MSI) as shipped. Toast activation uses protocol URLs rather than a COM activator, so buttons always open the app; Windows cannot run our code silently for a closed app. |

## Startup, tray, exit (explicit and reversible)

* **Start LifeSync when I sign in** (settings toggle): `tauri-plugin-autostart` writes/removes `HKCU\...\Run`. Autostart launches with `--minimized` (stays in the tray). Off by default.
* **Closing the window**: default **quits the app**. The toggle "Closing the window keeps LifeSync running in the tray" is an explicit preference (persisted in SQLite, pushed to the shell at startup).
* **Tray menu**: Open LifeSync, Sync now, **Quit LifeSync** (fully exits). Left-click restores the window. Settings also has a Quit button. The app never hides itself without that preference or `--minimized` autostart, and there is always a tray icon with Quit.
* **Single instance**: a second launch (shortcut, toast button) focuses the existing window and hands over its `lifesync://` URL.
* **Graceful shutdown**: the runtime stops its realtime socket and timers; SQLite commits are per transaction so a forced kill loses nothing durable.

## Troubleshooting

| Symptom | Check |
|---|---|
| No toast at all | Settings -> Notifications shows "Turned off"? Enable LifeSync in Windows Settings -> System -> Notifications; turn off Focus assist. Use **Send test notification**. |
| Toasts show "PowerShell"/another name in `tauri dev` | The AppUserModelID key is created at startup; install the app (NSIS/MSI) for the proper name/icon. |
| Repeating reminder has no toasts | It must have been synced at least once (occurrences come from the server), and be inside the 14-day window. Sync status -> Sync now. |
| Button click does nothing | `lifesync://` must be registered (installer registers it; dev builds register at startup). Another app may have claimed the scheme. |
| Toasts missed after sleep | Expected; see table above. Open LifeSync: it reconciles on resume. |
