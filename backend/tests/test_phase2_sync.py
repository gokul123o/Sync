"""Phase 2 on the Phase 1 sync protocol: recurring series, occurrence overrides, snooze, tombstones."""

import uuid
from datetime import timedelta

import pytest
from django.utils import timezone

from apps.reminders.models import OCCURRENCE_NAMESPACE, OccurrenceOverride, Reminder
from apps.sync.models import SyncChange
from apps.sync.retention import compact_all
from tests.conftest import create_data, make_op, okey

pytestmark = pytest.mark.django_db
R = "/api/v1/reminders/"
LOCAL = "2030-01-21T09:00:00"


def series_data(**over):
    return create_data(
        "Daily meds-free walk",
        due_at="2030-01-18T09:00:00+05:30",
        recurrence={"rrule": "FREQ=DAILY"},
        **over,
    )


def occ_op(series_id, local, values, base=0, **over):
    eid = uuid.uuid5(OCCURRENCE_NAMESPACE, f"{series_id}:{local}")
    data = {"series_id": str(series_id), "original_start": local, **values}
    return make_op("update", eid, data, base=base, entity_type="occurrence", **over)


def push_series(actor):
    sid = uuid.uuid4()
    res = actor.push([make_op("create", sid, series_data())])["results"][0]
    assert res["status"] == "applied", res
    return sid


# ------------------------------------------------------------------ cross-device flows


def test_series_created_on_a_is_pulled_by_b(alice, alice_laptop):
    sid = push_series(alice)
    changes, _ = alice_laptop.pull_all()
    e = changes[0]["entity"]
    assert changes[0]["entity_type"] == "reminder" and e["id"] == str(sid)
    assert e["recurrence"] == {"rrule": "FREQ=DAILY", "exdates": []} and e["series_id"] == str(sid)


def test_occurrence_completed_on_a_reaches_b_via_pull(alice, alice_laptop):
    sid = push_series(alice)
    _, cursor = alice_laptop.pull_all()
    r = alice.client.post(f"{R}{sid}/occurrences/{okey(21)}/complete/")
    assert r.status_code == 200
    changes, _ = alice_laptop.pull_all(cursor)
    assert len(changes) == 1
    c = changes[0]
    assert c["entity_type"] == "occurrence" and c["operation"] == "create" and c["revision"] == 1
    assert c["origin_device_id"] == alice.device_id
    assert (
        c["entity_id"]
        == str(uuid.uuid5(OCCURRENCE_NAMESPACE, f"{sid}:{LOCAL}"))
        == c["entity"]["occurrence_id"]
    )
    assert c["entity"]["status"] == "completed" and c["entity"]["series_id"] == str(sid)
    assert c["entity"]["revision"] == 1 and c["entity"]["original_start"] == LOCAL


def test_occurrence_skip_pushed_from_b_reaches_a(alice, alice_laptop):
    sid = push_series(alice)
    _, cursor = alice.pull_all()
    res = alice_laptop.push([occ_op(sid, LOCAL, {"status": "skipped"})])["results"][0]
    assert res["status"] == "applied" and res["revision"] == 1 and res["change_seq"] == cursor + 1
    assert res["entity"]["status"] == "skipped"
    changes, _ = alice.pull_all(cursor)
    assert changes[0]["entity"]["status"] == "skipped"
    # A sees the same through the feed API.
    feed = alice.client.get(
        f"{R}{sid}/occurrences/",
        {"view": "window", "from": "2030-01-21T00:00:00Z", "to": "2030-01-22T00:00:00Z"},
    )
    assert feed.json()["results"][0]["status"] == "skipped"


def test_snooze_of_one_time_reminder_syncs(alice, alice_laptop):
    eid = uuid.uuid4()
    alice.push([make_op("create", eid, create_data())])
    _, cursor = alice_laptop.pull_all()
    r = alice.push([make_op("update", eid, {"snoozed_until": "2030-02-01T10:00:00Z"}, base=1)])["results"][0]
    assert r["status"] == "applied" and r["entity"]["snoozed_until"] == "2030-02-01T10:00:00Z"
    changes, _ = alice_laptop.pull_all(cursor)
    assert changes[0]["entity"]["snoozed_until"] == "2030-02-01T10:00:00Z"
    assert changes[0]["entity"]["due_at"] == r["entity"]["due_at"]  # original schedule untouched


