import uuid
from datetime import timedelta
from unittest import mock

import pytest
from django.db import IntegrityError, transaction
from django.utils import timezone

from apps.accounts.models import User
from apps.reminders.models import Reminder
from apps.sync.models import SyncChange
from tests.conftest import DUE, create_data

pytestmark = pytest.mark.django_db
URL = "/api/v1/reminders/"


def make(actor, **over):
    r = actor.client.post(URL, create_data(**over))
    assert r.status_code == 201, r.content
    return r.json()


def test_create_returns_server_managed_fields(alice):
    body = make(alice)
    assert body["revision"] == 1
    assert uuid.UUID(body["id"])
    assert body["due_at"] == "2030-01-15T03:30:00Z"  # stored as UTC instant
    assert body["timezone"] == "Asia/Kolkata"  # intended local zone preserved
    assert body["is_completed"] is False and body["completed_at"] is None
    assert (
        SyncChange.objects.filter(user_id=alice.user_id, entity_id=body["id"], operation="create").count()
        == 1
    )


def test_retrieve_list_and_pagination(alice):
    for i in range(5):
        make(alice, title=f"r{i}")
    page = alice.client.get(URL, {"limit": 2}).json()
    assert page["count"] == 5 and len(page["results"]) == 2 and page["next"]
    one = page["results"][0]
    assert alice.client.get(f"{URL}{one['id']}/").json()["id"] == one["id"]
    seen = []
    url = f"{URL}?limit=2"
    while url:
        d = alice.client.get(url).json()
        seen += [x["id"] for x in d["results"]]
        url = d["next"]
    assert len(seen) == len(set(seen)) == 5


def test_list_filters(alice):
    a = make(alice, title="done")
    make(alice, title="open")
    alice.client.post(f"{URL}{a['id']}/complete/")
    assert [x["title"] for x in alice.client.get(URL, {"completed": "true"}).json()["results"]] == ["done"]
    assert [x["title"] for x in alice.client.get(URL, {"completed": "false"}).json()["results"]] == ["open"]
    assert alice.client.get(URL, {"due_after": "2031-01-01T00:00:00Z"}).json()["count"] == 0


def test_patch_put_require_base_revision(alice):
    r = make(alice)
    assert alice.client.patch(f"{URL}{r['id']}/", {"title": "x"}).status_code == 428
    assert alice.client.put(f"{URL}{r['id']}/", create_data("x")).status_code == 428


def test_patch_and_put(alice):
    r = make(alice)
    p = alice.client.patch(f"{URL}{r['id']}/", {"title": "New", "base_revision": 1})
    assert p.status_code == 200 and p.json()["title"] == "New" and p.json()["revision"] == 2
    u = alice.client.put(f"{URL}{r['id']}/", create_data("Full", priority=3), HTTP_IF_MATCH='"2"')
    assert u.status_code == 200 and u.json()["revision"] == 3 and u.json()["priority"] == 3


def test_noop_patch_does_not_bump_revision(alice):
    r = make(alice)
    p = alice.client.patch(f"{URL}{r['id']}/", {"title": r["title"], "base_revision": 1})
    assert p.json()["revision"] == 1


def test_stale_patch_conflicts_and_preserves_server_version(alice):
    r = make(alice)
    alice.client.patch(f"{URL}{r['id']}/", {"title": "Server wins", "base_revision": 1})
    c = alice.client.patch(f"{URL}{r['id']}/", {"title": "Stale edit", "base_revision": 1})
    assert c.status_code == 409
    err = c.json()["error"]
    assert err["code"] == "revision_conflict"
    assert err["details"]["server_entity"]["title"] == "Server wins"
    assert err["details"]["conflicting_fields"] == ["title"]
    assert Reminder.objects.get(pk=r["id"]).title == "Server wins"


def test_stale_patch_disjoint_fields_auto_merges(alice):
    r = make(alice)
    alice.client.patch(f"{URL}{r['id']}/", {"title": "T2", "base_revision": 1})
    m = alice.client.patch(f"{URL}{r['id']}/", {"priority": 3, "base_revision": 1})
    assert m.status_code == 200
    assert m.json()["title"] == "T2" and m.json()["priority"] == 3 and m.json()["revision"] == 3


def test_base_revision_ahead_rejected(alice):
    r = make(alice)
    assert alice.client.patch(f"{URL}{r['id']}/", {"title": "x", "base_revision": 9}).status_code == 400


