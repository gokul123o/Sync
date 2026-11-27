# LifeSync sync protocol (v1)

Normative contract for Android and Windows clients. Offline persistence is **not implemented yet** on
any client; this document defines what a future SQLite outbox/mirror must do. Base path: `/api/v1`.

Servers are authoritative. Clients keep a local mirror of entities plus an **outbox** of pending
operations, and a single stored **cursor** (integer, starts at `0`).

## 1. Concepts

| Term | Meaning |
|---|---|
| `device_id` | UUID from `POST /devices/` (or returned by register/login with `device_name`+`platform`). Persist it. |
| `op_id` | UUID generated once when the user action is queued. Never changes across retries. |
| `idempotency_key` | String 8-255 chars, stable per operation. Using the same value as `op_id` is fine. |
| `revision` | Server-managed integer per entity. Starts at 1, +1 per effective change. Clients never set it. |
| `base_revision` | The `revision` the client's edit was based on (the local mirror's revision when the edit was made). |
| `cursor` / `seq` | Per-user integer position in the change log. Gap-free, commit-ordered. |
| tombstone | A soft-deleted entity (`deleted_at` not null) delivered as a change with `operation: "delete"`. |

Entity IDs are **client-generated UUIDs** for creates (so offline creation needs no round-trip).
Timestamps are ISO-8601 UTC (`...Z`). Reminder `due_at` is a UTC instant; `timezone` is the IANA zone
the user meant; all-day reminders use local midnight in that zone.

## 2. Device registration and revocation

1. After login, call `POST /devices/ {name, platform}` once per installation, or pass
   `device_name`+`platform` to `register`/`login` to create the device and bind the tokens to it.
   Store `device_id` locally. Re-login on the same install: pass `device_id`.
2. Send the device on every sync call (`device_id` field/param). Optional `X-Device-Id` header on REST
   calls tags the change origin.
3. `DELETE /devices/{id}/` revokes: that device's access/refresh tokens are rejected (`401`), sync calls
   with its id return `403 device_revoked`, and a live WebSocket receives `device_revoked` then closes `4403`.
   On `403 device_revoked` or a `401` that refresh cannot fix: stop syncing, keep local data, ask the user
   to sign in again (new device registration).
4. Max 20 active devices per user (`409 device_limit_reached`).

## 3. Push — `POST /sync/push/`

Request:

```json
{
  "device_id": "uuid",
  "operations": [
    {
      "op_id": "uuid",
      "idempotency_key": "string(8-255)",
      "entity_type": "reminder",
      "entity_id": "uuid",
      "type": "create | update | delete",
      "base_revision": 3,
      "data": { "title": "...", "due_at": "2030-01-15T09:00:00+05:30", "timezone": "Asia/Kolkata" }
    }
  ]
}
```

Rules:

- 1..100 operations (`413 batch_too_large` above). Send them **in the order the user made them**.
  The server processes them sequentially, **each in its own transaction**: one failure never rolls back
  its neighbours.
- `create`: `data` required, full validation (`title`, `due_at`, `timezone` required). `base_revision` forbidden.
- `update`: `base_revision` (>=1) and non-empty `data` required. `data` is a **patch**: send only changed
  fields. Writable: `title, description, due_at, timezone, all_day, priority, recurrence, is_completed`.
  Completing = `{"is_completed": true}` (server sets `completed_at`).
- `delete`: `data` ignored. `base_revision` optional; if given and stale -> conflict.
- Server-managed fields (`id, owner, revision, created_at, updated_at, completed_at, deleted_at`) are rejected, not ignored.
- `due_at` must carry a UTC offset. `all_day: true` requires local midnight in `timezone`.

Response `200` always carries one result per operation, same order, plus `index`:

```json
{
  "results": [
    {
      "index": 0, "op_id": "uuid", "entity_id": "uuid",
      "status": "applied | already_applied | conflict | rejected",
      "revision": 4, "change_seq": 17, "entity": { "...authoritative snapshot..." },
      "auto_merged": false,
      "error":    { "code": "...", "message": "...", "fields": {}, "retryable": false },
      "conflict": { "reason": "stale_revision | deleted_on_server", "base_revision": 3,
                    "server_revision": 5, "conflicting_fields": ["title"], "server_entity": { } }
    }
  ],
  "server_cursor": 42
}
```

(`error`/`conflict`/unused fields are `null`.) Request-level failures use HTTP codes instead (section 8).

### Result handling (client)

