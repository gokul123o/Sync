# Recurrence and time-zone policy

Implemented in `backend/apps/reminders/recurrence.py` (pure functions) and `occurrences.py`. Everything below is covered by
tests (`tests/test_recurrence.py` is database-free and cross-checks the engine against `python-dateutil`'s `rrule` for every
case where no clamping applies).

## 1. Data on a reminder

| Field | Meaning |
|---|---|
| `due_at` | UTC instant (aware). For a series this is the **first occurrence (DTSTART)**. |
| `timezone` | IANA identifier the user meant (`Asia/Kolkata`). Never the server zone. |
| `all_day` | The local **date** is the truth. `due_at` = local midnight of that date in `timezone`. |
| `recurrence` | `null` (one-time) or `{"rrule": "...", "exdates": ["YYYY-MM-DD", ...]}`. |

Naive datetimes (no UTC offset) are rejected everywhere. All-day requires local midnight in `timezone`.

## 2. Rule format: strict RFC 5545 subset

`rrule` uses RFC 5545 syntax, **without** `DTSTART` (taken from `due_at`) and evaluated on **local wall-clock time** in `timezone`.
Input is case-insensitive and an optional `RRULE:` prefix is accepted; the server stores and returns a **canonical** form (stable
ordering, defaults removed), so equal rules compare equal.

| Component | Rules |
|---|---|
| `FREQ` | `DAILY`, `WEEKLY`, `MONTHLY`, `YEARLY` (required) |
| `INTERVAL` | 1..1000 |
| `COUNT` / `UNTIL` | mutually exclusive. `COUNT` 1..5000. `UNTIL` is **local** `YYYYMMDD` or `YYYYMMDDTHHMMSS`, no `Z` |
| `BYDAY` | `MO..SU`. Ordinals (`2TU`, `-1FR`, 1..5 / -1..-5) only for `MONTHLY`, and `YEARLY` with `BYMONTH`. On `DAILY` it is a weekday filter |
| `BYMONTHDAY` | `MONTHLY`/`YEARLY`; 1..31 or -31..-1; not combined with `BYDAY` |
| `BYMONTH` | `YEARLY` only, single month |
| `WKST` | only `MO` (weeks start Monday) |
| anything else | rejected (`BYSETPOS`, `BYHOUR`, `FREQ=HOURLY`, ...) |

`exdates`: local dates, at most 366. Malformed input is **rejected with `400`**, never silently replaced by another schedule.
The series start must itself be an occurrence of the rule (`due_at` Tuesday with `BYDAY=MO` -> `400 due_at`).

Common presets:

| Intent | `rrule` |
|---|---|
| every day | `FREQ=DAILY` |
| every weekday | `FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR` |
| Mon/Wed/Fri | `FREQ=WEEKLY;BYDAY=MO,WE,FR` |
| every two weeks | `FREQ=WEEKLY;INTERVAL=2` |
| every 3 days | `FREQ=DAILY;INTERVAL=3` |
| monthly on the 15th | `FREQ=MONTHLY` (day from `due_at`) or `FREQ=MONTHLY;BYMONTHDAY=15` |
| last day of month | `FREQ=MONTHLY;BYMONTHDAY=-1` |
| 2nd Tuesday monthly | `FREQ=MONTHLY;BYDAY=2TU` |
| yearly | `FREQ=YEARLY` |
| 4th Thursday of November | `FREQ=YEARLY;BYMONTH=11;BYDAY=4TH` |
| ten times | `FREQ=DAILY;COUNT=10` |

## 3. Calendar policies

* **Missing day of month -> clamp to the month's last day.** Monthly on the 31st gives Jan 31, Feb 28/29, Mar 31, Apr 30...; the 29th/30th behave
  the same in February; yearly Feb 29 gives Feb 28 in common years. (RFC 5545 would *skip* those months; clamping avoids missed rent/bills.)
  The next month restores the real day because each month is computed from the rule, not from the previous result.
* A nonexistent ordinal weekday (5th Tuesday) clamps to the last such weekday of the month; negative ordinals clamp to the first.
* **COUNT** counts every generated occurrence, including excluded and skipped ones (like RFC `EXDATE`).
* **UNTIL is inclusive.** A date-only `UNTIL` includes the entire day, a date-time `UNTIL` includes that exact local instant.
* Weekly rules without `BYDAY` repeat on the weekday of `due_at`. `INTERVAL=2` counts weeks from the Monday-based week containing `due_at`.
  Selected weekdays earlier than `due_at` in the first week are not occurrences.
* Arithmetic uses calendar dates, never "+N seconds"; a far-future window is computed directly without iterating from the start (except `COUNT` rules, capped at 5000).
* Expansion is **always bounded**: windows are at most **366 days**, at most **5000 occurrences** (`400 window_too_large`). There is no unbounded list.

## 4. Daylight saving and zone changes

