import uuid
from datetime import timedelta

import pytest
from django.utils import timezone

from apps.reminders.models import Reminder
from apps.sync.models import DeviceCursor, SyncChange, SyncState
from apps.sync.retention import compact_all
from tests.conftest import create_data, make_op

pytestmark = pytest.mark.django_db


def create(actor, title="Pay rent", **over):
    eid = uuid.uuid4()
    res = actor.push([make_op("create", eid, create_data(title, **over))])["results"][0]
    assert res["status"] == "applied", res
    return eid, res


# --- the seven required end-to-end proofs -------------------------------------------------


def test_1_device_a_creates_device_b_pulls(alice, alice_laptop):
    eid, res = create(alice)
    assert res["revision"] == 1 and res["change_seq"] == 1
    changes, cursor = alice_laptop.pull_all()
    assert [c["entity_id"] for c in changes] == [str(eid)]
    assert changes[0]["operation"] == "create"
    assert changes[0]["entity"]["title"] == "Pay rent"
    assert changes[0]["origin_device_id"] == alice.device_id
    assert cursor == 1


def test_2_device_b_edits_device_a_gets_update(alice, alice_laptop):
    eid, _ = create(alice)
    _, cursor = alice.pull_all()
    r = alice_laptop.push([make_op("update", eid, {"title": "Edited on laptop"}, base=1)])["results"][0]
    assert r["status"] == "applied" and r["revision"] == 2
    changes, _ = alice.pull_all(cursor)
    assert len(changes) == 1 and changes[0]["operation"] == "update"
    assert changes[0]["entity"]["title"] == "Edited on laptop" and changes[0]["entity"]["revision"] == 2


def test_3_device_a_deletes_device_b_gets_tombstone(alice, alice_laptop):
    eid, _ = create(alice)
    _, cursor = alice_laptop.pull_all()
    r = alice.push([make_op("delete", eid)])["results"][0]
    assert r["status"] == "applied"
    changes, _ = alice_laptop.pull_all(cursor)
    assert changes[0]["operation"] == "delete"
    assert changes[0]["entity"]["deleted_at"] is not None
    assert changes[0]["entity"]["description"] == ""


def test_4_retry_of_successful_push_does_not_duplicate(alice):
    eid = uuid.uuid4()
    op = make_op("create", eid, create_data())
    first = alice.push([op])["results"][0]
    second = alice.push([op])["results"][0]
    assert first["status"] == "applied"
    assert second["status"] == "already_applied"
    assert second["revision"] == first["revision"] and second["change_seq"] == first["change_seq"]
    assert Reminder.objects.filter(pk=eid).count() == 1
    assert SyncChange.objects.filter(user_id=alice.user_id).count() == 1


def test_5_stale_update_conflicts_without_overwriting(alice, alice_laptop):
    eid, _ = create(alice)
    alice.push([make_op("update", eid, {"title": "Phone edit"}, base=1)])
    r = alice_laptop.push([make_op("update", eid, {"title": "Laptop stale edit"}, base=1)])["results"][0]
    assert r["status"] == "conflict"
    c = r["conflict"]
    assert c["reason"] == "stale_revision" and c["server_revision"] == 2 and c["base_revision"] == 1
    assert c["conflicting_fields"] == ["title"]
    assert c["server_entity"]["title"] == "Phone edit"
    assert Reminder.objects.get(pk=eid).title == "Phone edit"
    # Client resolves by re-pushing against the server revision with a NEW op.
    fix = alice_laptop.push([make_op("update", eid, {"title": "Merged by user"}, base=2)])["results"][0]
    assert fix["status"] == "applied" and fix["revision"] == 3


