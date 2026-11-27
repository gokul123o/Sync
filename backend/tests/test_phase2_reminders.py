"""Phase 2: new reminder fields, state transitions, snooze, reschedule, list filters."""

from datetime import timedelta

import pytest

from apps.reminders.models import Reminder
from apps.sync.models import SyncChange
from tests.conftest import NOW, create_data, make_series

pytestmark = pytest.mark.django_db
URL = "/api/v1/reminders/"


def make(actor, **over):
    r = actor.client.post(URL, create_data(**over))
    assert r.status_code == 201, r.content
    return r.json()


def iso(dt):
    return dt.isoformat().replace("+00:00", "Z")


# ------------------------------------------------------------------ fields


def test_new_fields_category_status_series_id(alice):
    r = make(alice, category="  Home  ", priority=2)
    assert r["category"] == "Home" and r["priority"] == 2
    assert r["status"] == "active" and r["series_id"] is None and r["snoozed_until"] is None
    p = alice.client.patch(f"{URL}{r['id']}/", {"category": "Work", "base_revision": 1})
    assert p.json()["category"] == "Work"


@pytest.mark.parametrize(
    "bad",
    [
        {"status": "completed"},
        {"series_id": "00000000-0000-0000-0000-000000000000"},
        {"category": "x" * 51},
        {"category": "bad\x00char"},
    ],
)
def test_invalid_new_field_input(alice, bad):
    assert alice.client.post(URL, create_data(**bad)).status_code == 400


def test_status_follows_completion(alice):
    r = make(alice)
    done = alice.client.post(f"{URL}{r['id']}/complete/").json()
    assert done["status"] == "completed" and done["is_completed"] is True
    assert alice.client.post(f"{URL}{r['id']}/reopen/").json()["status"] == "active"


# ------------------------------------------------------------------ recurrence on the series master


def test_create_recurring_returns_canonical_rule_and_series_id(alice):
    r = alice.client.post(
        URL,
        create_data(
            due_at="2030-01-14T09:00:00+05:30",
            recurrence={"rrule": "freq=weekly;byday=we,mo", "exdates": ["2030-02-04", "2030-01-21"]},
        ),
    )
    body = r.json()
    assert r.status_code == 201
    assert body["recurrence"] == {"rrule": "FREQ=WEEKLY;BYDAY=MO,WE", "exdates": ["2030-01-21", "2030-02-04"]}
    assert body["series_id"] == body["id"]


@pytest.mark.parametrize(
    "rule,field",
    [
        ({"rrule": "FREQ=HOURLY"}, "recurrence"),
        ({"rrule": "FREQ=DAILY;COUNT=2;UNTIL=20300201"}, "recurrence"),
        ({"rrule": "FREQ=WEEKLY;BYDAY=MO"}, "due_at"),  # DUE is a Tuesday
        ("daily", "recurrence"),
        ({}, "recurrence"),
    ],
)
def test_invalid_recurrence_rejected(alice, rule, field):
    r = alice.client.post(URL, create_data(recurrence=rule))
    assert r.status_code == 400 and field in r.json()["error"]["details"]
    assert Reminder.objects.count() == 0


def test_series_cannot_be_completed_directly(alice):
    s = make_series(alice)
    r = alice.client.post(f"{URL}{s['id']}/complete/")
    assert r.status_code == 409 and r.json()["error"]["code"] == "invalid_transition"
    assert (
        alice.client.post(URL, create_data(recurrence={"rrule": "FREQ=DAILY"}, is_completed=True)).status_code
        == 400
    )


def test_changing_timezone_rechecks_rule_against_start(alice):
    s = make_series(alice, rrule="FREQ=WEEKLY;BYDAY=TU", start="2030-01-15T09:00:00+05:30")
    # 09:00+05:30 is Tuesday 03:30Z; in Los Angeles that instant is Monday: rule would no longer match.
    r = alice.client.patch(f"{URL}{s['id']}/", {"timezone": "America/Los_Angeles", "base_revision": 1})
    assert r.status_code == 400 and "due_at" in r.json()["error"]["details"]


def test_removing_recurrence_makes_one_time(alice):
    s = make_series(alice)
    r = alice.client.patch(f"{URL}{s['id']}/", {"recurrence": None, "base_revision": 1})
    assert r.status_code == 200 and r.json()["series_id"] is None


# ------------------------------------------------------------------ snooze


def test_snooze_by_duration_keeps_original_due_at(alice, frozen_now):
    r = make(alice)
    s = alice.client.post(f"{URL}{r['id']}/snooze/", {"duration_minutes": 30})
    assert s.status_code == 200, s.content
    body = s.json()
    assert body["snoozed_until"] == iso(NOW + timedelta(minutes=30))
    assert body["due_at"] == r["due_at"] and body["revision"] == 2
    ch = SyncChange.objects.filter(entity_id=r["id"]).order_by("seq").last()
    assert ch.operation == "update" and ch.changed_fields == ["snoozed_until"]