| Case | Rule |
|---|---|
| Nonexistent local time (spring-forward gap), e.g. 02:30 on 2030-03-10 in New York | shifted **forward** by the gap -> 03:30 EDT (= 07:30Z). RFC 5545 "pre-transition offset". |
| Ambiguous local time (fall-back overlap), e.g. 01:30 on 2030-11-03 | the **first** (earlier, DST) instant. |
| Daily 09:00 across a transition | stays 09:00 wall clock; UTC instant moves by 1h (and that day's interval is 23/25h). |
| "Today"/"tomorrow" | `[local midnight, next local midnight)` resolved with the rules above; the day is 23h or 25h on transition days. |
| `until_local` snooze | same resolution rules in the reminder's zone. |

**Changing the zone of a series.** The rule is wall-clock, so occurrence **identity** (section 5) is the local date-time. To keep "09:00 wherever I am", the client sends
`timezone` **and** `due_at` re-expressed in the new zone (same local time); ids stay the same, UTC instants move. Sending only `timezone`
keeps the old UTC instant and therefore changes the local wall-clock time (and ids); this is a legitimate "reinterpret" edit, and the server re-validates the rule against the new local start.

## 5. Occurrence identity

* `occurrence_id = uuid5(6c1f1b0e-5a0e-4c6e-9f55-2f4c3a8d9b11, "<series_id>:<original_start>")` where `original_start` is the
  **rule-generated local start** `YYYY-MM-DDTHH:MM:SS` (not the rescheduled time). Clients can compute it offline.
* Stable under edits of title, description, category, priority, snooze, per-occurrence reschedule and exdates of *other* dates.
* Changes when the schedule-defining inputs change: the local time of day of `due_at`, the rule's shape such that a date no longer occurs, or the zone (see above).
  Overrides of dates that no longer occur are kept for audit but not shown, **except completed ones, which always remain visible as history**.
* One-time reminders appear in the feed with `occurrence_id == reminder.id`, `series_id: null`.

## 6. The occurrence object (single shape for feed, detail, mutations, sync)

`occurrence_id, series_id, reminder_id, recurring, original_start, timezone, all_day, scheduled_at, original_scheduled_at, effective_at, snoozed_until,
is_snoozed, is_overridden, status (active|completed|skipped), completed_at, is_overdue, title, description, category, priority, override_revision, series_revision`
(+ `override` raw values and `revision` in sync snapshots).

* `scheduled_at` = per-occurrence reschedule if any, else rule time. `original_scheduled_at` = rule time. `effective_at` = `snoozed_until` or `scheduled_at` **(the instant a notification should fire)**.
* `override_revision` is the concurrency token for the occurrence (0 = no override row yet).
* `is_overdue` is computed at response time; clients recompute locally from `effective_at`.

## 7. Overdue and the queries

Overdue = status `active`, series/reminder not deleted, and `overdue_at <= now`, where `overdue_at` is `effective_at` for timed items **and for any snoozed item**,
and the **end of the local day** (next local midnight) for an unsnoozed all-day item. Completed and skipped occurrences are never overdue.
All missed occurrences of a recurring series inside the lookback window are overdue individually (`lookback_days`, default 30, max 366; one-time reminders have no lookback).

`GET /reminders/occurrences/?view=` (or `/reminders/{id}/occurrences/?view=`):

| view | window / result |
|---|---|
| `window` | `from`..`to` (aware, <= 366 days). Returns every occurrence whose **original, scheduled or effective** time falls inside (so snoozed/moved occurrences are found at both ends). Ordered by `effective_at`. |
| `upcoming` | now .. now+`days` (default 7, max 90); only `active` with `effective_at` in range. |
| `overdue` | as above. |
| `today`, `tomorrow` | the user's local day (`tz` param, else preferences timezone, else UTC); all statuses. |
| `completed` | newest first; completed one-time reminders and completed occurrences. Bounded to the latest 2000 of each kind. |
| `next` | only with a series id: the next active occurrence within ~5 years. |

Filters: `status`, `category` (case-insensitive), `priority`; pagination `limit` (max 200) / `offset`. One-time reminders are filtered in SQL (indexed); the feed uses a constant number of queries
(one-time, series, overrides) regardless of the number of reminders.

## 8. Not supported (documented limitations)

* **"This and future occurrences" edits** are not implemented. A safe split needs series cloning plus moving overrides; edit the whole series, or one occurrence, instead.
* No `BYSETPOS`, `BYHOUR`, `FREQ=HOURLY/MINUTELY`, multiple times per day (create more reminders), or `UNTIL` in UTC (`Z`).
* Series time-of-day changes re-key occurrence ids (section 5).
* Recurring series that were stored with an invalid legacy `recurrence` value (Phase 1 accepted any object) are skipped from feeds with a warning log and cannot be edited until their `recurrence` is replaced or cleared.
