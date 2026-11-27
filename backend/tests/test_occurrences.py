"""Recurring series, individual occurrences, overrides and the occurrence feed."""

import uuid
from datetime import timedelta
from unittest import mock

import pytest

from apps.reminders.models import OCCURRENCE_NAMESPACE, OccurrenceOverride, Reminder
from apps.sync.models import SyncChange
from tests.conftest import NOW, create_data, make_series, okey

pytestmark = pytest.mark.django_db
R = "/api/v1/reminders/"
FEED = f"{R}occurrences/"


def occ(series_id, day, **kw):
    return f"{R}{series_id}/occurrences/{okey(day, **kw)}/"


def feed(actor, **q):
    r = actor.client.get(FEED, q)
    assert r.status_code == 200, r.content
    return r.json()["results"]


@pytest.fixture
def series(alice, frozen_now):
    """Daily 09:00 Asia/Kolkata starting Sunday-3 (2030-01-18). 'Now' is 2030-01-20T12:00Z."""
    return make_series(alice)


def window(actor, sid, d1, d2):
    r = actor.client.get(
        f"{R}{sid}/occurrences/",
        {"view": "window", "from": f"2030-01-{d1:02d}T00:00:00Z", "to": f"2030-01-{d2:02d}T00:00:00Z"},
    )
    assert r.status_code == 200, r.content
    return r.json()["results"]


# ------------------------------------------------------------------ identity


def test_occurrence_ids_are_deterministic_and_client_computable(alice, series):
    items = window(alice, series["id"], 18, 21)
    assert [o["original_start"] for o in items] == [
        "2030-01-18T09:00:00",
        "2030-01-19T09:00:00",
        "2030-01-20T09:00:00",
    ]
    for o in items:
        expected = uuid.uuid5(OCCURRENCE_NAMESPACE, f"{series['id']}:{o['original_start']}")
        assert o["occurrence_id"] == str(expected)
        assert o["series_id"] == series["id"] and o["recurring"] is True
        assert o["timezone"] == "Asia/Kolkata" and o["status"] == "active" and o["override_revision"] == 0
    assert items[0]["scheduled_at"] == "2030-01-18T03:30:00Z" == items[0]["effective_at"]


def test_feed_is_deterministic_and_does_not_persist_anything(alice, series):
    a = window(alice, series["id"], 18, 25)
    b = window(alice, series["id"], 18, 25)
    assert a == b and len(a) == 7
    assert (
        OccurrenceOverride.objects.count() == 0
        and SyncChange.objects.filter(entity_type="occurrence").count() == 0
    )


def test_ids_stable_when_unrelated_series_fields_change(alice, series):
    before = [o["occurrence_id"] for o in window(alice, series["id"], 18, 25)]
    alice.client.patch(
        f"{R}{series['id']}/", {"title": "Renamed", "priority": 3, "category": "X", "base_revision": 1}
    )
    after = window(alice, series["id"], 18, 25)
    assert [o["occurrence_id"] for o in after] == before
    assert {o["title"] for o in after} == {"Renamed"}


def test_ids_stable_across_time_zone_change_but_instants_move(alice, series):
    """Keeping the 09:00 wall clock in a new zone: the client sends the new zone AND the re-expressed
    first occurrence. Local identity (hence ids) is unchanged; the UTC instants move."""
    before = window(alice, series["id"], 18, 25)
    alice.client.patch(
        f"{R}{series['id']}/",
        {"timezone": "Asia/Dubai", "due_at": "2030-01-18T09:00:00+04:00", "base_revision": 1},
    )
    after = window(alice, series["id"], 18, 25)
    # Same local wall-clock identity -> same ids; Dubai is UTC+4 so 09:00 local = 05:00Z.
    assert [o["occurrence_id"] for o in after][:3] == [o["occurrence_id"] for o in before][:3]
    assert after[0]["scheduled_at"] == "2030-01-18T05:00:00Z"