def test_snooze_until_instant_and_local_time(alice, frozen_now):
    r = make(alice, timezone="America/New_York", due_at="2030-03-10T09:00:00-05:00")
    a = alice.client.post(f"{URL}{r['id']}/snooze/", {"until": "2030-01-21T10:00:00+05:30"})
    assert a.json()["snoozed_until"] == "2030-01-21T04:30:00Z"
    # 02:30 local does not exist on 2030-03-10 in New York: shifted forward -> 03:30 EDT = 07:30Z.
    b = alice.client.post(f"{URL}{r['id']}/snooze/", {"until_local": "2030-03-10T02:30:00"})
    assert b.json()["snoozed_until"] == "2030-03-10T07:30:00Z"
    c = alice.client.post(f"{URL}{r['id']}/snooze/", {"until_local": "2030-03-11T09:00:00"})
    assert c.json()["snoozed_until"] == "2030-03-11T13:00:00Z"  # EDT now


@pytest.mark.parametrize(
    "body",
    [
        {},
        {"duration_minutes": 5, "until": "2030-01-21T10:00:00+00:00"},
        {"duration_minutes": 0},
        {"duration_minutes": 60 * 24 * 31},
        {"until": "2030-01-19T10:00:00+00:00"},  # in the past
        {"until": "2030-01-21T10:00:00"},  # naive
        {"until": "2032-01-21T10:00:00+00:00"},  # > 366 days
        {"until_local": "not a date"},
        {"until_local": "2030-01-21T10:00:00+05:30"},
    ],
)
def test_snooze_validation(alice, frozen_now, body):
    r = make(alice)
    resp = alice.client.post(f"{URL}{r['id']}/snooze/", body)
    assert resp.status_code == 400, resp.content
    assert Reminder.objects.get(pk=r["id"]).snoozed_until is None


def test_cannot_snooze_completed_and_completion_clears_snooze(alice, frozen_now):
    r = make(alice)
    alice.client.post(f"{URL}{r['id']}/snooze/", {"duration_minutes": 10})
    done = alice.client.post(f"{URL}{r['id']}/complete/").json()
    assert done["snoozed_until"] is None and done["is_completed"]
    resp = alice.client.post(f"{URL}{r['id']}/snooze/", {"duration_minutes": 10})
    assert resp.status_code == 409 and resp.json()["error"]["code"] == "invalid_transition"


def test_snooze_retry_is_idempotent(alice, frozen_now):
    r = make(alice)
    hdr = {"HTTP_IDEMPOTENCY_KEY": "snooze-retry-1"}
    a = alice.client.post(f"{URL}{r['id']}/snooze/", {"duration_minutes": 30}, **hdr)
    frozen_now["now"] = NOW + timedelta(minutes=5)  # time passes between retries
    b = alice.client.post(f"{URL}{r['id']}/snooze/", {"duration_minutes": 30}, **hdr)
    assert a.json() == b.json() and b["Idempotent-Replay"] == "true"
    assert SyncChange.objects.filter(entity_id=r["id"], operation="update").count() == 1
    # Same absolute target without a key is a no-op, not a new revision.
    t = a.json()["snoozed_until"]
    c = alice.client.post(f"{URL}{r['id']}/snooze/", {"until": t})
    assert c.json()["revision"] == 2


def test_snoozing_a_series_requires_an_occurrence(alice, frozen_now):
    s = make_series(alice)
    r = alice.client.post(f"{URL}{s['id']}/snooze/", {"duration_minutes": 10})
    assert r.status_code == 400 and r.json()["error"]["code"] == "series_requires_occurrence"


def test_snooze_other_users_reminder_404(alice, bob, frozen_now):
    r = make(alice)
    assert bob.client.post(f"{URL}{r['id']}/snooze/", {"duration_minutes": 10}).status_code == 404


def test_snooze_stale_base_revision_conflicts(alice, frozen_now):
    r = make(alice)
    alice.client.patch(f"{URL}{r['id']}/", {"title": "edit", "is_completed": True, "base_revision": 1})
    resp = alice.client.post(f"{URL}{r['id']}/snooze/", {"duration_minutes": 10}, HTTP_IF_MATCH="1")
    assert resp.status_code == 409 and resp.json()["error"]["code"] == "revision_conflict"


# ------------------------------------------------------------------ reschedule


def test_reschedule_one_time_clears_snooze(alice, frozen_now):
    r = make(alice)
    alice.client.post(f"{URL}{r['id']}/snooze/", {"duration_minutes": 10})
    resp = alice.client.post(
        f"{URL}{r['id']}/reschedule/",
        {"due_at": "2030-02-01T18:00:00+05:30", "base_revision": 2},
    )
    assert resp.status_code == 200, resp.content
    body = resp.json()
    assert (
        body["due_at"] == "2030-02-01T12:30:00Z" and body["snoozed_until"] is None and body["revision"] == 3
    )