def test_occurrence_snooze_pushed_and_pulled(alice, alice_laptop):
    sid = push_series(alice)
    alice.push([occ_op(sid, LOCAL, {"snoozed_until": "2030-01-21T08:00:00Z"})])
    changes, _ = alice_laptop.pull_all()
    ov = [c for c in changes if c["entity_type"] == "occurrence"][0]["entity"]
    assert ov["snoozed_until"] == "2030-01-21T08:00:00Z" and ov["is_snoozed"]
    assert ov["scheduled_at"] == "2030-01-21T03:30:00Z"
    assert Reminder.objects.get(pk=sid).revision == 1


def test_recurrence_change_on_b_reaches_a_and_conflicts_with_stale_schedule_edit(alice, alice_laptop):
    sid = push_series(alice)
    _, cursor = alice.pull_all()
    r = alice_laptop.push([make_op("update", sid, {"recurrence": {"rrule": "FREQ=WEEKLY"}}, base=1)])[
        "results"
    ][0]
    assert r["status"] == "applied" and r["entity"]["recurrence"]["rrule"] == "FREQ=WEEKLY"
    changes, _ = alice.pull_all(cursor)
    assert changes[0]["entity"]["recurrence"]["rrule"] == "FREQ=WEEKLY"
    # A, still on revision 1, moves the start: schedule fields conflict as a group.
    stale = alice.push([make_op("update", sid, {"due_at": "2030-01-18T10:00:00+05:30"}, base=1)])["results"][
        0
    ]
    assert stale["status"] == "conflict" and "recurrence" in stale["conflict"]["conflicting_fields"]
    assert stale["conflict"]["server_entity"]["recurrence"]["rrule"] == "FREQ=WEEKLY"
    # Title is independent of the schedule group: auto-merges.
    ok = alice.push([make_op("update", sid, {"title": "Renamed"}, base=1)])["results"][0]
    assert ok["status"] == "applied" and ok["auto_merged"] is True


def test_invalid_recurrence_rejected_via_sync(alice):
    sid = uuid.uuid4()
    for rec in ({"rrule": "FREQ=SECONDLY"}, {"rrule": "FREQ=WEEKLY;BYDAY=MO"}, "daily"):
        r = alice.push([make_op("create", sid, create_data(recurrence=rec))])["results"][0]
        assert (
            r["status"] == "rejected"
            and "recurrence" in r["error"]["fields"]
            or "due_at" in r["error"]["fields"]
        )
    assert Reminder.objects.count() == 0


def test_deleting_series_propagates_tombstone_and_blocks_occurrence_ops(alice, alice_laptop):
    sid = push_series(alice)
    alice_laptop.pull_all()
    _, cursor = alice.pull_all()
    alice.push([make_op("delete", sid)])
    changes, _ = alice_laptop.pull_all(cursor)
    assert changes[0]["operation"] == "delete" and changes[0]["entity"]["deleted_at"] is not None
    r = alice_laptop.push([occ_op(sid, LOCAL, {"status": "completed"})])["results"][0]
    assert r["status"] == "conflict" and r["conflict"]["reason"] == "deleted_on_server"
    assert OccurrenceOverride.objects.count() == 0


def test_tombstone_compaction_purges_series_overrides_and_their_changes(alice):
    sid = push_series(alice)
    alice.push([occ_op(sid, LOCAL, {"status": "completed"})])
    alice.push([make_op("delete", sid)])
    Reminder.objects.filter(pk=sid).update(deleted_at=timezone.now() - timedelta(days=200))
    last = alice.pull()["server_cursor"]
    alice.client.post("/api/v1/sync/ack/", {"device_id": alice.device_id, "cursor": last})
    assert compact_all()["tombstones_purged"] == 1
    assert not Reminder.objects.filter(pk=sid).exists() and OccurrenceOverride.objects.count() == 0
    assert SyncChange.objects.count() == 0
    assert alice.pull(0)["changes"] == []