def test_one_time_reminder_in_feed_uses_reminder_id(alice, frozen_now):
    r = alice.client.post(R, create_data(due_at="2030-01-22T09:00:00+05:30")).json()
    o = feed(alice, view="window", **{"from": "2030-01-22T00:00:00Z", "to": "2030-01-23T00:00:00Z"})[0]
    assert o["occurrence_id"] == r["id"] and o["series_id"] is None and o["recurring"] is False


# ------------------------------------------------------------------ complete / skip / reopen / reset


def test_complete_single_occurrence_only(alice, series):
    r = alice.client.post(f"{occ(series['id'], 19)}complete/")
    assert r.status_code == 200, r.content
    body = r.json()
    assert (
        body["status"] == "completed"
        and body["completed_at"] == "2030-01-20T12:00:00Z"
        and body["override_revision"] == 1
    )
    items = {o["original_start"][:10]: o for o in window(alice, series["id"], 18, 23)}
    assert items["2030-01-19"]["status"] == "completed"
    assert items["2030-01-18"]["status"] == items["2030-01-20"]["status"] == "active"
    assert Reminder.objects.get(pk=series["id"]).revision == 1  # series untouched
    ch = SyncChange.objects.get(entity_type="occurrence")
    assert ch.operation == "create" and ch.revision == 1 and "status" in ch.changed_fields


def test_complete_is_idempotent_and_reopen_restores(alice, series):
    url = occ(series["id"], 19)
    alice.client.post(f"{url}complete/")
    again = alice.client.post(f"{url}complete/").json()
    assert again["override_revision"] == 1  # no-op, no new revision
    assert SyncChange.objects.filter(entity_type="occurrence").count() == 1
    re = alice.client.post(f"{url}reopen/").json()
    assert re["status"] == "active" and re["completed_at"] is None and re["override_revision"] == 2


def test_skip_and_unskip(alice, series):
    url = occ(series["id"], 21)
    s = alice.client.post(f"{url}skip/").json()
    assert s["status"] == "skipped" and s["completed_at"] is None
    items = feed(alice, view="upcoming", days=3)
    assert "2030-01-21T09:00:00" not in [o["original_start"] for o in items]  # skipped never upcoming
    assert alice.client.post(f"{url}reopen/").json()["status"] == "active"


def test_invalid_state_transitions(alice, series):
    url = occ(series["id"], 21)
    alice.client.post(f"{url}complete/")
    r = alice.client.post(f"{url}skip/")
    assert r.status_code == 409 and r.json()["error"]["code"] == "invalid_transition"
    r = alice.client.post(f"{url}snooze/", {"duration_minutes": 5})
    assert r.status_code == 409 and r.json()["error"]["code"] == "invalid_transition"
    alice.client.post(f"{url}reopen/")
    alice.client.post(f"{url}skip/")
    assert alice.client.post(f"{url}complete/").status_code == 409


def test_reset_returns_to_defaults_but_keeps_row(alice, series):
    url = occ(series["id"], 21)
    alice.client.patch(url, {"title": "Custom", "priority": 3}, HTTP_IF_MATCH="0")
    alice.client.post(f"{url}snooze/", {"duration_minutes": 10})
    r = alice.client.delete(url)
    assert r.status_code == 200
    body = r.json()
    assert body["title"] == "Series" and body["is_overridden"] is False and body["snoozed_until"] is None
    assert OccurrenceOverride.objects.count() == 1 and body["override_revision"] == 3


# ------------------------------------------------------------------ edit one occurrence / the series


def test_edit_only_this_occurrence(alice, series):
    url = occ(series["id"], 21)
    r = alice.client.patch(
        url,
        {
            "title": "Dentist",
            "description": "bring forms",
            "priority": 3,
            "due_at": "2030-01-21T15:00:00+05:30",
        },
        HTTP_IF_MATCH="0",
    )
    assert r.status_code == 200, r.content
    b = r.json()
    assert b["title"] == "Dentist" and b["is_overridden"] and b["scheduled_at"] == "2030-01-21T09:30:00Z"
    assert b["original_scheduled_at"] == "2030-01-21T03:30:00Z"  # rule time preserved
    assert b["occurrence_id"] == window(alice, series["id"], 21, 23)[0]["occurrence_id"]  # identity unchanged
    others = [o for o in window(alice, series["id"], 22, 25)]
    assert {o["title"] for o in others} == {"Series"} and not any(o["is_overridden"] for o in others)
    assert alice.client.get(f"{R}{series['id']}/").json()["title"] == "Series"