| status | Meaning | Client action |
|---|---|---|
| `applied` | Committed. `entity` is the new authoritative state (`change_seq` null = no-op, nothing changed). | Update mirror, **remove op from outbox**. |
| `already_applied` | Same op was committed earlier (retry). `entity`/`revision` are as of the original apply. | Treat as `applied`. Reconcile via pull. |
| `conflict` | Nothing written. `conflict.server_entity` is the current server version. | Do not retry the same op. Resolve (section 6), then enqueue a **new** op with a new `op_id`/key. |
| `rejected` | Nothing written. | See `error.code` table. Permanent unless noted. Surface to user / drop op; never loop. |

Rejection codes: `validation_error` (fix data; `fields` has per-field messages), `not_found` (update/delete of an
unknown or foreign entity: drop op, pull), `entity_exists` (create with an existing id: pull; if it is your own
entity, treat as applied after pull), `idempotency_key_reuse` (client bug: same key, different request),
`op_id_reused` (client bug), `integrity_error`.
A `rejected` result is **permanent** for that exact payload. **Retryable** failures are never reported per-op;
they are HTTP-level: network errors, `5xx`, `429` (honour `Retry-After`), `401` after token refresh succeeds.
Retry those with the *same* `op_id`/`idempotency_key` and the server de-duplicates.

### Idempotency guarantees

- Only **applied** operations are recorded (unique `(user, scope, key)`; record commits atomically with the
  mutation and the change-log entry). Replaying an identical op returns `already_applied`.
- Same `idempotency_key` + different content -> `rejected idempotency_key_reuse`. Same `op_id` + new key -> `rejected op_id_reused`.
- Conflict/rejected results are *not* remembered; resending re-evaluates against current server state.
- Concurrent duplicates are serialised by a per-user row lock; exactly one applies.
- Records are kept `IDEMPOTENCY_RETENTION_DAYS` (30). A create replayed after that gets `entity_exists`, never a duplicate.

## 4. Pull — `GET /sync/pull/?cursor=N&limit=100&device_id=UUID`

```json
{
  "changes": [
    { "seq": 18, "entity_type": "reminder", "entity_id": "uuid",
      "operation": "create | update | delete", "revision": 2,
      "changed_at": "2030-01-01T10:00:00Z", "origin_device_id": "uuid | null",
      "entity": { "...CURRENT authoritative snapshot, or null..." } }
  ],
  "next_cursor": 20, "has_more": false, "server_cursor": 20
}
```

Client loop:

```
loop:
  page = GET pull?cursor=cursor
  for change in page.changes (in order):
      apply(change.entity) to mirror unless local entity has higher revision
      # operation=="delete" or entity.deleted_at != null -> remove locally (tombstone)
  cursor = page.next_cursor      # persist in the SAME local transaction as the applied changes
  if not page.has_more: break
```

- `limit` default 100, max 500 (server clamps). Order is ascending `seq`.
- `entity` is the **current** state, possibly newer than `revision` (several changes to one entity may
  appear; applying each is harmless because they carry the same or newer snapshot). Compare
  `entity.revision` and ignore older ones.
- **Cursor safety.** `seq` is allocated under a per-user lock held until commit, so committed changes form a
  gap-free prefix. A page ending at `seq=N` can never be followed by a change with `seq<=N`. Writes landing
  mid-pagination get higher seqs and are picked up by the next page. No timestamp is used for correctness.
- Cursor `0` = full initial sync (all live entities and retained tombstones).
- `400 invalid_cursor`: cursor is ahead of the server (e.g. restored backup). Reset cursor to 0, wipe the mirror, keep the outbox.
- `410 cursor_expired` (details `compacted_through`): see section 5. Same recovery.
- Skip your own echoes optionally via `origin_device_id`, but applying them is harmless.

Order of a sync round: **push the outbox first, then pull**, then `POST /sync/ack/`.

### Ack and status

- `POST /sync/ack/ {device_id, cursor}` -> `{acked_cursor}`. Call after a pull has been durably applied locally.
  Monotonic (lower values ignored); cursor > server cursor -> `400`. Acks let the server know when
  tombstones are safe to purge.
- `GET /sync/status/?device_id=` -> `server_cursor, device_acked_cursor, pending_changes, compacted_through,
  tombstone_retention_days, server_time`.

## 5. Tombstones and retention

Deleting sets `deleted_at`, bumps `revision`, scrubs `description`/`recurrence`, and logs a `delete` change.
A tombstone (row + its change history) is purged only when **all** hold:

1. older than `SYNC_TOMBSTONE_RETENTION_DAYS` (default 90), and
2. every *eligible* device has acked a cursor at or past the delete.

Eligible = not revoked **and** seen within `SYNC_DEVICE_STALE_DAYS` (default 90). **Revoked or inactive
devices never block purging.** When a purge happens the user's `compacted_through` is raised to the highest purged
seq. A device that returns with `0 < cursor < compacted_through` gets `410 cursor_expired` and must:
clear the local mirror (not the outbox), set cursor 0, full pull, then re-push the outbox (ops against vanished
entities will come back `rejected not_found`/`conflict`, which the user resolves). A device with no active
cursor row and a fresh install (cursor 0) is unaffected. Purge job: Celery beat task `compact_tombstones`
every 6 h, or `python manage.py compact_tombstones`. A client offline longer than the retention window must
therefore expect a full resync.