def test_complete_and_reopen(alice):
    r = make(alice)
    c = alice.client.post(f"{URL}{r['id']}/complete/").json()
    assert c["is_completed"] and c["completed_at"] and c["revision"] == 2
    again = alice.client.post(f"{URL}{r['id']}/complete/").json()
    assert again["revision"] == 2  # idempotent
    o = alice.client.post(f"{URL}{r['id']}/reopen/").json()
    assert not o["is_completed"] and o["completed_at"] is None and o["revision"] == 3


def test_soft_delete_and_tombstone(alice):
    r = make(alice, description="secret details")
    assert alice.client.delete(f"{URL}{r['id']}/").status_code == 204
    assert alice.client.get(f"{URL}{r['id']}/").status_code == 404
    assert alice.client.get(URL).json()["count"] == 0
    assert alice.client.delete(f"{URL}{r['id']}/").status_code == 204  # idempotent
    row = Reminder.objects.get(pk=r["id"])
    assert row.deleted_at is not None and row.description == "" and row.revision == 2
    assert SyncChange.objects.filter(entity_id=r["id"], operation="delete").count() == 1
    assert alice.client.patch(f"{URL}{r['id']}/", {"title": "x", "base_revision": 2}).status_code == 404


@pytest.mark.parametrize(
    "payload,field",
    [
        ({"title": "", "due_at": DUE, "timezone": "UTC"}, "title"),
        ({"due_at": DUE, "timezone": "UTC"}, "title"),
        ({"title": "x", "due_at": "2030-01-15T09:00:00", "timezone": "UTC"}, "due_at"),  # naive
        ({"title": "x", "due_at": "garbage", "timezone": "UTC"}, "due_at"),
        ({"title": "x", "due_at": DUE, "timezone": "Mars/Base"}, "timezone"),
        ({"title": "x", "due_at": DUE, "timezone": "UTC", "priority": 9}, "priority"),
        ({"title": "x" * 201, "due_at": DUE, "timezone": "UTC"}, "title"),
        ({"title": "x", "due_at": DUE, "timezone": "UTC", "recurrence": "daily"}, "recurrence"),
        ({"title": "x", "due_at": DUE, "timezone": "UTC", "all_day": True}, "due_at"),  # not midnight
        ({"title": "x", "due_at": DUE, "timezone": "UTC", "owner": str(uuid.uuid4())}, "owner"),
        ({"title": "x", "due_at": DUE, "timezone": "UTC", "revision": 99}, "revision"),
        ({"title": "x", "due_at": DUE, "timezone": "UTC", "id": str(uuid.uuid4())}, "id"),
        ({"title": "x", "due_at": DUE, "timezone": "UTC", "completed_at": DUE}, "completed_at"),
    ],
)
def test_invalid_payloads(alice, payload, field):
    r = alice.client.post(URL, payload)
    assert r.status_code == 400
    assert r.json()["error"]["code"] == "validation_error"
    assert field in r.json()["error"]["details"]
    assert Reminder.objects.count() == 0


def test_all_day_at_local_midnight_ok(alice):
    r = alice.client.post(
        URL,
        {
            "title": "Holiday",
            "due_at": "2030-03-01T00:00:00+05:30",
            "timezone": "Asia/Kolkata",
            "all_day": True,
        },
    )
    assert r.status_code == 201


def test_non_object_body_rejected(alice):
    assert alice.client.post(URL, [1, 2]).status_code == 400


def test_user_isolation(alice, bob):
    r = make(alice)
    for call in (
        lambda: bob.client.get(f"{URL}{r['id']}/"),
        lambda: bob.client.patch(f"{URL}{r['id']}/", {"title": "hax", "base_revision": 1}),
        lambda: bob.client.put(f"{URL}{r['id']}/", create_data("hax"), HTTP_IF_MATCH="1"),
        lambda: bob.client.delete(f"{URL}{r['id']}/"),
        lambda: bob.client.post(f"{URL}{r['id']}/complete/"),
        lambda: bob.client.post(f"{URL}{r['id']}/reopen/"),
    ):
        assert call().status_code == 404
    assert bob.client.get(URL).json()["count"] == 0
    row = Reminder.objects.get(pk=r["id"])
    assert row.title == "Pay rent" and row.revision == 1 and row.deleted_at is None
    assert SyncChange.objects.filter(user_id=bob.user_id).count() == 0


def test_idempotency_key_header_replays_create(alice):
    key = {"HTTP_IDEMPOTENCY_KEY": "abcdefgh-1"}
    a = alice.client.post(URL, create_data(), **key)
    b = alice.client.post(URL, create_data(), **key)
    assert a.status_code == b.status_code == 201
    assert a.json() == b.json() and b["Idempotent-Replay"] == "true"
    assert Reminder.objects.count() == 1
    assert SyncChange.objects.count() == 1


