# Phase 5: birthdays, meetings, daily alerts, alarms, medication

Status of every claim in this document is stated explicitly. "Automated" means a test in this repository ran
and passed (see [Test evidence](#test-evidence)); "not verified" means no test or device run covered it.

## 1. Design: one reminder system, five kinds

There is **no second reminder system, scheduler or sync engine**. A specialised reminder is an ordinary
`Reminder` row (same revisions, tombstones, idempotency, occurrence engine, offline outbox) with three new
fields, and medication history is one new append-only entity that travels through the *same* push/pull protocol.

| Field | Meaning |
|---|---|
| `kind` | `reminder` (default) / `birthday` / `meeting` / `daily_alert` / `alarm` / `medication`. **Immutable** after creation (the server refuses to change it). |
| `details` | Kind-specific object, validated strictly by the server (`backend/apps/reminders/kinds.py`). Unknown keys are rejected. A plain reminder must have `{}`. |
| `enabled` | `false` keeps the data but silences every notification (planner skips it). |

Everything else (title, description, `due_at`, `timezone`, `recurrence`) keeps its Phase 1/2 meaning.
Older clients that do not know the new fields keep working: the fields are optional on the wire and default
to `reminder` / `{}` / `true` in the clients.

Migration: `backend/apps/reminders/migrations/0003_phase5_kinds_adherence.py` (adds three columns with
defaults + the adherence table; no data rewritten, no destructive step). Local SQLite migration v2
(`apps/mobile/src/db/migrations.ts`) adds the same columns and an `adherence` table; v1 data and the outbox are
preserved (tested).

### Kind rules (server-validated, mirrored in the client forms)

| Kind | `details` | Schedule rules |
|---|---|---|
| birthday | `person_name` (1-100), `birth_date` (`YYYY-MM-DD`, or `--MM-DD` when the year is unknown), `advance_days` (0-5 unique ints, 1..60) | Must repeat `FREQ=YEARLY` (no COUNT/UNTIL/BYDAY, interval 1); first occurrence must fall on the birth month/day. (The clients create timed birthdays so a reminder time can be chosen.) |
| meeting | `location`, `url`, `duration_minutes` (1..10080), `advance_minutes` (<=5 unique, 1..10080), `meeting_status` (`scheduled`/`cancelled`) | Any schedule, timed. Explicit IANA time zone (same field as every reminder). |
| daily_alert | `devices` (non-empty subset of `android`,`windows`) | Must repeat DAILY or WEEKLY (weekday selection = `BYDAY`). |
| alarm | `snooze_minutes` (1..120), `sound`, `vibrate` | One-time, or DAILY/WEEKLY (weekdays). |
| medication | `group_id` (uuid), `hide_on_lock_screen`, `missed_after_minutes` (5..1440), `snooze_minutes` | **Must be a DAILY/WEEKLY series** (a single dose is `FREQ=DAILY;COUNT=1`); end date = `UNTIL`; start date = first occurrence. |

A medication with several times a day is **one series per time**, linked by a shared `group_id`; the apps edit
the group as one medication (`planMedicationEdit`). The recurrence engine supports one time of day per series
and was deliberately not changed.

## 2. Recurrence, time zones, date-only semantics

* **Birthdays are date-only.** `birth_date` is a plain string, never converted through UTC. The reminder
  instant is the local date at the chosen time in the chosen zone; the occurrence id is
  `uuid5(series:local-start)` exactly as for every other series, so Android and Windows derive identical ids.
  Tested: 09:00 in `Pacific/Kiritimati` (UTC+14, previous UTC day) still lands on the birthday date.
* **February 29 policy:** observed on **February 28** in years without a Feb 29 (the engine's existing
  month-end clamp, documented in `recurrence-and-timezones.md`). A Feb 29 birthday with no year starts in a
  real leap year; with a known year it must be a leap year. Tested server-side (feed 2028-2032) and client-side
  (`nextBirthday`).
* **Advance warnings**: meetings subtract minutes from the scheduled instant; birthdays subtract whole
  *calendar days* in the reminder's zone (DST-safe: 7 days before a date across a DST change keeps the wall-clock
  time; tested New York March 2030). They are bounded: at most 5 per reminder, and only occurrences inside the
  cached window (30 days) and the scheduling horizon (default 14 days) are scheduled.
* **Daily alerts and alarms fire at a wall-clock time in an explicit IANA zone** (default: the device's zone at
  creation). The zone is part of the data; it does **not** follow the device when you travel. To change it, edit
  the alert. There is no "floating/device" mode in this phase (documented limitation).
* DST gap/overlap handling is the Phase 2 policy (gap shifts forward, overlap uses the first instant).
* Unbounded expansion is impossible: the occurrence feed is windowed (<= 366 days, <= 5000 items) and the
  planner caps notifications (`maxScheduled`, default 60).

## 3. Notifications: sync vs recurrence vs scheduling vs delivery

Four different things, kept separate:

1. **Data synchronisation** moves reminder definitions between devices (outbox, push/pull).
2. **Recurrence calculation** happens only on the backend (occurrence feed). Clients never expand rules.
3. **Local scheduling** is the shared planner + reconciler (`apps/mobile/src/notifications/planner.ts`),
   used unchanged by both apps. It diffs "what should exist" against what the OS actually holds and applies
   the difference. Identifiers are deterministic:
   `occ:<occurrenceId>` for the main alert and `occ:<occurrenceId>+m15` / `+d7` for an advance warning, so
   scheduling twice replaces, and edit/disable/cancel/delete remove exactly the obsolete ones.
4. **Delivery** is the operating system's. A synchronised and scheduled notification is **not** proof that it
   was shown (permission, battery optimisation, Doze, Focus assist, sleeping or powered-off PC, OS policy).

What the planner skips: disabled reminders, cancelled meetings, daily alerts not selected for this platform,
completed/skipped/deleted occurrences, anything outside `(now + 5 s, now + horizon]`, anything beyond the cap.
Missed alarms are **not** re-notified in bulk: only future occurrences are scheduled; past unacknowledged alarms
are listed in the Alarms screen ("Missed alarms") for the user to dismiss.

Notification content per kind (privacy): `LifeSync reminder / Tap to view` replaces title and body when the
global privacy mode is on, and for a medication with `hide_on_lock_screen`. Otherwise a medication notification
shows exactly the name and the user's own notes. Diagnostics (`notif_map`, logs, `last_sched_error`) never
contain titles, names or notes (tested: server logs `adherence_recorded user=.. status=..` only).

Buttons: standard `Snooze` / `Complete`; medication **`Taken` / `Skip` / `Snooze`** (never `Complete`);
advance warnings have none (tap opens the app). **Dismissing or swiping a notification is not an action and
records nothing** (tested: every unknown/dismiss action id is ignored, the outbox stays empty).

## 4. Medication adherence

Model `AdherenceEvent`: `id`, `medication_id` (plain UUID, deliberately *not* a foreign key), `medication_name`
(snapshot), `occurrence_id`, `original_start`, `scheduled_at`, `status`, `occurred_at` (when the user acted, as
reported by the device), `snoozed_until`, `origin_device`, `created_at`, `revision` (always 1).

* **Append-only.** Sync entity type `adherence`, operation `create` only; `update`/`delete` are rejected.
  Editing or deleting the schedule never touches events; the name is snapshotted so history stays readable.
  Compacting a deleted schedule's tombstone removes the schedule, not its events (a *very* late event for a
  schedule whose tombstone was already purged is rejected as `medication_not_found`: documented edge case).
