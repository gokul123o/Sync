# Migration and compatibility notes (Phase 1 -> Phase 2)

## Database: `reminders.0002_phase2_categories_snooze_occurrences` (additive only)

* `Reminder.category` (`varchar(50)`, default `""`), `Reminder.snoozed_until` (nullable). Existing rows get the defaults; no rows are rewritten otherwise.
* New table `OccurrenceOverride` (+ constraints `occ_series_local_unique`, `occ_completion_consistent`, `occ_only_active_snoozed`, `occ_revision_positive`, `occ_priority_range`).
* New constraint `rem_completed_not_snoozed` (safe: `snoozed_until` is new and null everywhere).
* New partial indexes: `rem_owner_cat_idx`, `rem_owner_snooze_idx`, `rem_owner_series_idx`, `rem_owner_done_idx`, plus `occ_*` indexes.
* Not added as SQL: "a series is never completed" (service-enforced) so legacy rows cannot block the migration.
* No data is deleted or altered; no sync rows are touched. Rollback = migrate `reminders` back to `0001` (drops the new column/table; sync rows with `entity_type="occurrence"` should be removed first or clients will see snapshots with `entity: null`).

Apply with `python manage.py migrate` (already part of `docker compose up`).

## API compatibility

| Change | Compatible? |
|---|---|
| New response fields on reminders: `category, status, snoozed_until, series_id` | Yes (additive). |
| New writable fields: `category`, `snoozed_until`; `recurrence` now **strictly validated** | Writes with arbitrary `recurrence` objects (accepted in Phase 1) are now `400`. Existing stored values are not modified. |
| `status`, `series_id` in request bodies | `400 not writable` (same policy as `revision`/`owner`). |
| New endpoints under `/reminders/` (`occurrences/`, `snooze/`, `reschedule/`, `{id}/occurrences/...`) | Additive. |
| `GET /reminders/` new filters (`category, priority, status, recurring, ordering`) | Additive. |
| `409 invalid_transition` | New error code: series completion, snoozing/rescheduling a completed reminder. |
| Phase 1 field group `{due_at, timezone, all_day}` is now `{due_at, timezone, all_day, recurrence}`; completion group gained `snoozed_until` | Only changes *which* stale edits auto-merge (more conservative). One Phase 1 test assertion was updated accordingly. |

## Sync protocol compatibility

* Same endpoints, same cursor, same idempotency and tombstone rules.
* **New** `entity_type: "occurrence"` in `push` operations and in `pull` changes. A Phase 1 client that ignores unknown `entity_type` values keeps working
  (it must still advance its cursor past them; see `sync-protocol.md` section 10). Clients should be updated before users create recurring reminders.
* Push now accepts `base_revision: 0` **only** for occurrence operations (means "no override known").
* Pull snapshots of reminders gained the new fields.

## Bug fixed during Phase 2 (was a Phase 1 defect)

`GET /api/v1/reminders/` treated an absent `completed` query parameter as `completed=false` (DRF `BooleanField` turns missing HTML/query input into `False`), so completed reminders were hidden from
the default list. Absent boolean filters now mean "no filter". Regression test: `test_list_includes_completed_and_recurring_by_default`.

## Legacy data note

Phase 1 stored `recurrence` as an opaque object. If such rows exist with a value that is not `{"rrule": ...}`, they are treated as invalid: skipped in occurrence feeds (warning log with the reminder id only)
and any update to such a reminder is rejected with 400 until recurrence is replaced with a valid rule or cleared (deleting always works). Find them with:
`SELECT id FROM reminders_reminder WHERE recurrence IS NOT NULL AND NOT (recurrence ? 'rrule');`

## Phase 3 backend changes
* `overdue_at` added to the occurrence dict (additive; no migration).
* Datetimes are truncated to whole seconds on input. Bug fix: a `due_at` with sub-second precision made every occurrence key mismatch the generated local start, so occurrence operations on such a series were rejected (`not_an_occurrence`). Rows stored before this fix with sub-second `due_at` keep their value; edit or re-save them to normalize.