# ------------------------------------------------------------------ idempotency, conflicts, validation


def test_retry_of_occurrence_op_does_not_duplicate(alice):
    sid = push_series(alice)
    op = occ_op(sid, LOCAL, {"status": "completed"})
    first = alice.push([op])["results"][0]
    again = alice.push([op])["results"][0]
    assert first["status"] == "applied" and again["status"] == "already_applied"
    assert again["revision"] == first["revision"] == 1
    assert OccurrenceOverride.objects.count() == 1
    assert SyncChange.objects.filter(entity_type="occurrence").count() == 1


def test_same_idempotency_key_different_occurrence_is_rejected(alice):
    sid = push_series(alice)
    a = occ_op(sid, LOCAL, {"status": "completed"}, idempotency_key="shared-key-123")
    b = occ_op(sid, "2030-01-22T09:00:00", {"status": "completed"}, idempotency_key="shared-key-123")
    res = alice.push([a, b])["results"]
    assert [r["status"] for r in res] == ["applied", "rejected"]
    assert res[1]["error"]["code"] == "idempotency_key_reuse"


def test_stale_occurrence_op_conflicts_and_merges_disjoint_fields(alice, alice_laptop):
    sid = push_series(alice)
    alice.push([occ_op(sid, LOCAL, {"title": "Phone title"}, base=0)])
    stale = alice_laptop.push([occ_op(sid, LOCAL, {"title": "Laptop title"}, base=0)])["results"][0]
    assert stale["status"] == "conflict" and stale["conflict"]["reason"] == "stale_revision"
    assert stale["conflict"]["conflicting_fields"] == ["title"]
    assert stale["conflict"]["server_revision"] == 1
    assert stale["conflict"]["server_entity"]["title"] == "Phone title"
    merged = alice_laptop.push([occ_op(sid, LOCAL, {"priority": 3}, base=0)])["results"][0]
    assert merged["status"] == "applied" and merged["auto_merged"] and merged["revision"] == 2
    row = OccurrenceOverride.objects.get()
    assert row.title == "Phone title" and row.priority == 3


def test_conflicting_complete_vs_skip_between_devices(alice, alice_laptop):
    sid = push_series(alice)
    alice.push([occ_op(sid, LOCAL, {"status": "skipped"})])
    r = alice_laptop.push([occ_op(sid, LOCAL, {"status": "completed"}, base=0)])["results"][0]
    assert r["status"] == "conflict" and r["conflict"]["server_entity"]["status"] == "skipped"


@pytest.mark.parametrize(
    "mutate,code_or_field",
    [
        (lambda op: op["data"].update(original_start="2030-01-21T10:00:00"), "occurrence_id_mismatch"),
        (lambda op: op["data"].pop("series_id"), "data"),
        (lambda op: op["data"].update(revision=5), "revision"),
        (lambda op: op["data"].update(status="weird"), "status"),
        (lambda op: op.update(type="create"), "type"),
        (lambda op: op.update(type="delete"), "type"),
        (lambda op: op.pop("base_revision"), "base_revision"),
    ],
)
def test_malformed_occurrence_ops_are_rejected(alice, mutate, code_or_field):
    sid = push_series(alice)
    op = occ_op(sid, LOCAL, {"status": "completed"})
    mutate(op)
    r = alice.push([op])["results"][0]
    assert r["status"] == "rejected", r
    blob = str(r["error"])
    assert code_or_field in blob
    assert OccurrenceOverride.objects.count() == 0


def test_occurrence_op_for_a_non_occurrence_time_is_rejected(alice):
    sid = push_series(alice)
    r = alice.push([occ_op(sid, "2030-01-21T10:30:00", {"status": "completed"})])["results"][0]
    assert r["status"] == "rejected" and r["error"]["code"] == "not_an_occurrence"


