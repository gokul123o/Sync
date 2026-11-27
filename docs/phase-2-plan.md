# Phase 2 plan: core reminder engine

Baseline before any change: Phase 1 suite = **121 passed on PostgreSQL 17** (SQLite: 114 passed, 7 pg-only skipped). Repo is not a git repository.

## Reuse from Phase 1 (nothing replaced)
`Reminder` (+ `revision`, `deleted_at`, `recurrence` JSON placeholder), `reminders.services` (transactional mutation + `record_change`),
`sync.*` (per-user gap-free `seq`, idempotency records, push/pull/ack, tombstone retention), WebSocket wake-ups, error envelope, auth/devices.

## Design decisions
| Topic | Decision | Why |
|---|---|---|
| Series vs reminder | The `Reminder` row **is** the series master when `recurrence` is set. `series_id` is a read-only alias of `id` for recurring rows. | No second reminder system; no new table for series. |
| Occurrences | **Virtual** (computed from the rule for a bounded window). Only *exceptions* are persisted in new table `OccurrenceOverride`. | Avoids permanent rows per recurrence; deterministic and idempotent by construction. |
| Occurrence id | `uuid5(NAMESPACE, "<series_id>:<original local start ISO>")`. Clients can compute it offline. | Stable under edits to title/priority/etc.; usable as a notification id. |
| Recurrence format | `{"rrule": "FREQ=...;...", "exdates": ["YYYY-MM-DD"]}`, strict RFC 5545 **subset**, evaluated on wall-clock time in the reminder's IANA zone. | Standards-compatible, easy for clients; engine is a small tested module cross-checked against `python-dateutil`. |
| Month-end policy | A day that does not exist in a month **clamps to the last day** (31st -> Apr 30, Feb 29 -> Feb 28). | Predictable for bills/chores; RFC would skip the month. Documented and tested. |
| DST | Nonexistent local time -> shifted forward by the gap; ambiguous -> first (earlier) instant. | Matches RFC 5545 pre-transition-offset rule. |
| `status` | Read-only, derived from `is_completed` (`active`/`completed`). `is_completed` stays writable (Phase 1 contract). Deleted = soft-delete as before. | Backward compatible, single source of truth. |
| Snooze | New nullable `Reminder.snoozed_until`; never touches `due_at` or the rule. Recurring: snooze lives on the override row. | Original schedule preserved. |
| Sync | Reuse the single `seq` log. New `entity_type="occurrence"` for override rows; same revisions, idempotency, conflicts, tombstone rules. No new cursor. | Required: no competing protocol. |
| "This and future" | **Not implemented** (documented limitation). Operations: this occurrence, entire series, skip, complete one. | Safe split needs series cloning + override migration; out of scope. |
| Celery | No new tasks. | Nothing needs background generation. |

## Steps and verification
1. Recurrence engine (`recurrence.py`) + pure unit tests, cross-checked with dateutil.
2. Migration `0002` (additive only): `category`, `snoozed_until`, indexes, constraints, `OccurrenceOverride`.
3. Serializer/service changes (snooze, reschedule, transition rules, strict recurrence validation).
4. Occurrence feed (`view=upcoming|overdue|completed|today|tomorrow|window`) + occurrence mutation endpoints.
5. Sync: occurrence ops in push, occurrence snapshots in pull, retention purge of overrides.
6. Tests (unit, API, sync, query counts, PostgreSQL concurrency) and full Phase 1 regression.
7. Docs.

Verification commands are unchanged from Phase 1 (`docs/phase-1-plan.md`).