* **Statuses:** Pending (no event yet), **Taken**, **Skipped**, **Snoozed** (not final), **Missed**.
  *Effective status of a dose* = latest (by `occurred_at`) Taken/Skipped, else Missed, else Snoozed, else Pending.
  A late Taken after Missed is allowed and keeps both facts.
* **Missed** is recorded by a client once a dose is `missed_after_minutes` overdue with no Taken/Skipped
  (default 120). `occurred_at` is when it *became* missed, not when the sweep ran. It never completes or hides
  the dose (it remains actionable), is bounded (3 days back, 200 doses) and idempotent.
* **No duplicates:** the client derives a deterministic event id from `dose + status`; the server also enforces
  uniqueness of Taken/Skipped/Missed per dose (a second device recording the same thing gets the stored event
  back, `change_seq = null`). Retries replay through the sync idempotency record.
* **Operational state vs history:** a Taken also completes the *occurrence* (so it stops notifying and shows as
  done) and a Skip skips it; both writes and the event commit in **one local SQLite transaction** with their
  outbox operations. The history is the record of truth; there is no "reopen" for medication.
* Preserved facts: original timestamp as sent, the recording device, and the user action. History is
  read through `GET /adherence/` and `GET /adherence/doses/`.
* This is a record-keeping tool, **not a medical decision system**: no advice, no dose suggestions or checks,
  nothing inferred.

## 5. API (details in `api.md`)

| Endpoint | Purpose |
|---|---|
| `POST/PATCH /reminders/` | New writable fields `kind` (create only), `details`, `enabled`. |
| `GET /reminders/?kind=&enabled=` | Filters. |
| `GET /reminders/occurrences/...` | Every occurrence now also carries `kind`, `details`, `enabled`. |
| `POST /sync/push/` | `entity_type: "adherence"` (`create` only). `data` fields: `medication_id`, `medication_name`, `original_start`, `scheduled_at`, `status`, `occurred_at`, `snoozed_until`, optional `occurrence_id` (verified against `uuid5(medication_id:original_start)`). |
| `GET /sync/pull/` | Delivers adherence events like any entity. |
| `GET /adherence/` | Paginated history (`medication_id`, `status`, `from`, `to`), newest dose first. Read-only (`POST` is 405: one write path, one idempotency story). |
| `GET /adherence/doses/` | One row per dose with `status` (effective) and its `events`. |