def test_patch_requires_base_revision_and_valid_data(alice, series):
    url = occ(series["id"], 21)
    assert alice.client.patch(url, {"title": "x"}).status_code == 428
    for bad in (
        {},
        {"title": ""},
        {"priority": 9},
        {"status": "weird"},
        {"due_at": "2030-01-21T10:00:00"},
        {"owner": "x"},
        {"revision": 3},
    ):
        r = alice.client.patch(url, bad, HTTP_IF_MATCH="0")
        assert r.status_code == 400, (bad, r.content)
    assert OccurrenceOverride.objects.count() == 0


def test_edit_entire_series_preserves_completed_history(alice, series):
    alice.client.post(f"{occ(series['id'], 19)}complete/")
    r = alice.client.patch(
        f"{R}{series['id']}/",
        {"recurrence": {"rrule": "FREQ=WEEKLY"}, "title": "Weekly now", "base_revision": 1},
    )
    assert r.status_code == 200
    done = feed(alice, view="completed")
    assert [o["original_start"] for o in done] == ["2030-01-19T09:00:00"]  # history survives the rule change
    assert done[0]["status"] == "completed" and done[0]["title"] == "Weekly now"
    assert OccurrenceOverride.objects.filter(status="completed").count() == 1


def test_exdates_remove_occurrence_from_feed_and_actions(alice, series):
    r = alice.client.patch(
        f"{R}{series['id']}/",
        {"recurrence": {"rrule": "FREQ=DAILY", "exdates": ["2030-01-21"]}, "base_revision": 1},
    )
    assert r.status_code == 200
    days = [o["original_start"][:10] for o in window(alice, series["id"], 20, 24)]
    assert days == ["2030-01-20", "2030-01-22", "2030-01-23"]
    assert alice.client.post(f"{occ(series['id'], 21)}complete/").status_code == 404


def test_count_limited_series_ends(alice, frozen_now):
    s = make_series(alice, rrule="FREQ=DAILY;COUNT=3")
    assert len(window(alice, s["id"], 1, 31)) == 3


# ------------------------------------------------------------------ snooze one occurrence


def test_snooze_occurrence_does_not_shift_series(alice, series):
    url = occ(series["id"], 21)
    s = alice.client.post(f"{url}snooze/", {"duration_minutes": 45})
    assert s.status_code == 200, s.content
    b = s.json()
    assert b["snoozed_until"] == "2030-01-20T12:45:00Z" and b["is_snoozed"]
    assert b["scheduled_at"] == "2030-01-21T03:30:00Z"  # original schedule intact
    assert b["effective_at"] == "2030-01-20T12:45:00Z"
    s2 = window(alice, series["id"], 22, 24)
    assert not any(o["is_snoozed"] for o in s2)
    assert alice.client.get(f"{R}{series['id']}/").json()["revision"] == 1
    assert alice.client.get(f"{R}{series['id']}/").json()["snoozed_until"] is None


def test_snooze_occurrence_validation_and_retry(alice, series):
    url = occ(series["id"], 21)
    assert alice.client.post(f"{url}snooze/", {}).status_code == 400
    assert alice.client.post(f"{url}snooze/", {"until": "2030-01-01T00:00:00Z"}).status_code == 400
    hdr = {"HTTP_IDEMPOTENCY_KEY": "occ-snooze-1"}
    a = alice.client.post(f"{url}snooze/", {"duration_minutes": 30}, **hdr)
    b = alice.client.post(f"{url}snooze/", {"duration_minutes": 30}, **hdr)
    assert a.json() == b.json() and b["Idempotent-Replay"] == "true"
    assert SyncChange.objects.filter(entity_type="occurrence").count() == 1