def test_reschedule_requires_base_revision_and_valid_input(alice):
    r = make(alice)
    assert (
        alice.client.post(f"{URL}{r['id']}/reschedule/", {"due_at": "2030-02-01T18:00:00+05:30"}).status_code
        == 428
    )
    for body in (
        {},
        {"due_at": "2030-02-01T18:00:00"},
        {"due_at": "2030-02-01T18:00:00+05:30", "timezone": "Mars/X"},
    ):
        assert (
            alice.client.post(f"{URL}{r['id']}/reschedule/", {**body, "base_revision": 1}).status_code == 400
        )


def test_reschedule_can_change_timezone_and_all_day(alice):
    r = make(alice)
    resp = alice.client.post(
        f"{URL}{r['id']}/reschedule/",
        {"due_at": "2030-02-01T00:00:00+00:00", "timezone": "UTC", "all_day": True, "base_revision": 1},
    )
    assert resp.status_code == 200 and resp.json()["all_day"] is True and resp.json()["timezone"] == "UTC"


def test_reschedule_completed_is_invalid_transition(alice):
    r = make(alice)
    alice.client.post(f"{URL}{r['id']}/complete/")
    resp = alice.client.post(
        f"{URL}{r['id']}/reschedule/", {"due_at": "2030-02-01T18:00:00+05:30", "base_revision": 2}
    )
    assert resp.status_code == 409 and resp.json()["error"]["code"] == "invalid_transition"


def test_reschedule_series_start_must_stay_on_rule(alice):
    s = make_series(alice, rrule="FREQ=WEEKLY;BYDAY=TU", start="2030-01-15T09:00:00+05:30")
    bad = alice.client.post(
        f"{URL}{s['id']}/reschedule/", {"due_at": "2030-01-16T09:00:00+05:30", "base_revision": 1}
    )
    assert bad.status_code == 400 and "due_at" in bad.json()["error"]["details"]
    ok = alice.client.post(
        f"{URL}{s['id']}/reschedule/", {"due_at": "2030-01-22T10:30:00+05:30", "base_revision": 1}
    )
    assert ok.status_code == 200 and ok.json()["recurrence"]["rrule"] == "FREQ=WEEKLY;BYDAY=TU"


def test_reschedule_stale_conflict_returns_server_version(alice):
    r = make(alice)
    alice.client.post(
        f"{URL}{r['id']}/reschedule/", {"due_at": "2030-02-01T18:00:00+05:30", "base_revision": 1}
    )
    resp = alice.client.post(
        f"{URL}{r['id']}/reschedule/", {"due_at": "2030-03-01T18:00:00+05:30", "base_revision": 1}
    )
    assert resp.status_code == 409
    d = resp.json()["error"]["details"]
    assert d["server_revision"] == 2 and d["server_entity"]["due_at"] == "2030-02-01T12:30:00Z"
    assert "due_at" in d["conflicting_fields"]


# ------------------------------------------------------------------ list filters


def test_list_filters_and_ordering(alice):
    a = make(alice, title="a", category="Home", priority=0, due_at="2030-03-01T09:00:00+05:30")
    make(alice, title="b", category="work", priority=3, due_at="2030-02-01T09:00:00+05:30")
    make_series(alice, title="c", category="Home")
    alice.client.post(f"{URL}{a['id']}/complete/")

    def titles(**q):
        return [x["title"] for x in alice.client.get(URL, q).json()["results"]]

    assert sorted(titles(category="home")) == ["a", "c"]
    assert titles(category="WORK") == ["b"]
    assert titles(priority=3) == ["b"]
    assert titles(status="completed") == ["a"]
    assert sorted(titles(status="active")) == ["b", "c"]
    assert titles(recurring="true") == ["c"]
    assert sorted(titles(recurring="false")) == ["a", "b"]
    assert titles(ordering="-priority")[0] == "b"
    assert titles(ordering="due_at")[0] == "c"
    assert alice.client.get(URL, {"priority": 9}).status_code == 400
    assert alice.client.get(URL, {"status": "deleted"}).status_code == 400
    assert alice.client.get(URL, {"ordering": "owner"}).status_code == 400


def test_list_pagination_bounds(alice):
    for i in range(3):
        make(alice, title=f"r{i}")
    assert alice.client.get(URL, {"limit": 2}).json()["count"] == 3
    assert len(alice.client.get(URL, {"limit": 9999}).json()["results"]) == 3  # clamped, not an error


def test_list_query_count_is_constant(alice, django_assert_max_num_queries):
    for i in range(15):
        make(alice, title=f"r{i}", category="c")
    for i in range(5):
        make_series(alice, title=f"s{i}")
    with django_assert_max_num_queries(6):
        r = alice.client.get(URL, {"limit": 50})
    assert r.json()["count"] == 20


def test_list_includes_completed_and_recurring_by_default(alice):
    """Regression (Phase 1 bug): absent boolean query params must not act as filters."""
    a = make(alice, title="done")
    make_series(alice, title="series")
    alice.client.post(f"{URL}{a['id']}/complete/")
    assert alice.client.get(URL).json()["count"] == 2