def test_idempotency_key_misuse_rejected(alice):
    key = {"HTTP_IDEMPOTENCY_KEY": "abcdefgh-2"}
    assert alice.client.post(URL, create_data("one"), **key).status_code == 201
    r = alice.client.post(URL, create_data("two"), **key)
    assert r.status_code == 422 and r.json()["error"]["code"] == "idempotency_key_reuse"
    assert Reminder.objects.count() == 1


def test_idempotency_keys_are_per_user(alice, bob):
    key = {"HTTP_IDEMPOTENCY_KEY": "shared-key-1"}
    assert alice.client.post(URL, create_data("a"), **key).status_code == 201
    r = bob.client.post(URL, create_data("b"), **key)
    assert r.status_code == 201 and "Idempotent-Replay" not in r
    assert Reminder.objects.count() == 2


def test_failed_attempt_leaves_key_reusable(alice):
    key = {"HTTP_IDEMPOTENCY_KEY": "retry-key-1"}
    r = make(alice)
    bad = alice.client.patch(f"{URL}{r['id']}/", {"title": "", "base_revision": 1}, **key)
    assert bad.status_code == 400
    ok = alice.client.patch(f"{URL}{r['id']}/", {"title": "fixed", "base_revision": 1}, **key)
    assert ok.status_code == 200


def test_short_idempotency_key_rejected(alice):
    assert alice.client.post(URL, create_data(), HTTP_IDEMPOTENCY_KEY="x").status_code == 400


def test_mutation_and_sync_event_roll_back_together(alice):
    """If writing the change log fails, the reminder row must not persist."""
    with mock.patch("apps.reminders.services.record_change", side_effect=RuntimeError("boom")):
        alice.client.raise_request_exception = False
        r = alice.client.post(URL, create_data())
    assert r.status_code == 500
    assert Reminder.objects.count() == 0
    assert SyncChange.objects.count() == 0


def test_update_rolls_back_with_failed_change_log(alice):
    r = make(alice)
    with mock.patch("apps.reminders.services.record_change", side_effect=RuntimeError("boom")):
        alice.client.raise_request_exception = False
        resp = alice.client.patch(f"{URL}{r['id']}/", {"title": "lost", "base_revision": 1})
    assert resp.status_code == 500
    row = Reminder.objects.get(pk=r["id"])
    assert row.title == "Pay rent" and row.revision == 1


# ---- database constraints (bypass serializers on purpose) ----


def _raw(owner, **over):
    base = dict(owner=owner, title="t", due_at=timezone.now() + timedelta(days=1), timezone="UTC")
    base.update(over)
    return Reminder(**base)


@pytest.mark.parametrize(
    "over",
    [
        {"is_completed": True, "completed_at": None},
        {"is_completed": False, "completed_at": timezone.now()},
        {"title": ""},
        {"priority": 7},
        {"revision": 0},
    ],
)
def test_db_constraints_reject_bad_rows(alice, over):
    user = User.objects.get(pk=alice.user_id)
    with pytest.raises(IntegrityError), transaction.atomic():
        _raw(user, **over).save()


def test_db_unique_sync_seq_and_op_id(alice):
    user = User.objects.get(pk=alice.user_id)
    eid = uuid.uuid4()
    SyncChange.objects.create(
        user=user, seq=1, entity_type="reminder", entity_id=eid, operation="create", revision=1
    )
    with pytest.raises(IntegrityError), transaction.atomic():
        SyncChange.objects.create(
            user=user, seq=1, entity_type="reminder", entity_id=eid, operation="update", revision=2
        )
    op = uuid.uuid4()
    SyncChange.objects.create(
        user=user, seq=2, entity_type="reminder", entity_id=eid, operation="update", revision=2, op_id=op
    )
    with pytest.raises(IntegrityError), transaction.atomic():
        SyncChange.objects.create(
            user=user, seq=3, entity_type="reminder", entity_id=eid, operation="update", revision=3, op_id=op
        )


def test_db_unique_idempotency_key(alice):
    from apps.sync.models import IdempotencyRecord

    user = User.objects.get(pk=alice.user_id)
    IdempotencyRecord.objects.create(user=user, scope="s", key="k", request_fingerprint="f")
    with pytest.raises(IntegrityError), transaction.atomic():
        IdempotencyRecord.objects.create(user=user, scope="s", key="k", request_fingerprint="g")