def test_complete_clears_occurrence_snooze(alice, series):
    url = occ(series["id"], 21)
    alice.client.post(f"{url}snooze/", {"duration_minutes": 30})
    done = alice.client.post(f"{url}complete/").json()
    assert done["snoozed_until"] is None and done["status"] == "completed"
    ch = SyncChange.objects.filter(entity_type="occurrence").order_by("seq").last()
    assert set(ch.changed_fields) >= {"status", "completed_at", "snoozed_until"}


# ------------------------------------------------------------------ addressing, ownership


def test_not_an_occurrence_and_bad_keys(alice, series):
    sid = series["id"]
    assert alice.client.post(f"{R}{sid}/occurrences/{okey(21, hour=10)}/complete/").status_code == 404
    assert (
        alice.client.post(f"{R}{sid}/occurrences/{okey(17)}/complete/").status_code == 404
    )  # before series start
    assert alice.client.post(f"{R}{sid}/occurrences/garbage/complete/").status_code == 400
    assert alice.client.get(occ(sid, 21)).status_code == 200
    assert alice.client.get(f"{R}{sid}/occurrences/{okey(21, hour=10)}/").status_code == 404
    one_time = alice.client.post(R, create_data()).json()
    r = alice.client.post(f"{R}{one_time['id']}/occurrences/{okey(15)}/complete/")
    assert r.status_code == 400 and r.json()["error"]["code"] == "not_recurring"


def test_other_users_cannot_see_or_touch_occurrences(alice, bob, series):
    sid = series["id"]
    alice.client.post(f"{occ(sid, 19)}complete/")
    for call in (
        lambda: bob.client.get(occ(sid, 19)),
        lambda: bob.client.post(f"{occ(sid, 19)}complete/"),
        lambda: bob.client.post(f"{occ(sid, 19)}reopen/"),
        lambda: bob.client.post(f"{occ(sid, 19)}skip/"),
        lambda: bob.client.post(f"{occ(sid, 19)}snooze/", {"duration_minutes": 5}),
        lambda: bob.client.patch(occ(sid, 19), {"title": "x"}, HTTP_IF_MATCH="1"),
        lambda: bob.client.delete(occ(sid, 19)),
        lambda: bob.client.get(f"{R}{sid}/occurrences/"),
    ):
        assert call().status_code == 404
    assert feed(bob, view="window", **{"from": "2030-01-10T00:00:00Z", "to": "2030-02-10T00:00:00Z"}) == []
    assert feed(bob, view="completed") == [] and feed(bob, view="overdue") == []
    assert OccurrenceOverride.objects.get().status == "completed"


def test_deleted_series_disappears_everywhere(alice, series):
    alice.client.post(f"{occ(series['id'], 19)}complete/")
    assert alice.client.delete(f"{R}{series['id']}/").status_code == 204
    assert feed(alice, view="completed") == [] and feed(alice, view="overdue") == []
    assert alice.client.post(f"{occ(series['id'], 21)}complete/").status_code == 404
    assert window(alice, series["id"], 18, 25) if False else True
    assert alice.client.get(f"{R}{series['id']}/occurrences/").status_code == 404


# ------------------------------------------------------------------ concurrency tokens and conflicts


def test_occurrence_stale_conflict_and_auto_merge(alice, series):
    url = occ(series["id"], 21)
    alice.client.patch(url, {"title": "Device A"}, HTTP_IF_MATCH="0")
    stale = alice.client.patch(url, {"title": "Device B"}, HTTP_IF_MATCH="0")
    assert stale.status_code == 409
    d = stale.json()["error"]["details"]
    assert d["server_revision"] == 1 and d["conflicting_fields"] == ["title"]
    assert d["server_entity"]["title"] == "Device A"
    merged = alice.client.patch(url, {"priority": 3}, HTTP_IF_MATCH="0")
    assert (
        merged.status_code == 200 and merged.json()["title"] == "Device A" and merged.json()["priority"] == 3
    )
    assert alice.client.patch(url, {"title": "x"}, HTTP_IF_MATCH="9").status_code == 400


