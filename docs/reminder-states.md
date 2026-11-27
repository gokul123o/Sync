# Reminder and occurrence state transitions

`status` on a reminder is **derived and read-only** (`active` when `is_completed=false`, else `completed`). `is_completed` stays writable
for Phase 1 compatibility. Deletion is the soft-delete tombstone (`deleted_at`), orthogonal to status.

## One-time reminder

```
          complete                 delete
 active ------------> completed ----------> (tombstone)
   ^  \                  |          ^
   |   \ snooze          | reopen   | delete (from either state)
   |    v                v          |
   | active+snoozed -----+----------+
   +-- reopen / reschedule clears snooze
```

| Action | Allowed when | Effect | Error otherwise |
|---|---|---|---|
| complete | active | `is_completed=true`, `completed_at=now`, **`snoozed_until` cleared** (history kept) | no-op if already completed |
| reopen | completed | `is_completed=false`, `completed_at=null` | no-op if active |
| snooze | active, one-time | sets `snoozed_until`; `due_at` and rule untouched | `409 invalid_transition` if completed; `400 series_requires_occurrence` for a series |
| reschedule | active | sets `due_at` (+ optional `timezone`, `all_day`), **clears snooze** | `409 invalid_transition` if completed (reopen first) |
| edit title/category/priority | any | field update | |
| delete | any | tombstone; description/recurrence/snooze scrubbed | no-op if already deleted |

DB enforces: completion consistency (`completed_at` set iff completed), `snoozed_until` null when completed.
Services enforce: a recurring **series master is never completed** (`409`); complete its occurrences.

## Occurrence of a recurring series

States: `active` (default, no row), `completed`, `skipped`; plus orthogonal `snoozed_until`, per-occurrence edits (`title, description, priority, due_at`).

| From \ to | active | completed | skipped |
|---|---|---|---|
| active | no-op | allowed | allowed |
| completed | allowed (reopen) | no-op | **invalid** (reopen first) |
| skipped | allowed (reopen) | **invalid** (reopen first) | no-op |

* completing or skipping **clears the occurrence snooze**; snoozing a non-active occurrence is `409 invalid_transition`.
* `reset` (DELETE) = update back to defaults (`active`, no snooze, no edits). The override row stays (revision +1) so offline devices converge; it is never hard-deleted by clients.
* Per-occurrence edits are independent of status and are retained across reopen.
* Series edits never touch overrides; completed occurrences remain visible as history after any series edit.
* Deleting the series tombstones the series; its occurrences vanish from feeds, and further occurrence operations get `404` (REST) / `conflict deleted_on_server` (sync).

## Optimistic concurrency per field group

A stale write auto-merges only if the field groups it touches were untouched on the server:

| Entity | Groups (always conflict together) |
|---|---|
| reminder | `{due_at, timezone, all_day, recurrence}`, `{is_completed, completed_at, snoozed_until}`, every other field alone |
| occurrence | `{status, completed_at, snoozed_until}`, `{due_at}`, every other field alone |

Examples: title (device A) vs priority (device B) merge; complete (A) vs snooze (B) conflict; skip (A) vs complete (B) conflict.
