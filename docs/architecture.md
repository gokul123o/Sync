# LifeSync architecture (Phase 1: backend + sync engine)

Repository was empty at the start of Phase 1, so nothing was reused or overwritten.

```
Sync/
  backend/            Django project (config/ + apps/)
  docs/               this documentation
  compose.yaml        db + redis + migrate + web(daphne) + worker + beat
  .github/workflows/  backend CI
```

## Runtime

```
Android / Windows clients (future)
   | HTTPS REST (JWT)                | WSS /ws/sync/ (hints only)
   v                                 v
 Daphne (ASGI) -- Django + DRF --- Channels consumer
        |              |                 |
        |              +-- PostgreSQL    +-- Redis channel layer
        +-- Redis cache (throttling)          ^
 Celery worker/beat (tombstone compaction) ---+ (broker: Redis)
```

Python 3.13, Django 6.1, DRF 3.18, simplejwt 5.5, Channels 4.3 (+channels-redis), Celery 5.6, drf-spectacular. All pinned in
`backend/requirements*.txt`; `pip check` is clean.

## Apps (`backend/apps/`)

| App | Responsibility | Key files |
|---|---|---|
| `common` | Error envelope (`ApiError`, exception handler) | `exceptions.py` |
| `accounts` | UUID user (email login), JWT issue/refresh/logout, password reset/change, throttles, device-aware auth class | `models, services, serializers, views, authentication` |
| `devices` | `RegisteredDevice`, registration cap, revocation (+ socket notification) | `models, services, views` |
| `reminders` | `Reminder` model, validation serializer, **mutation services** (create/update/delete with conflict logic), REST views | `models, serializers, services, views` |
| `sync` | Change log, cursors, idempotency, push/pull, retention, WebSocket | `models, changelog, idempotency, push, pull, retention, notify, consumers, middleware, views` |
| `preferences` | Per-user settings (not synced in Phase 1) | |
| `health` | `/health/live`, `/health/ready`, staff diagnostics | |

Boundaries: views only parse/serialize; **services own transactions** and call `sync.changelog`; `sync.push` calls
`reminders.services` (one-directional, no cycle). Permissions are the default `IsAuthenticated` plus ownership scoping in the queryset layer.

## Data model

- `accounts.User(id uuid, email unique ci, display_name, ...)`
- `devices.RegisteredDevice(id uuid, owner, name, platform, last_seen_at, created_at, revoked_at)`
- `reminders.Reminder(id uuid, owner, title, description, due_at utc, timezone, all_day, priority, is_completed, completed_at, recurrence json, created_at, updated_at, revision, deleted_at)`
  - CHECKs: completion consistency, priority 0-3, revision >= 1, non-blank title. Partial indexes: `(owner, due_at) WHERE deleted_at IS NULL`, tombstone scan.
- `sync.SyncChange(id, user, seq, entity_type, entity_id, operation, revision, changed_fields, origin_device, op_id, created_at)`
  - UNIQUE `(user, seq)`, UNIQUE `(user, op_id)`; index `(user, entity_type, entity_id, revision)`.
- `sync.IdempotencyRecord(id, user, key, scope, request_fingerprint, response_status, response_body, created_at)` - UNIQUE `(user, scope, key)`.
- Additional tables (required for correctness):
  - `sync.SyncState(user, last_seq, compacted_through)` - the **per-user writer lock and sequence allocator**, and the compaction watermark.
  - `sync.DeviceCursor(device, acked_seq)` - what each device has acknowledged, gating tombstone purge.
  - `preferences.UserPreferences`, simplejwt `OutstandingToken`/`BlacklistedToken`.

## The core sync design decisions

1. **Gap-free, commit-ordered cursor.** Every mutation runs `SELECT ... FOR UPDATE` on the user's `SyncState`, takes `last_seq+1`,
   inserts the `SyncChange`, and commits. Because the lock is held until commit, no transaction with a smaller `seq` can commit
   after one with a larger `seq`. A cursor therefore never skips a change (unlike auto-increment IDs or timestamps).
   Cost: writes of **one user** serialise (fine for personal reminder volumes); different users never contend.
2. **Row + change log in one transaction** (`reminders.services`): either both commit or neither (tested by forcing a log failure).
3. **Optimistic concurrency** via `revision`; stale writes conflict unless fields provably commute (see sync-protocol section 6).
4. **Idempotency** record is inserted in the mutation's transaction after taking the state lock, so duplicates (even simultaneous) apply once
   and failed attempts leave no record.
5. **Pull returns current snapshots**, not diffs; the log carries only metadata, so no history of reminder contents is retained.
6. **WebSocket after commit** (`transaction.on_commit`) with cursor-only payloads; failure to notify never fails a write.
7. **Retention**: tombstones purged only after age *and* acks of all eligible devices; stale/revoked devices must full-resync (410).

## Not built (Phase 1 boundary)
Android/Windows UI, offline stores, native notifications, alarms, medications, birthdays, meetings, production deployment automation.


---

# Phase 2 additions: core reminder engine

Plan and decisions: [phase-2-plan.md](phase-2-plan.md). Policies: [recurrence-and-timezones.md](recurrence-and-timezones.md), [reminder-states.md](reminder-states.md). Upgrade notes: [migration-notes.md](migration-notes.md).

## New modules (`backend/apps/reminders/`)

| Module | Role |
|---|---|
| `recurrence.py` | Pure RRULE-subset parser/generator and time-zone resolution (`resolve_local`, `day_bounds`, `occurrences_in_window`). No Django imports. |
| `occurrences.py` | Occurrence identity (`uuid5`), merge of series + override into the canonical occurrence dict, bounded feed, completed list. |
| `occurrence_services.py` | Transactional override mutations (complete/skip/snooze/edit/reset), same locking/sync rules as reminders. |
| `conflicts.py` | `RevisionConflict`, field groups, shared stale-base logic for reminders and occurrences. |
| `snooze.py` | Snooze/reschedule input validation and target-time resolution. |
| `occurrence_views.py` | Feed and occurrence endpoints. |

## Model additions

* `Reminder`: `category`, `snoozed_until`, validated `recurrence`; derived `status`, `series_id`. The row **is** the series master. No duplicate reminder system, no per-occurrence rows.
* `OccurrenceOverride(id = uuid5, owner, series, original_local, status, completed_at, snoozed_until, title, description, priority, due_at, revision, ...)`.
  UNIQUE `(series, original_local)` plus the deterministic primary key make duplicate overrides impossible even under concurrent writers.

## Data flow

```
REST/push op --> serializer/validators --> service (atomic)
                                            |- lock_state(user)            (Phase 1 per-user lock + seq allocator)
                                            |- lock reminder/override row, stale-base check (field groups)
                                            |- apply + derived state (completed_at, snooze clearing)
                                            '- record_change(entity_type = reminder | occurrence)   -> same seq log
commit --> on_commit --> WebSocket "changes_available" (cursor only)
```

Occurrences for display/notifications are computed on demand from rule + overrides (window <= 366 days, <= 5000 items, constant query count). No Celery task was added (nothing needs background generation).