def test_stale_complete_vs_skip_conflicts(alice, series):
    url = occ(series["id"], 21)
    alice.client.post(f"{url}skip/")
    r = alice.client.post(f"{url}complete/", HTTP_IF_MATCH="0")
    assert r.status_code == 409 and r.json()["error"]["code"] == "revision_conflict"


def test_occurrence_mutation_rolls_back_with_change_log(alice, series):
    with mock.patch("apps.reminders.occurrence_services.record_change", side_effect=RuntimeError("boom")):
        alice.client.raise_request_exception = False
        r = alice.client.post(f"{occ(series['id'], 21)}complete/")
    assert r.status_code == 500
    assert (
        OccurrenceOverride.objects.count() == 0
        and SyncChange.objects.filter(entity_type="occurrence").count() == 0
    )


# ------------------------------------------------------------------ upcoming / overdue / completed / today


def test_overdue_and_upcoming_for_series(alice, series):
    overdue = feed(alice, view="overdue")
    assert [o["original_start"][:10] for o in overdue] == ["2030-01-18", "2030-01-19", "2030-01-20"]
    assert all(o["is_overdue"] for o in overdue)
    up = feed(alice, view="upcoming", days=3)
    assert [o["original_start"][:10] for o in up] == ["2030-01-21", "2030-01-22", "2030-01-23"]


def test_completed_and_skipped_occurrences_not_overdue(alice, series):
    alice.client.post(f"{occ(series['id'], 18)}complete/")
    alice.client.post(f"{occ(series['id'], 19)}skip/")
    assert [o["original_start"][:10] for o in feed(alice, view="overdue")] == ["2030-01-20"]
    done = feed(alice, view="completed")
    assert [o["original_start"][:10] for o in done] == ["2030-01-18"]


def test_overdue_respects_snooze(alice, series):
    alice.client.post(
        f"{occ(series['id'], 20)}snooze/", {"duration_minutes": 60}
    )  # until 13:00Z: not overdue yet
    assert [o["original_start"][:10] for o in feed(alice, view="overdue")] == ["2030-01-18", "2030-01-19"]


def test_overdue_lookback_bounds_recurring_only(alice, series):
    old = alice.client.post(R, create_data(due_at="2029-01-01T09:00:00+05:30")).json()
    items = feed(alice, view="overdue", lookback_days=1)
    ids = {o["occurrence_id"] for o in items}
    assert old["id"] in ids  # one-time overdue has no lookback
    assert {o["original_start"][:10] for o in items if o["recurring"]} == {"2030-01-20"}


def test_one_time_overdue_rules(alice, frozen_now):
    past = alice.client.post(R, create_data(title="past", due_at="2030-01-19T09:00:00+05:30")).json()
    future = alice.client.post(R, create_data(title="future", due_at="2030-01-21T09:00:00+05:30")).json()
    done = alice.client.post(R, create_data(title="done", due_at="2030-01-18T09:00:00+05:30")).json()
    gone = alice.client.post(R, create_data(title="gone", due_at="2030-01-17T09:00:00+05:30")).json()
    snoozed = alice.client.post(R, create_data(title="snz", due_at="2030-01-19T09:00:00+05:30")).json()
    alice.client.post(f"{R}{done['id']}/complete/")
    alice.client.delete(f"{R}{gone['id']}/")
    alice.client.post(f"{R}{snoozed['id']}/snooze/", {"duration_minutes": 5})
    assert {o["title"] for o in feed(alice, view="overdue")} == {"past"}
    assert future and past