def test_6_cross_user_isolation_of_data_and_events(alice, bob):
    eid, _ = create(alice)
    create(bob, "bobs reminder")
    changes, _ = bob.pull_all()
    assert [c["entity"]["title"] for c in changes] == ["bobs reminder"]
    # Bob cannot update/delete Alice's entity via sync: indistinguishable from nonexistent.
    r = bob.push([make_op("update", eid, {"title": "hax"}, base=1), make_op("delete", eid)])["results"]
    assert [x["status"] for x in r] == ["rejected", "rejected"]
    assert {x["error"]["code"] for x in r} == {"not_found"}
    assert Reminder.objects.get(pk=eid).title == "Pay rent"
    # Bob cannot create over Alice's UUID, and gets no information about it.
    r = bob.push([make_op("create", eid, create_data("take over"))])["results"][0]
    assert r["status"] == "rejected" and r["error"]["code"] == "entity_exists"
    assert Reminder.objects.get(pk=eid).owner_id == uuid.UUID(alice.user_id)
    # Bob cannot use Alice's device id.
    r = bob.client.get("/api/v1/sync/pull/", {"device_id": alice.device_id})
    assert r.status_code == 404
    r = bob.client.post(
        "/api/v1/sync/push/", {"device_id": alice.device_id, "operations": [make_op("delete", eid)]}
    )
    assert r.status_code == 404
    # Each user has an independent cursor space.
    assert alice.pull()["server_cursor"] == 1 and bob.pull()["server_cursor"] == 1


def test_7_missed_notifications_recover_via_pull(alice, alice_laptop):
    """WebSocket events are hints: a client that missed all of them converges via pull."""
    _, cursor = alice_laptop.pull_all()
    ids = [create(alice, f"r{i}")[0] for i in range(4)]
    alice.push([make_op("update", ids[0], {"title": "changed"}, base=1), make_op("delete", ids[1])])
    changes, new_cursor = alice_laptop.pull_all(cursor, limit=2)
    state = {}
    for c in changes:
        state[c["entity_id"]] = c["entity"]
    assert state[str(ids[0])]["title"] == "changed"
    assert state[str(ids[1])]["deleted_at"] is not None
    assert {state[str(i)]["title"] for i in ids[2:]} == {"r2", "r3"}
    assert new_cursor == alice.pull()["server_cursor"]


# --- pull / cursor behaviour --------------------------------------------------------------


def test_pull_pagination_is_complete_and_ordered(alice):
    for i in range(7):
        create(alice, f"r{i}")
    p1 = alice.pull(0, 3)
    assert p1["has_more"] and [c["seq"] for c in p1["changes"]] == [1, 2, 3] and p1["next_cursor"] == 3
    p3 = alice.pull(6, 3)
    assert not p3["has_more"] and [c["seq"] for c in p3["changes"]] == [7]
    empty = alice.pull(7)
    assert empty["changes"] == [] and empty["next_cursor"] == 7 and not empty["has_more"]


def test_changes_arriving_during_pagination_are_not_skipped(alice, alice_laptop):
    for i in range(4):
        create(alice, f"a{i}")
    page1 = alice_laptop.pull(0, 2)
    # New writes land between page requests, including an edit to an already-sent entity.
    first_id = page1["changes"][0]["entity_id"]
    late_id, _ = create(alice, "late")
    alice.push([make_op("update", first_id, {"title": "edited-mid-pagination"}, base=1)])
    seen = list(page1["changes"])
    cursor = page1["next_cursor"]
    while True:
        page = alice_laptop.pull(cursor, 2)
        seen += page["changes"]
        cursor = page["next_cursor"]
        if not page["has_more"]:
            break
    seqs = [c["seq"] for c in seen]
    assert seqs == list(range(1, 7))  # contiguous, nothing skipped, nothing repeated
    final = {c["entity_id"]: c["entity"] for c in seen}
    assert str(late_id) in final
    assert final[first_id]["title"] == "edited-mid-pagination"


def test_pull_cursor_validation(alice):
    create(alice)
    assert alice.pull(99, expect=400)["error"]["code"] == "invalid_cursor"
    r = alice.client.get("/api/v1/sync/pull/", {"cursor": -1})
    assert r.status_code == 400
    assert alice.client.get("/api/v1/sync/pull/", {"cursor": "abc"}).status_code == 400


def test_pull_limit_is_capped(alice, settings):
    settings.SYNC_MAX_PULL_LIMIT = 2
    for i in range(3):
        create(alice, f"r{i}")
    assert len(alice.pull(0, 500)["changes"]) == 2