## 6. Conflicts

Policy: server-authoritative revisions; never overwrite silently.

For an `update` whose `base_revision` equals the server `revision`: applied.
If `base_revision` is **older**: the server computes which fields changed since then (from the change log).

- If the client's patch fields are **disjoint** from those: **auto-merged** (`status: applied`, `auto_merged: true`).
  Safe because independent columns commute.
- Field groups are treated as one unit: `{due_at, timezone, all_day}` and `{is_completed, completed_at}`.
  Editing `timezone` while the server changed `due_at` is a conflict (it would re-interpret the instant).
- Otherwise -> `conflict` with `conflicting_fields`, `server_revision` and full `server_entity`.
- Entity deleted on the server -> `conflict` (`deleted_on_server`).
- `delete` with stale `base_revision` -> `conflict` (never auto-merged). `delete` of an already deleted entity is a no-op `applied`.
- `base_revision` greater than the server revision -> `rejected invalid_base_revision`.

Client resolution recipe: show/auto-pick (`keep server` / `keep mine` / per-field), write `server_entity` into the mirror,
then enqueue a **new** update op with `base_revision = conflict.server_revision` and the chosen field values (fresh `op_id`).
Drop the conflicted op. For `deleted_on_server`: either accept the delete or re-create with a **new** entity id.

## 7. WebSocket — `wss://host/ws/sync/`

Hints only. **Durable pull sync is authoritative**; the socket may be down, lossy or absent.

- Auth: `Authorization: Bearer <access>` header, or subprotocol pair `Sec-WebSocket-Protocol: bearer, <access>`.
  Tokens in the query string are **not** accepted. Unauthenticated or revoked -> handshake rejected (HTTP 403).
- The server derives the channel from the authenticated user (and bound device); clients cannot choose or join groups. Inbound frames
  are ignored except `{"type":"ping"}` -> `{"type":"pong"}`.
- Frames (JSON, never reminder content):

| type | fields | Client action |
|---|---|---|
| `hello` | `cursor` | Server cursor at connect. If > local cursor, run a sync round now. |
| `changes_available` | `cursor` | Run a sync round (debounce bursts). |
| `device_revoked` | `device_id` | Stop syncing; socket closes with code `4403`. |
| `sync_error` | `code` | Fall back to polling; log. |
| `auth_expired` | | Access token expired; socket closes `4401`. Refresh token, reconnect. |

- Reconnect: exponential backoff with jitter (1 s -> 60 s). After **every** (re)connect run a pull round regardless of
  events (the `hello` cursor tells you if you are behind). While disconnected poll `pull` every 60 s (configurable)
  when the app is active. Events are emitted after the DB commit; a lost event costs only latency.

## 8. HTTP error envelope and codes

`{"error": {"code": "...", "message": "...", "details": ...}}`

| HTTP | When | Retry? |
|---|---|---|
| 400 | validation, `invalid_cursor`, bad envelope | No (fix request) |
| 401 | missing/expired/revoked token | Refresh token once, then re-login |
| 403 | `device_revoked`, wrong-user token | No |
| 404 | unknown / foreign device or entity | No |
| 409 | `device_limit_reached`, REST `revision_conflict` | No (resolve) |
| 410 | `cursor_expired`, REST `reminder_deleted` | Full resync |
| 413 | `batch_too_large` | Split batch |
| 422 | REST `idempotency_key_reuse` | No (client bug) |
| 428 | REST update missing `If-Match`/`base_revision` | No |
| 429 | throttled (`details.retry_after`) | Yes, after delay |
| 5xx / network | transient | Yes, same keys, exponential backoff |

## 9. Outbox checklist for client implementers

1. Queue: `(op_id, idempotency_key, entity_id, type, base_revision, data patch, created_seq, attempts)`; persist in the same local transaction as the mirror edit.
2. Coalesce only while an op is un-sent (e.g. create + later edits -> one create). Never mutate an op that has been sent at least once.
3. Push batches in order; apply results per op as in section 3; keep `rejected`/`conflict` items visible to the user.
4. Pull until `has_more=false`, apply, persist cursor atomically, ack.
5. Retryable errors: keep op, back off. Never regenerate `op_id`/key on retry.
6. Never send `revision`, `owner`, timestamps. Never trust a locally computed `revision`; use the last server value.


## 10. Phase 2 additions: recurring series, occurrence overrides, snooze

Nothing about the cursor, idempotency, tombstones, conflicts or WebSocket changed. One new entity type and some new fields.