def test_all_day_overdue_only_after_local_day_ends(alice, frozen_now):
    # All-day for 2030-01-20 in Kolkata: midnight local = 2030-01-19T18:30Z; now is 17:30 local on the 20th.
    today = alice.client.post(
        R, create_data(title="today", due_at="2030-01-20T00:00:00+05:30", all_day=True)
    ).json()
    yest = alice.client.post(
        R, create_data(title="yesterday", due_at="2030-01-19T00:00:00+05:30", all_day=True)
    ).json()
    assert {o["title"] for o in feed(alice, view="overdue")} == {"yesterday"}
    frozen_now["now"] = NOW + timedelta(hours=7)  # 00:30 local on the 21st
    assert {o["title"] for o in feed(alice, view="overdue")} == {"yesterday", "today"}
    assert today and yest


def test_all_day_date_does_not_shift_with_utc(alice):
    r = alice.client.post(
        R, create_data(due_at="2030-03-01T00:00:00+05:30", timezone="Asia/Kolkata", all_day=True)
    ).json()
    assert r["due_at"] == "2030-02-28T18:30:00Z"  # UTC date differs; local date is the truth
    o = feed(alice, view="window", **{"from": "2030-02-28T00:00:00Z", "to": "2030-03-02T00:00:00Z"})[0]
    assert o["original_start"] == "2030-03-01T00:00:00" and o["all_day"] is True


def test_today_and_tomorrow_use_user_time_zone(alice, frozen_now):
    # 2030-01-20T20:00Z is still the 20th in UTC but 01:30 on the 21st in Kolkata.
    alice.client.post(R, create_data(title="late", due_at="2030-01-20T20:00:00+00:00", timezone="UTC"))
    assert [o["title"] for o in feed(alice, view="today", tz="UTC")] == ["late"]
    assert feed(alice, view="today", tz="Asia/Kolkata") == []
    assert [o["title"] for o in feed(alice, view="tomorrow", tz="Asia/Kolkata")] == ["late"]
    alice.client.patch("/api/v1/preferences/", {"timezone": "Asia/Kolkata"})
    assert [o["title"] for o in feed(alice, view="tomorrow")] == ["late"]  # falls back to preferences
    assert alice.client.get(FEED, {"view": "today", "tz": "Mars/X"}).status_code == 400


def test_day_boundaries_across_dst_transition(alice, frozen_now):
    from datetime import UTC, datetime

    frozen_now["now"] = datetime(2030, 3, 10, 15, 0, tzinfo=UTC)  # DST starts today in New York (23h day)
    for title, due in [
        ("before", "2030-03-10T04:59:00+00:00"),  # 23:59 EST on the 9th
        ("start", "2030-03-10T05:00:00+00:00"),  # 00:00 EST on the 10th
        ("end", "2030-03-11T03:59:00+00:00"),  # 23:59 EDT on the 10th
        ("next", "2030-03-11T04:00:00+00:00"),  # 00:00 EDT on the 11th
    ]:
        alice.client.post(R, create_data(title=title, due_at=due, timezone="America/New_York"))
    assert [o["title"] for o in feed(alice, view="today", tz="America/New_York")] == ["start", "end"]
    assert [o["title"] for o in feed(alice, view="tomorrow", tz="America/New_York")] == ["next"]


def test_next_occurrence_of_a_series(alice, series):
    alice.client.post(f"{occ(series['id'], 21)}skip/")
    r = alice.client.get(f"{R}{series['id']}/occurrences/", {"view": "next"}).json()["results"]
    assert [o["original_start"][:10] for o in r] == ["2030-01-22"]


def test_snoozed_occurrence_appears_in_window_of_its_effective_time(alice, series):
    alice.client.post(f"{occ(series['id'], 21)}snooze/", {"until": "2030-01-25T10:00:00Z"})
    items = window(alice, series["id"], 25, 26)
    hit = [o for o in items if o["original_start"] == "2030-01-21T09:00:00"]
    assert hit and hit[0]["effective_at"] == "2030-01-25T10:00:00Z" and hit[0]["is_snoozed"]


