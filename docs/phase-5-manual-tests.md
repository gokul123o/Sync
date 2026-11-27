# Phase 5 manual test checklist

Everything here is **not yet executed** unless a result is written next to it. Fill in the "Result" column when
you run a check; do not mark anything passed without actually doing it. Use two devices signed in to the same
account (a phone and a Windows PC) against a running backend.

Legend: A = Android, W = Windows, X = both.

## Setup
1. Start the backend (`docker compose up`, or see local-development.md). Sign in on both devices.
2. Allow notifications on both. A: Settings > Notifications (check exact-alarm status). W: Windows Settings > System > Notifications is ON and Focus assist/Do Not Disturb is OFF; LifeSync > Notifications shows "granted".

## Birthdays
| # | Step | Expected | Result |
|---|---|---|---|
| B1 | A: add birthday (name, month/day, year optional, time, 1 and 7 days before) | Appears in A list "In N days"; appears on W after sync | |
| B2 | Feb 29 birthday with no year | Observed Feb 28 in a common year, Feb 29 in a leap year; list shows the right date | |
| B3 | Edit time / remove an advance reminder | Old notifications disappear, new fire at the new times; no duplicates | |
| B4 | Disable, then delete on W | Nothing fires on either device; stays deleted on A | |
| B5 | Airplane mode on A, create and edit a birthday, reconnect | Appears on W; no duplicate | |

## Meetings
| # | Step | Expected | Result |
|---|---|---|---|
| M1 | W: add a meeting 20 min ahead with 15 and 5 min reminders, link, location | Two advance notifications + the start notification on each device; no buttons on advance ones | |
| M2 | Tap "Open link" (A and W) | Opens the default browser; link shown as typed | |
| M3 | Enter `javascript:alert(1)`, `http://x`, `file:///C:/x` as the link | Rejected in the form with a message | |
| M4 | Cancel the meeting on A | All its notifications vanish on both; the meeting stays listed as Cancelled | |
| M5 | Edit the meeting on both devices offline, reconnect | One conflict shown in Sync; neither edit lost silently | |

## Daily alerts
| # | Step | Expected | Result |
|---|---|---|---|
| D1 | Alert Mon-Fri 09:30 for Windows only | Fires on W only; none on A | |
| D2 | Switch it to both devices | Fires on both after sync | |
| D3 | Disable | No more notifications; schedule kept | |
| D4 | Change the device time zone | Alert still fires at its configured zone's wall-clock time (by design) | |

## Alarms
| # | Step | Expected | Result |
|---|---|---|---|
| L1 | Repeating alarm, snooze one ring (notification Snooze) | Only that ring moves; the next day rings at the original time | |
| L2 | A: reboot the phone before an alarm | After reboot and opening LifeSync, it is re-scheduled; note whether it rang while closed | |
| L3 | W: quit LifeSync (tray Quit), wait for an alarm | Toast appears (Windows-owned); note result honestly | |
| L4 | W: put the PC to sleep over an alarm time, wake it | It does NOT wake the PC; after waking, the Missed alarms list shows it | |
| L5 | A: battery saver / Doze / manufacturer battery restrictions on | Document whether delivery is delayed | |

## Medication
| # | Step | Expected | Result |
|---|---|---|---|
| R1 | Add a medication with two times and an end date | Two notifications per day until the end date; none after | |
| R2 | Notification buttons | Taken / Skip / Snooze (no Complete) | |
| R3 | Tap Taken on A | Dose done on A; history on W shows Taken once after sync | |
| R4 | Swipe/dismiss a medication notification | Nothing recorded; dose still pending, later shows Missed | |
| R5 | Ignore a dose past "missed after" | History shows Missed; you can still tap Taken late (both facts kept) | |
| R6 | Edit the schedule (rename, change time), then delete it | History keeps the old name and every event | |
| R7 | Enable "Hide name and notes" | Lock screen/notification text is generic "LifeSync reminder" | |
| R8 | Record Taken on both devices offline, reconnect | One Taken event in history | |

## W (Windows only)
| # | Step | Expected | Result |
|---|---|---|---|
| W1 | Install the NSIS package; start LifeSync | Installs per-user; app starts; `lifesync://` registered | |
| W2 | Send test notification (Notifications page) | A toast appears; click opens LifeSync | |
| W3 | Tray, close-to-tray, Quit, start at login | As documented in windows-app.md | |
| W4 | Uninstall | App, shortcuts and the autostart entry removed (AppUserModelID key remains by design) | |

## Android only
| # | Step | Expected | Result |
|---|---|---|---|
| A1 | Revoke notification permission in system settings, return to the app | Banner explains; nothing scheduled; granting re-schedules | |
| A2 | Alarm sound off / vibrate on | Uses the matching channel | |
| A3 | Android 12/13/14: exact-alarm permission denied | App states that timing is approximate | |

## Cross-checks
| # | Step | Expected | Result |
|---|---|---|---|
| X1 | Sign in as a different user on the same device | No data of the first user is visible; its notifications are cancelled | |
| X2 | Backend stopped, then restarted | Offline changes queue and sync with no duplicates | |
| X3 | Token expiry (wait or revoke the device) | Clear sign-in prompt; local data and queue kept | |