OpenAPI (`/api/schema/`) generates and validates (`manage.py spectacular --validate`) with these endpoints.

## 6. Meeting links (untrusted input)

Only `https://` with a host, no embedded credentials, no whitespace/control characters, <= 2000 characters.
`javascript:`, `file:`, `data:`, `http:`, `ftp:`, `ms-msdt:` and protocol-relative links are rejected by:
the server (serializer; a client that forgot still cannot store one), the shared client (`checkMeetingUrl`) and,
on Windows, again in Rust (`external.rs`) before the OS is asked to open anything. Android opens via
`Linking.openURL` after the client check; Windows through one narrowly-scoped Tauri command that calls
`ShellExecute "open"` on a validated https URL. Links never load inside the app's WebView. Copy uses the
clipboard (Windows) / the share sheet (Android). LifeSync never creates conferencing links or accounts.
`APPROVED_URL_SCHEMES` is a one-line list in both the server and the client if a scheme is ever added.

## 7. Offline behaviour and conflicts

Every create/edit/delete/enable/Taken/Skip/Snooze is written to the SQLite outbox in the same transaction as
its optimistic local effect, then pushed with a stable `op_id` + idempotency key (retries after a lost
response replay, they never duplicate; tested for reminders and adherence). Conflicts follow the existing
rule: concurrent edits of **different** top-level fields merge automatically; `details` is one JSON field, so two
devices editing `details` concurrently produce a **conflict that is held for the user** (kept/resolved in the
Sync screen), never a silent overwrite (tested: phone's "Phone room" edit is retained as a conflict while the
server value stays visible). Deletes win over stale edits only with explicit conflict handling (Phase 1 rule).

## 8. Platform notes

**Android:** exact-alarm permission, battery optimisation, Doze, force-stop and manufacturer limits are unchanged
from Phase 3 (`android-notifications.md`); nothing here promises exact delivery. New notification channels:
`reminders-sound-only`, `reminders-vibrate-only` (alarm sound/vibrate switches) beside the existing two; new
action category `medication` and an action-less `info` category for advance warnings. Reboot rescheduling is the
Phase 3 mechanism (the OS drops scheduled notifications on some devices at reboot; the app reconciles on next
start); **not re-verified on a device in Phase 5.**

**Windows:** notifications are `ScheduledToastNotification`s owned by Windows (Phase 4). They fire while the app
is closed if the user session is active, but **not while the PC is asleep/off** and not when Focus assist/DND or
a policy suppresses toasts; alarms are therefore best-effort and "missed alarms" are shown after the user
returns. Advance tags `occ:<uuid>+m15` are validated in Rust (`valid_tag`). No JavaScript timer is the sole
mechanism. See `windows-notifications.md`.

## 9. Known limitations

* No device/emulator run of the new Android screens or notifications; no real Windows toast delivery test on
  this machine (the Windows notification platform reported `DisabledForUser` for every app here; see
  `windows-testing.md`).
* Daily-alert/alarm zone does not follow the device (fixed zone only).
* One medication time = one series (grouped in the UI).
* Advance warnings only for occurrences inside the 30-day cache and the scheduling horizon.
* A medication series needs a recurrence; single doses use `COUNT=1`.
* `details` conflicts are whole-object.
* Adherence history has no edit/undo; correct a mistake by recording the right action (latest Taken/Skipped wins).
* A schedule purged by tombstone compaction can no longer accept very late events.
* No authentication-event ("on login") alerts exist; none were added (would need an explicit opt-in design).

## Test evidence

| Area | Command (run on this machine) | Result |
|---|---|---|
| Backend | `pytest` in `backend/` (SQLite) | 377 passed, 12 skipped (PostgreSQL-only tests need `TEST_DATABASE_URL`) |
| Backend static | `ruff check`, `ruff format --check`, `mypy apps`, `makemigrations --check`, `spectacular --validate`, `manage.py check` | clean |
| Shared core + Android logic | `npm test` in `apps/mobile` (jest, real SQLite via node:sqlite) | 152 passed |
| Android static | `tsc --noEmit`, `eslint . --max-warnings=0`, `prettier --check .` | clean |
| Android vs real backend | `npm run test:e2e` in `apps/mobile` | 24 passed |
| Android bundle | `expo export --platform android` | Hermes bundle produced (3.84 MB); **not** an APK, not run on a device |
| Windows frontend | `npm test` in `apps/desktop` (vitest) | 51 passed |
| Windows vs real backend (phone + PC) | `npm run test:e2e` in `apps/desktop` | 29 passed |
| Windows Rust | `cargo test --lib` | 15 passed, 3 ignored (OS toast tests; see windows-testing.md) |