def test_sync_change_has_no_reminder_content(alice):
    create(alice, "very private title", description="very private body")
    row = SyncChange.objects.get()
    blob = f"{row.entity_type}{row.operation}{row.changed_fields}"
    assert "private" not in blob


# --- push semantics -----------------------------------------------------------------------


def test_idempotency_key_reuse_with_different_request_rejected(alice):
    key = "shared-idem-key-1"
    a = make_op("create", uuid.uuid4(), create_data("one"), idempotency_key=key)
    b = make_op("create", uuid.uuid4(), create_data("two"), idempotency_key=key)
    res = alice.push([a, b])["results"]
    assert res[0]["status"] == "applied"
    assert res[1]["status"] == "rejected" and res[1]["error"]["code"] == "idempotency_key_reuse"
    assert Reminder.objects.count() == 1


def test_op_id_reuse_under_new_key_rejected(alice):
    eid = uuid.uuid4()
    op = make_op("create", eid, create_data())
    alice.push([op])
    again = dict(op, idempotency_key=str(uuid.uuid4()))
    r = alice.push([again])["results"][0]
    assert r["status"] == "rejected" and r["error"]["code"] == "op_id_reused"
    assert Reminder.objects.count() == 1


def test_duplicate_op_within_one_batch(alice):
    op = make_op("create", uuid.uuid4(), create_data())
    res = alice.push([op, op])["results"]
    assert [r["status"] for r in res] == ["applied", "already_applied"]
    assert Reminder.objects.count() == 1


def test_partial_batch_failure_gives_result_per_operation(alice):
    good_id = uuid.uuid4()
    ops = [
        make_op("create", good_id, create_data("ok")),
        make_op("create", uuid.uuid4(), {"title": "", "due_at": "nope", "timezone": "Mars/X"}),
        {"garbage": True},
        make_op("update", uuid.uuid4(), {"title": "x"}, base=1),
        make_op("create", uuid.uuid4(), create_data("also ok")),
    ]
    res = alice.push(ops)["results"]
    assert [r["status"] for r in res] == ["applied", "rejected", "rejected", "rejected", "applied"]
    assert [r["index"] for r in res] == [0, 1, 2, 3, 4]
    assert set(res[1]["error"]["fields"]) >= {"title", "due_at", "timezone"}
    assert res[2]["error"]["code"] == "validation_error"
    assert res[3]["error"]["code"] == "not_found"
    assert Reminder.objects.count() == 2


def test_server_managed_fields_cannot_be_pushed(alice):
    for bad in (
        {"revision": 50},
        {"owner": str(uuid.uuid4())},
        {"deleted_at": "2030-01-01T00:00:00Z"},
        {"id": str(uuid.uuid4())},
    ):
        r = alice.push([make_op("create", uuid.uuid4(), create_data(**bad))])["results"][0]
        assert r["status"] == "rejected", bad
        assert list(bad)[0] in r["error"]["fields"]
    assert Reminder.objects.count() == 0


def test_update_requires_base_revision_and_data(alice):
    eid, _ = create(alice)
    r = alice.push([make_op("update", eid, {"title": "x"})])["results"][0]
    assert r["status"] == "rejected" and "base_revision" in r["error"]["fields"]
    r = alice.push([make_op("update", eid, base=1)])["results"][0]
    assert r["status"] == "rejected" and "data" in r["error"]["fields"]
    r = alice.push([make_op("create", uuid.uuid4(), create_data(), base=1)])["results"][0]
    assert r["status"] == "rejected"


def test_create_with_existing_id_is_conflict_error_not_overwrite(alice):
    eid, _ = create(alice, "original")
    r = alice.push([make_op("create", eid, create_data("clobber"))])["results"][0]
    assert r["status"] == "rejected" and r["error"]["code"] == "entity_exists"
    assert Reminder.objects.get(pk=eid).title == "original"