def test_occurrence_op_on_one_time_reminder_is_rejected(alice):
    eid = uuid.uuid4()
    alice.push([make_op("create", eid, create_data())])
    r = alice.push([occ_op(eid, "2030-01-15T09:00:00", {"status": "completed"})])["results"][0]
    assert r["status"] == "rejected" and r["error"]["code"] == "not_recurring"


def test_user_cannot_push_occurrence_ops_for_another_users_series(alice, bob):
    sid = push_series(alice)
    r = bob.push([occ_op(sid, LOCAL, {"status": "completed"})])["results"][0]
    assert r["status"] == "rejected" and r["error"]["code"] == "not_found"
    assert OccurrenceOverride.objects.count() == 0
    assert bob.pull()["changes"] == []
    alice.push([occ_op(sid, LOCAL, {"status": "completed"})])
    assert bob.pull()["changes"] == [] and bob.pull()["server_cursor"] == 0


def test_reminder_update_base_revision_zero_still_rejected(alice):
    eid = uuid.uuid4()
    alice.push([make_op("create", eid, create_data())])
    r = alice.push([make_op("update", eid, {"title": "x"}, base=0)])["results"][0]
    assert r["status"] == "rejected" and "base_revision" in r["error"]["fields"]


# ------------------------------------------------------------------ offline reconciliation


def test_offline_batch_uploaded_after_reconnect_and_other_device_converges(alice, alice_laptop):
    """Device A was offline: it queued a create, an edit, an occurrence completion and a snooze."""
    sid, one = uuid.uuid4(), uuid.uuid4()
    batch = [
        make_op("create", sid, series_data()),
        make_op("create", one, create_data("one-time", due_at="2030-03-01T09:00:00+05:30")),
        occ_op(sid, LOCAL, {"status": "completed"}),
        occ_op(sid, "2030-01-22T09:00:00", {"snoozed_until": "2030-01-22T05:00:00Z"}),
        make_op("update", one, {"snoozed_until": "2030-03-01T05:00:00Z"}, base=1),
        make_op("update", sid, {"title": "Renamed offline"}, base=1),
    ]
    res = alice.push(batch)["results"]
    assert [r["status"] for r in res] == ["applied"] * 6
    # Whole batch retried after a lost response: nothing is duplicated.
    again = alice.push(batch)["results"]
    assert [r["status"] for r in again] == ["already_applied"] * 6
    assert (
        SyncChange.objects.count() == 6
        and Reminder.objects.count() == 2
        and OccurrenceOverride.objects.count() == 2
    )
    changes, cursor = alice_laptop.pull_all(limit=2)  # paginated, mixed entity types
    assert [c["seq"] for c in changes] == list(range(1, 7)) and cursor == 6
    types = [c["entity_type"] for c in changes]
    assert types.count("occurrence") == 2 and types.count("reminder") == 4


def test_changes_during_pagination_with_mixed_entities_are_not_skipped(alice, alice_laptop):
    sid = push_series(alice)
    page1 = alice_laptop.pull(0, 1)
    alice.push([occ_op(sid, LOCAL, {"status": "completed"})])
    alice.client.post(f"/api/v1/reminders/{sid}/occurrences/{okey(22)}/skip/")
    seen, cursor = list(page1["changes"]), page1["next_cursor"]
    while True:
        p = alice_laptop.pull(cursor, 1)
        seen += p["changes"]
        cursor = p["next_cursor"]
        if not p["has_more"]:
            break
    assert [c["seq"] for c in seen] == [1, 2, 3]
    assert [c["entity"]["status"] for c in seen if c["entity_type"] == "occurrence"] == [
        "completed",
        "skipped",
    ]


def test_occurrence_change_log_has_no_content(alice):
    sid = push_series(alice)
    alice.push([occ_op(sid, LOCAL, {"title": "very private secret", "description": "secret body"})])
    row = SyncChange.objects.get(entity_type="occurrence")
    assert "secret" not in f"{row.changed_fields}{row.entity_type}{row.operation}"