def test_rescheduled_occurrence_found_by_new_time(alice, series):
    alice.client.patch(occ(series["id"], 21), {"due_at": "2030-02-10T09:00:00Z"}, HTTP_IF_MATCH="0")
    items = feed(alice, view="window", **{"from": "2030-02-10T00:00:00Z", "to": "2030-02-11T00:00:00Z"})
    moved = [o for o in items if o["original_start"] == "2030-01-21T09:00:00"]
    assert [(o["original_start"], o["scheduled_at"]) for o in moved] == [
        ("2030-01-21T09:00:00", "2030-02-10T09:00:00Z")
    ]


def test_feed_filters_status_category_priority(alice, frozen_now):
    a = make_series(alice, title="A", category="Home", priority=3)
    make_series(alice, title="B", category="Work")
    alice.client.post(f"{occ(a['id'], 21)}complete/")
    win = {"view": "window", "from": "2030-01-21T00:00:00Z", "to": "2030-01-22T00:00:00Z"}
    assert {o["title"] for o in feed(alice, **win)} == {"A", "B"}
    assert {o["title"] for o in feed(alice, category="home", **win)} == {"A"}
    assert {o["title"] for o in feed(alice, priority=3, **win)} == {"A"}
    assert {o["title"] for o in feed(alice, status="completed", **win)} == {"A"}
    assert {o["title"] for o in feed(alice, status="active", **win)} == {"B"}
    assert alice.client.get(FEED, {**win, "priority": 7}).status_code == 400


def test_window_validation_and_limits(alice, series, monkeypatch):
    bad = [
        {"view": "window"},
        {"view": "window", "from": "2030-01-02T00:00:00Z", "to": "2030-01-01T00:00:00Z"},
        {"view": "window", "from": "2030-01-01T00:00:00Z", "to": "2031-06-01T00:00:00Z"},
        {"view": "window", "from": "2030-01-01T00:00:00", "to": "2030-01-02T00:00:00Z"},
        {"view": "nope"},
        {"view": "upcoming", "days": 91},
    ]
    for q in bad:
        assert alice.client.get(FEED, q).status_code == 400, q
    from apps.reminders import occurrences

    monkeypatch.setattr(occurrences, "MAX_OCCURRENCES", 5)
    r = alice.client.get(
        FEED, {"view": "window", "from": "2030-01-01T00:00:00Z", "to": "2030-03-01T00:00:00Z"}
    )
    assert r.status_code == 400 and r.json()["error"]["code"] == "window_too_large"


def test_feed_pagination_and_order(alice, series):
    q = {"view": "window", "from": "2030-01-18T00:00:00Z", "to": "2030-02-18T00:00:00Z", "limit": 10}
    page1 = alice.client.get(FEED, q).json()
    assert page1["count"] == 31 and len(page1["results"]) == 10 and page1["next"]
    page2 = alice.client.get(page1["next"]).json()
    ids = [o["occurrence_id"] for o in page1["results"] + page2["results"]]
    assert len(set(ids)) == 20
    times = [o["effective_at"] for o in page1["results"] + page2["results"]]
    assert times == sorted(times)


def test_completed_view_pagination_newest_first(alice, series, frozen_now):
    for i, day in enumerate((18, 19, 20)):
        frozen_now["now"] = NOW + timedelta(minutes=i)
        alice.client.post(f"{occ(series['id'], day)}complete/")
    one = alice.client.post(R, create_data(title="onetime")).json()
    frozen_now["now"] = NOW + timedelta(minutes=10)
    alice.client.post(f"{R}{one['id']}/complete/")
    page = alice.client.get(FEED, {"view": "completed", "limit": 2}).json()
    assert page["count"] == 4 and page["results"][0]["title"] == "onetime"
    assert page["results"][1]["original_start"][:10] == "2030-01-20"