def test_independent_field_edits_auto_merge(alice, alice_laptop):
    eid, _ = create(alice)
    alice.push([make_op("update", eid, {"title": "T-phone"}, base=1)])
    r = alice_laptop.push([make_op("update", eid, {"priority": 3}, base=1)])["results"][0]
    assert r["status"] == "applied" and r["auto_merged"] is True and r["revision"] == 3
    row = Reminder.objects.get(pk=eid)
    assert row.title == "T-phone" and row.priority == 3


def test_coupled_fields_never_auto_merge(alice, alice_laptop):
    eid, _ = create(alice)
    alice.push([make_op("update", eid, {"due_at": "2031-01-01T10:00:00+05:30"}, base=1)])
    # timezone is in the same group as due_at: changing it alone would silently re-interpret the time.
    r = alice_laptop.push([make_op("update", eid, {"timezone": "UTC"}, base=1)])["results"][0]
    assert r["status"] == "conflict"
    assert set(r["conflict"]["conflicting_fields"]) == {"due_at", "timezone", "all_day", "recurrence"}


def test_edit_after_remote_delete_conflicts(alice, alice_laptop):
    eid, _ = create(alice)
    alice.push([make_op("delete", eid)])
    r = alice_laptop.push([make_op("update", eid, {"title": "zombie"}, base=1)])["results"][0]
    assert r["status"] == "conflict" and r["conflict"]["reason"] == "deleted_on_server"
    assert r["conflict"]["server_entity"]["deleted_at"] is not None


def test_stale_delete_conflicts_but_fresh_delete_applies(alice, alice_laptop):
    eid, _ = create(alice)
    alice.push([make_op("update", eid, {"title": "newer"}, base=1)])
    r = alice_laptop.push([make_op("delete", eid, base=1)])["results"][0]
    assert r["status"] == "conflict"
    assert Reminder.objects.get(pk=eid).deleted_at is None
    r = alice_laptop.push([make_op("delete", eid, base=2)])["results"][0]
    assert r["status"] == "applied"


def test_conflict_result_is_not_remembered_so_retry_after_resolution_works(alice, alice_laptop):
    eid, _ = create(alice)
    alice.push([make_op("update", eid, {"title": "A"}, base=1)])
    op = make_op("update", eid, {"title": "B"}, base=1)
    assert alice_laptop.push([op])["results"][0]["status"] == "conflict"
    assert alice_laptop.push([op])["results"][0]["status"] == "conflict"  # still evaluated fresh
    assert SyncChange.objects.filter(op_id=op["op_id"]).count() == 0


def test_batch_limits_and_envelope_errors(alice, settings):
    settings.SYNC_MAX_PUSH_OPERATIONS = 2
    ops = [make_op("create", uuid.uuid4(), create_data()) for _ in range(3)]
    assert alice.push(ops, expect=413)["error"]["code"] == "batch_too_large"
    assert alice.push([], expect=400)
    r = alice.client.post("/api/v1/sync/push/", {"operations": ops[:1]})
    assert r.status_code == 400
    assert Reminder.objects.count() == 0


def test_revoked_device_push_forbidden(alice, alice_laptop):
    alice.client.delete(f"/api/v1/devices/{alice_laptop.device_id}/")
    r = alice.client.post(
        "/api/v1/sync/push/",
        {"device_id": alice_laptop.device_id, "operations": [make_op("create", uuid.uuid4(), create_data())]},
    )
    assert r.status_code == 403 and Reminder.objects.count() == 0


def test_complete_via_sync_update(alice):
    eid, _ = create(alice)
    r = alice.push([make_op("update", eid, {"is_completed": True}, base=1)])["results"][0]
    assert r["entity"]["is_completed"] and r["entity"]["completed_at"]


# --- ack / status / retention -------------------------------------------------------------


def test_ack_is_monotonic_and_bounded(alice):
    create(alice)
    create(alice, "b")
    url = "/api/v1/sync/ack/"
    assert alice.client.post(url, {"device_id": alice.device_id, "cursor": 2}).json() == {"acked_cursor": 2}
    assert alice.client.post(url, {"device_id": alice.device_id, "cursor": 1}).json() == {"acked_cursor": 2}
    assert alice.client.post(url, {"device_id": alice.device_id, "cursor": 99}).status_code == 400