**Model.** A recurring reminder is a normal `reminder` entity with `recurrence != null` (the *series*). Occurrences are **not** stored or synced one by one:
clients expand them locally from the rule (see [recurrence-and-timezones.md](recurrence-and-timezones.md)). Only *exceptions* are synced, as entity type `occurrence`
(one row per occurrence that was completed, skipped, snoozed or edited). `entity_id` = `uuid5(NAMESPACE, "<series_id>:<original_start>")`.

**Pull.** `changes[]` may now contain `entity_type: "occurrence"`. `operation` is `create` (first override, revision 1) or `update`; never `delete`.
`entity` is the occurrence object (recurrence doc section 6) plus `revision` (= override revision) and `override` (raw edit values). Overrides are never tombstoned individually: when a series is
deleted you receive the **series tombstone**; drop every local occurrence/override/pending notification of that `series_id`. Clients that do not know an `entity_type` must still advance the cursor.
When a *reminder* change arrives with a different `recurrence`, `due_at`, `timezone` or `all_day`, **re-expand** that series' occurrences locally (ids may change).

**Push.** New operation shape (same envelope as section 3):

```json
{
  "op_id": "uuid", "idempotency_key": "string",
  "entity_type": "occurrence", "entity_id": "<occurrence uuid>", "type": "update",
  "base_revision": 0,
  "data": { "series_id": "uuid", "original_start": "2030-01-21T09:00:00",
            "status": "completed" }
}
```

* Only `type: "update"`. `base_revision` is **required**; `0` means "I know of no override" (first write). Otherwise use the `revision` of the last occurrence snapshot you applied.
* `series_id` and `original_start` are required in `data`; the server verifies `entity_id == uuid5(...)` (`rejected occurrence_id_mismatch`) and that the local time is a real occurrence of the current rule
  (`rejected not_an_occurrence`, `not_recurring`; foreign/unknown series -> `rejected not_found`).
* Writable `data` fields: `status` (`active|completed|skipped`), `snoozed_until` (aware instant or `null`), `title`, `description`, `priority`, `due_at` (aware, per-occurrence reschedule). **`null` clears an override**
  back to the series value. `completed_at` is server-set. Reset = send `{status: active, snoozed_until: null, title: null, description: null, priority: null, due_at: null}`.
* Results: `applied`, `already_applied`, `conflict`, `rejected` exactly as before. A conflict's `server_entity` is the current occurrence snapshot (revision 0 virtual snapshot if no override exists).
  If the series was deleted: `conflict` with reason `deleted_on_server` and the series tombstone as `server_entity`.
* Transitions are validated (`rejected invalid_transition`): completed <-> skipped needs a `reopen` (status `active`) first; only active occurrences can be snoozed.
* Field groups for auto-merge: `{status, completed_at, snoozed_until}`, `{due_at}`, others independent.

**Reminder fields.** New writable `category` (<=50 chars), `snoozed_until`; `recurrence` is validated. For a series, `is_completed` must be false. A snooze never changes `due_at`. For snooze, compute the absolute instant on the client
(`snoozed_until`) so retries are naturally idempotent; the REST `duration_minutes` form is relative to the server clock and needs an `Idempotency-Key` to be retry-safe.

**Notification reconciliation (for Phase 3).** After each pull, and on app start: ask `GET /reminders/occurrences/?view=window&from=..&to=..` (<= 366 days) or compute locally, then diff against scheduled notifications by
`occurrence_id`: cancel where `status != active`, series deleted/absent, or `effective_at` changed; (re)schedule where `status == active` and `effective_at > now`. `effective_at` is the fire time.

**Offline outbox additions.** Keep occurrence ops in the same ordered outbox. A series `create` must precede its occurrence ops (the batch is processed in order). If a series create is `rejected`, its dependent occurrence ops will be
`rejected not_found`; drop them together.

## 12. Phase 5 additions (additive)

* New `entity_type` **`adherence`** (medication history). Only `create`; omit `base_revision`; `revision` is always 1.
  The result `entity` is the stored event. When an equivalent Taken/Skipped/Missed already existed for that dose
  (another device, or the same operation replayed under another id) the *stored* event is returned with
  `change_seq: null`: replace your local row with it (match by `occurrence_id` + `status`, not by your `entity_id`).
* Pull delivers `adherence` changes with the full snapshot; adherence has no tombstones.
* Reminder snapshots carry `kind`, `details`, `enabled`; occurrences carry them too.
* `details` is one concurrency unit: two devices changing it from the same `base_revision` conflict
  (`conflicting_fields` includes `details`).
* Treat adherence operations like any other outbox operation (durable, idempotent, retried). Local history rows
  survive a mirror reset only through the server copy or a still-queued create.