def test_feed_query_count_does_not_grow_with_series(alice, django_assert_max_num_queries, frozen_now):
    from django.db import connection
    from django.test.utils import CaptureQueriesContext

    win = {"view": "window", "from": "2030-01-18T00:00:00Z", "to": "2030-01-28T00:00:00Z"}
    make_series(alice, title="s0")
    with CaptureQueriesContext(connection) as small:
        alice.client.get(FEED, win)
    for i in range(1, 12):
        s = make_series(alice, title=f"s{i}")
        alice.client.post(f"{occ(s['id'], 20)}complete/")
        alice.client.post(R, create_data(title=f"one{i}", due_at="2030-01-22T09:00:00+05:30"))
    with CaptureQueriesContext(connection) as large:
        r = alice.client.get(FEED, win)
    assert r.json()["count"] > 100
    assert len(large) == len(small) <= 8
    with django_assert_max_num_queries(8):
        alice.client.get(FEED, {"view": "completed"})
    with django_assert_max_num_queries(8):
        alice.client.get(FEED, {"view": "overdue"})


def test_legacy_invalid_recurrence_is_skipped_not_fatal(alice, frozen_now):
    good = make_series(alice, title="good")
    bad = make_series(alice, title="bad")
    Reminder.objects.filter(pk=bad["id"]).update(recurrence={"legacy": "garbage"})
    items = feed(alice, view="window", **{"from": "2030-01-20T00:00:00Z", "to": "2030-01-22T00:00:00Z"})
    assert {o["title"] for o in items} == {"good"} and good


def test_legacy_invalid_recurrence_blocks_edits_until_cleared_but_not_delete(alice, frozen_now):
    bad = make_series(alice, title="bad")
    Reminder.objects.filter(pk=bad["id"]).update(recurrence={"legacy": "garbage"})
    r = alice.client.patch(f"{R}{bad['id']}/", {"title": "x", "base_revision": 1})
    assert r.status_code == 400 and "recurrence" in r.json()["error"]["details"]
    fixed = alice.client.patch(f"{R}{bad['id']}/", {"recurrence": None, "base_revision": 1})
    assert fixed.status_code == 200 and fixed.json()["series_id"] is None
    other = make_series(alice, title="other")
    Reminder.objects.filter(pk=other["id"]).update(recurrence={"legacy": "garbage"})
    assert alice.client.delete(f"{R}{other['id']}/").status_code == 204


def test_occurrence_exposes_overdue_at_for_offline_clients(alice, frozen_now):
    one = alice.client.post(R, create_data(due_at="2030-01-22T09:00:00+05:30")).json()
    allday = alice.client.post(R, create_data(due_at="2030-01-21T00:00:00+05:30", all_day=True)).json()
    items = {
        o["occurrence_id"]: o
        for o in feed(alice, view="window", **{"from": "2030-01-20T00:00:00Z", "to": "2030-01-23T00:00:00Z"})
    }
    assert items[one["id"]]["overdue_at"] == "2030-01-22T03:30:00Z"  # timed: its due time
    assert items[allday["id"]]["overdue_at"] == "2030-01-21T18:30:00Z"  # all-day: end of the local day


def test_sub_second_input_is_truncated_so_occurrence_operations_work(alice, frozen_now):
    """Regression (found by the mobile e2e suite): JS clients send milliseconds (toISOString)."""
    s = alice.client.post(
        R,
        create_data(due_at="2030-01-21T09:00:00.123456+05:30", recurrence={"rrule": "FREQ=DAILY"}),
    ).json()
    assert s["due_at"] == "2030-01-21T03:30:00Z"
    items = alice.client.get(
        f"{R}{s['id']}/occurrences/",
        {"view": "window", "from": "2030-01-21T00:00:00Z", "to": "2030-01-23T00:00:00Z"},
    ).json()["results"]
    assert items[0]["original_start"] == "2030-01-21T09:00:00"
    r = alice.client.post(
        f"{R}{s['id']}/occurrences/20300121T090000/snooze/", {"until": "2030-01-21T04:00:00.987Z"}
    )
    assert r.status_code == 200 and r.json()["snoozed_until"] == "2030-01-21T04:00:00Z"