def test_status_endpoint(alice, alice_laptop):
    create(alice)
    create(alice, "b")
    alice_laptop.client.post("/api/v1/sync/ack/", {"device_id": alice_laptop.device_id, "cursor": 1})
    s = alice_laptop.client.get("/api/v1/sync/status/", {"device_id": alice_laptop.device_id}).json()
    assert s["server_cursor"] == 2 and s["device_acked_cursor"] == 1 and s["pending_changes"] == 1
    assert alice_laptop.client.get("/api/v1/sync/status/").status_code == 400


def _age_tombstone(eid, days):
    Reminder.objects.filter(pk=eid).update(deleted_at=timezone.now() - timedelta(days=days))


def test_tombstone_kept_until_all_active_devices_ack(alice, alice_laptop):
    eid, _ = create(alice)
    alice.push([make_op("delete", eid)])
    _age_tombstone(eid, 200)
    # Laptop has not acked past the delete (seq 2): tombstone must survive compaction.
    alice.client.post("/api/v1/sync/ack/", {"device_id": alice.device_id, "cursor": 2})
    assert compact_all()["tombstones_purged"] == 0
    assert Reminder.objects.filter(pk=eid).exists()
    alice_laptop.client.post("/api/v1/sync/ack/", {"device_id": alice_laptop.device_id, "cursor": 2})
    assert compact_all()["tombstones_purged"] == 1
    assert not Reminder.objects.filter(pk=eid).exists()
    assert not SyncChange.objects.filter(entity_id=eid).exists()
    assert SyncState.objects.get(user_id=alice.user_id).compacted_through == 2


def test_recent_tombstone_never_purged(alice):
    eid, _ = create(alice)
    alice.push([make_op("delete", eid)])
    alice.client.post("/api/v1/sync/ack/", {"device_id": alice.device_id, "cursor": 2})
    _age_tombstone(eid, 5)
    assert compact_all()["tombstones_purged"] == 0


def test_revoked_and_stale_devices_do_not_block_compaction(alice, alice_laptop):
    eid, _ = create(alice)
    alice.push([make_op("delete", eid)])
    _age_tombstone(eid, 200)
    alice.client.post("/api/v1/sync/ack/", {"device_id": alice.device_id, "cursor": 2})
    alice.client.delete(f"/api/v1/devices/{alice_laptop.device_id}/")  # revoked, never acked
    assert compact_all()["tombstones_purged"] == 1


def test_stale_device_gets_cursor_expired_and_can_resync(alice, alice_laptop, settings):
    eid, _ = create(alice)
    keep, _ = create(alice, "keep")
    alice.push([make_op("delete", eid)])
    _age_tombstone(eid, 200)
    from apps.devices.models import RegisteredDevice

    RegisteredDevice.objects.filter(pk=alice_laptop.device_id).update(
        last_seen_at=timezone.now() - timedelta(days=200)
    )
    alice.client.post("/api/v1/sync/ack/", {"device_id": alice.device_id, "cursor": 3})
    compact_all()
    stale_cursor = 1  # laptop last saw only the first create
    r = alice_laptop.pull(stale_cursor, expect=410)
    assert r["error"]["code"] == "cursor_expired"
    assert r["error"]["details"]["compacted_through"] == 3
    changes, _ = alice_laptop.pull_all(0)  # full resync from zero
    assert [c["entity_id"] for c in changes] == [str(keep)]


def test_old_idempotency_records_purged(alice, settings):
    from apps.sync.models import IdempotencyRecord

    create(alice)
    IdempotencyRecord.objects.update(
        created_at=timezone.now() - timedelta(days=settings.IDEMPOTENCY_RETENTION_DAYS + 1)
    )
    assert compact_all()["idempotency_records_purged"] == 1


def test_device_cursor_row_created_on_ack(alice):
    alice.client.post("/api/v1/sync/ack/", {"device_id": alice.device_id, "cursor": 0})
    assert DeviceCursor.objects.filter(device_id=alice.device_id).exists()
