"""Phase 5: specialised reminder kinds and medication adherence history."""

import uuid
from typing import Any

import pytest

from apps.reminders.occurrences import occurrence_id, parse_key
from tests.conftest import DUE, make_op

pytestmark = pytest.mark.django_db
URL = "/api/v1/reminders/"


def post(actor: Any, body: dict[str, Any], expect: int = 201) -> dict[str, Any]:
    r = actor.client.post(URL, body, format="json")
    assert r.status_code == expect, r.content
    return r.json()


def occurrences(actor: Any, rid: str, frm: str, to: str) -> list[dict[str, Any]]:
    r = actor.client.get(f"{URL}{rid}/occurrences/", {"from": frm, "to": to, "limit": 200})
    assert r.status_code == 200, r.content
    return r.json()["results"]


def birthday(**over: Any) -> dict[str, Any]:
    body = {
        "title": "Asha's birthday",
        "kind": "birthday",
        "due_at": "2030-03-14T09:00:00+05:30",
        "timezone": "Asia/Kolkata",
        "recurrence": {"rrule": "FREQ=YEARLY"},
        "details": {"person_name": "Asha", "birth_date": "1990-03-14", "advance_days": [7, 1]},
    }
    body.update(over)
    return body


def meeting(**over: Any) -> dict[str, Any]:
    body = {
        "title": "Design review",
        "kind": "meeting",
        "due_at": DUE,
        "timezone": "Asia/Kolkata",
        "details": {
            "url": "https://meet.example.com/abc-def",
            "location": "Room 4",
            "duration_minutes": 45,
            "advance_minutes": [15, 5],
        },
    }
    body.update(over)
    return body


def medication(**over: Any) -> dict[str, Any]:
    body = {
        "title": "Vitamin D",
        "description": "with food",
        "kind": "medication",
        "due_at": "2030-01-18T08:00:00+05:30",
        "timezone": "Asia/Kolkata",
        "recurrence": {"rrule": "FREQ=DAILY"},
        "details": {"missed_after_minutes": 90},
    }
    body.update(over)
    return body


# ----------------------------------------------------------------------------- kinds: validation


class TestKinds:
    def test_plain_reminder_unchanged(self, alice):
        r = post(alice, {"title": "x", "due_at": DUE, "timezone": "UTC"})
        assert (r["kind"], r["details"], r["enabled"]) == ("reminder", {}, True)

    def test_plain_reminder_rejects_details(self, alice):
        r = alice.client.post(
            URL, {"title": "x", "due_at": DUE, "timezone": "UTC", "details": {"a": 1}}, format="json"
        )
        assert r.status_code == 400

    def test_unknown_kind_rejected(self, alice):
        r = alice.client.post(
            URL, {"title": "x", "due_at": DUE, "timezone": "UTC", "kind": "spaceship"}, format="json"
        )
        assert r.status_code == 400

    def test_kind_cannot_change(self, alice):
        rem = post(alice, {"title": "x", "due_at": DUE, "timezone": "UTC"})
        r = alice.client.patch(f"{URL}{rem['id']}/", {"kind": "alarm", "base_revision": 1}, format="json")
        assert r.status_code == 400
        assert "kind" in r.json()["error"]["details"]

    def test_enabled_flag_roundtrip(self, alice):
        rem = post(alice, {"title": "x", "due_at": DUE, "timezone": "UTC", "enabled": False})
        assert rem["enabled"] is False
        r = alice.client.patch(f"{URL}{rem['id']}/", {"enabled": True, "base_revision": 1}, format="json")
        assert r.status_code == 200 and r.json()["enabled"] is True

    def test_list_filter_by_kind(self, alice):
        post(alice, birthday())
        post(alice, {"title": "plain", "due_at": DUE, "timezone": "UTC"})
        r = alice.client.get(URL, {"kind": "birthday"})
        assert [x["kind"] for x in r.json()["results"]] == ["birthday"]

    # ---- birthday
    def test_birthday_valid_and_canonical(self, alice):
        r = post(alice, birthday())
        assert r["details"] == {"person_name": "Asha", "birth_date": "1990-03-14", "advance_days": [1, 7]}

    @pytest.mark.parametrize(
        "details",
        [
            {"birth_date": "1990-03-14"},  # name missing
            {"person_name": "A", "birth_date": "1990-02-30"},  # impossible date
            {"person_name": "A", "birth_date": "1991-02-29"},  # Feb 29 in a common year
            {"person_name": "A", "birth_date": "03/14/1990"},
            {"person_name": "A", "birth_date": "1990-03-14", "advance_days": [0]},
            {"person_name": "A", "birth_date": "1990-03-14", "advance_days": [1, 1]},
            {"person_name": "A", "birth_date": "1990-03-14", "advance_days": [1, 2, 3, 4, 5, 6]},
            {"person_name": "A", "birth_date": "1990-03-14", "surprise": True},
            {"person_name": "A" * 101, "birth_date": "1990-03-14"},
        ],
    )
    def test_birthday_invalid_details(self, alice, details):
        r = alice.client.post(URL, birthday(details=details), format="json")
        assert r.status_code == 400, r.content

    def test_birthday_must_repeat_yearly(self, alice):
        for rec in (
            None,
            {"rrule": "FREQ=MONTHLY"},
            {"rrule": "FREQ=YEARLY;COUNT=3"},
            {"rrule": "FREQ=YEARLY;INTERVAL=2"},
        ):
            r = alice.client.post(URL, birthday(recurrence=rec), format="json")
            assert r.status_code == 400, rec

    def test_birthday_start_must_match_date(self, alice):
        r = alice.client.post(URL, birthday(due_at="2030-03-15T09:00:00+05:30"), format="json")
        assert r.status_code == 400
        assert "due_at" in r.json()["error"]["details"]

    def test_birthday_year_optional(self, alice):
        details = {"person_name": "Ravi", "birth_date": "--03-14"}
        r = post(alice, birthday(details=details))
        assert r["details"]["birth_date"] == "--03-14"

    def test_leap_day_birthday_observed_on_feb_28_in_common_years(self, alice):
        rem = post(
            alice,
            birthday(
                due_at="2028-02-29T09:00:00+05:30",
                details={"person_name": "Leap", "birth_date": "2000-02-29"},
            ),
        )
        starts = []
        for year in range(2028, 2033):  # the feed window is capped at 366 days
            starts += [
                o["original_start"]
                for o in occurrences(
                    alice, rem["id"], f"{year}-01-01T00:00:00Z", f"{year + 1}-01-01T00:00:00Z"
                )
            ]
        assert starts == [
            "2028-02-29T09:00:00",
            "2029-02-28T09:00:00",  # common year -> Feb 28 (documented policy)
            "2030-02-28T09:00:00",
            "2031-02-28T09:00:00",
            "2032-02-29T09:00:00",
        ]

    def test_birthday_date_not_shifted_by_timezone(self, alice):
        """09:00 in Kiritimati (+14) is the previous UTC day; the local date must still be the birthday."""
        rem = post(
            alice,
            birthday(
                due_at="2030-03-14T09:00:00+14:00",
                timezone="Pacific/Kiritimati",
                details={"person_name": "K", "birth_date": "1990-03-14"},
            ),
        )
        assert rem["due_at"].startswith("2030-03-13T19:00:00")  # UTC instant
        found = occurrences(alice, rem["id"], "2030-01-01T00:00:00Z", "2030-12-31T00:00:00Z")
        found += occurrences(alice, rem["id"], "2031-01-01T00:00:00Z", "2031-12-31T00:00:00Z")
        assert [o["original_start"][:10] for o in found] == ["2030-03-14", "2031-03-14"]

    # ---- meeting
    def test_meeting_valid(self, alice):
        r = post(alice, meeting())
        assert r["details"]["advance_minutes"] == [5, 15]
        assert r["details"]["meeting_status"] == "scheduled"

    @pytest.mark.parametrize(
        "url",
        [
            "javascript:alert(1)",
            "file:///etc/passwd",
            "data:text/html;base64,PHNjcmlwdD4=",
            "http://insecure.example.com/x",
            "ftp://example.com/x",
            "https://user:pass@example.com/x",
            "https:///nohost",
            "https://exa mple.com",
            "https://example.com/\nx",
            "https://example.com:99999/",
            "//example.com/x",
            "https://example.com/" + "a" * 2100,
        ],
    )
    def test_meeting_rejects_unsafe_urls(self, alice, url):
        r = alice.client.post(URL, meeting(details={"url": url}), format="json")
        assert r.status_code == 400, url

    def test_meeting_cancel_and_status_validation(self, alice):
        rem = post(alice, meeting())
        details = {**rem["details"], "meeting_status": "cancelled"}
        r = alice.client.patch(f"{URL}{rem['id']}/", {"details": details, "base_revision": 1}, format="json")
        assert r.status_code == 200 and r.json()["details"]["meeting_status"] == "cancelled"
        details["meeting_status"] = "postponed"
        r = alice.client.patch(f"{URL}{rem['id']}/", {"details": details, "base_revision": 2}, format="json")
        assert r.status_code == 400

    def test_meeting_not_all_day(self, alice):
        r = alice.client.post(URL, meeting(all_day=True, due_at="2030-01-14T18:30:00Z"), format="json")
        assert r.status_code == 400

    # ---- daily alert
    def test_daily_alert_weekdays_and_devices(self, alice):
        r = post(
            alice,
            {
                "title": "Review tasks",
                "kind": "daily_alert",
                "due_at": "2030-01-14T09:30:00+05:30",  # a Monday
                "timezone": "Asia/Kolkata",
                "recurrence": {"rrule": "FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR"},
                "details": {"devices": ["windows"]},
            },
        )
        assert r["details"] == {"devices": ["windows"]}

    @pytest.mark.parametrize(
        "extra",
        [
            {"recurrence": None},
            {"recurrence": {"rrule": "FREQ=MONTHLY"}},
            {"details": {"devices": []}},
            {"details": {"devices": ["ios"]}},
        ],
    )
    def test_daily_alert_invalid(self, alice, extra):
        body = {
            "title": "t",
            "kind": "daily_alert",
            "due_at": "2030-01-14T09:30:00+05:30",
            "timezone": "Asia/Kolkata",
            "recurrence": {"rrule": "FREQ=DAILY"},
            "details": {},
            **extra,
        }
        assert alice.client.post(URL, body, format="json").status_code == 400

    # ---- alarm
    def test_alarm_defaults_and_validation(self, alice):
        r = post(alice, {"title": "Wake", "kind": "alarm", "due_at": DUE, "timezone": "UTC"})
        assert r["details"] == {"snooze_minutes": 10, "sound": True, "vibrate": True}
        bad = {
            "title": "Wake",
            "kind": "alarm",
            "due_at": DUE,
            "timezone": "UTC",
            "details": {"snooze_minutes": 0},
        }
        assert alice.client.post(URL, bad, format="json").status_code == 400
        bad["details"] = {"snooze_minutes": True}
        assert alice.client.post(URL, bad, format="json").status_code == 400

    def test_alarm_snooze_does_not_shift_the_repeating_schedule(self, alice):
        rem = post(
            alice,
            {
                "title": "Gym",
                "kind": "alarm",
                "due_at": "2030-01-14T06:00:00+05:30",
                "timezone": "Asia/Kolkata",
                "recurrence": {"rrule": "FREQ=WEEKLY;BYDAY=MO,WE"},
            },
        )
        series = uuid.UUID(rem["id"])
        local = parse_key("2030-01-14T06:00:00")
        occ = occurrence_id(series, local)
        res = alice.push(
            [
                make_op(
                    "update",
                    occ,
                    {
                        "series_id": rem["id"],
                        "original_start": "2030-01-14T06:00:00",
                        "snoozed_until": "2030-01-14T01:10:00Z",
                    },
                    base=0,
                    entity_type="occurrence",
                )
            ]
        )
        assert res["results"][0]["status"] == "applied"
        feed = alice.client.get(
            f"{URL}{rem['id']}/occurrences/", {"from": "2030-01-14T00:00:00Z", "to": "2030-01-21T00:00:00Z"}
        ).json()["results"]
        by_start = {o["original_start"]: o for o in feed}
        assert by_start["2030-01-14T06:00:00"]["effective_at"] == "2030-01-14T01:10:00Z"
        # the series itself and the next occurrences keep their original schedule
        assert by_start["2030-01-16T06:00:00"]["effective_at"] == "2030-01-16T00:30:00Z"
        assert (
            by_start["2030-01-21T06:00:00"]["effective_at"] == "2030-01-21T00:30:00Z"
            if "2030-01-21T06:00:00" in by_start
            else True
        )
        assert alice.client.get(f"{URL}{rem['id']}/").json()["revision"] == 1

    def test_alarm_rejects_monthly(self, alice):
        body = {
            "title": "a",
            "kind": "alarm",
            "due_at": DUE,
            "timezone": "UTC",
            "recurrence": {"rrule": "FREQ=MONTHLY"},
        }
        assert alice.client.post(URL, body, format="json").status_code == 400

    # ---- medication
    def test_medication_valid_defaults(self, alice):
        r = post(alice, medication())
        assert r["details"] == {
            "group_id": None,
            "hide_on_lock_screen": False,
            "missed_after_minutes": 90,
            "snooze_minutes": 10,
        }

    def test_medication_requires_a_daily_or_weekly_series(self, alice):
        for rec in (None, {"rrule": "FREQ=MONTHLY"}, {"rrule": "FREQ=YEARLY"}):
            assert alice.client.post(URL, medication(recurrence=rec), format="json").status_code == 400
        assert (
            alice.client.post(
                URL, medication(recurrence={"rrule": "FREQ=DAILY;COUNT=1"}), format="json"
            ).status_code
            == 201
        )

    def test_medication_invalid(self, alice):
        for details in ({"missed_after_minutes": 1}, {"group_id": "nope"}, {"hide_on_lock_screen": "yes"}):
            assert alice.client.post(URL, medication(details=details), format="json").status_code == 400

    def test_end_date_via_until(self, alice):
        r = post(alice, medication(recurrence={"rrule": "FREQ=DAILY;UNTIL=20300120"}))
        feed = alice.client.get(
            f"{URL}{r['id']}/occurrences/",
            {"from": "2030-01-18T00:00:00Z", "to": "2030-02-10T00:00:00Z", "limit": 100},
        ).json()["results"]
        assert [o["original_start"][:10] for o in feed] == ["2030-01-18", "2030-01-19", "2030-01-20"]

    def test_occurrence_feed_carries_kind_details_enabled(self, alice):
        r = post(alice, medication())
        feed = alice.client.get(
            f"{URL}{r['id']}/occurrences/", {"from": "2030-01-18T00:00:00Z", "to": "2030-01-20T00:00:00Z"}
        ).json()["results"]
        assert feed[0]["kind"] == "medication" and feed[0]["enabled"] is True
        assert feed[0]["details"]["missed_after_minutes"] == 90

    def test_delete_scrubs_details(self, alice):
        rem = post(alice, medication())
        r = alice.client.delete(f"{URL}{rem['id']}/")
        assert r.status_code == 204
        from apps.reminders.models import Reminder

        row = Reminder.objects.get(pk=rem["id"])
        assert row.details == {} and row.description == "" and row.deleted_at is not None

    def test_pushed_specialised_reminder_syncs_to_other_device(self, alice, alice_laptop):
        rid = uuid.uuid4()
        data = meeting()
        res = alice.push([make_op("create", rid, data)])
        assert res["results"][0]["status"] == "applied"
        changes, _ = alice_laptop.pull_all()
        entity = next(c["entity"] for c in changes if c["entity_id"] == str(rid))
        assert entity["kind"] == "meeting" and entity["details"]["location"] == "Room 4"

    def test_conflicting_edits_of_details_are_not_silently_overwritten(self, alice, alice_laptop):
        rid = uuid.uuid4()
        alice.push([make_op("create", rid, meeting())])
        a = alice.push([make_op("update", rid, {"details": {"location": "Room 9"}}, base=1)])
        assert a["results"][0]["status"] == "applied"
        b = alice_laptop.push(
            [make_op("update", rid, {"details": {"url": None, "location": "Lobby"}}, base=1)]
        )
        assert b["results"][0]["status"] == "conflict"
        assert "details" in b["results"][0]["conflict"]["conflicting_fields"]

    def test_user_cannot_read_or_edit_others_specialised_reminders(self, alice, bob):
        rem = post(alice, medication())
        assert bob.client.get(f"{URL}{rem['id']}/").status_code == 404
        r = bob.client.patch(f"{URL}{rem['id']}/", {"enabled": False, "base_revision": 1}, format="json")
        assert r.status_code == 404
        assert bob.client.get(URL).json()["results"] == []


# ----------------------------------------------------------------------------- adherence


def adh_op(
    med: dict[str, Any], status: str = "taken", start: str = "2030-01-18T08:00:00", **over: Any
) -> dict:
    data = {
        "medication_id": med["id"],
        "medication_name": med["title"],
        "original_start": start,
        "scheduled_at": "2030-01-18T02:30:00Z",
        "status": status,
        "occurred_at": "2030-01-18T02:35:00Z",
    }
    if status == "snoozed":
        data["snoozed_until"] = "2030-01-18T02:50:00Z"
    data.update(over.pop("data", {}))
    return make_op("create", over.pop("entity_id", uuid.uuid4()), data, entity_type="adherence", **over)


class TestAdherence:
    @pytest.fixture(autouse=True)
    def _clock(self, frozen_now):  # "now" = 2030-01-20, so the 2030-01-xx fixtures are in the past
        return frozen_now

    def test_taken_event_recorded_and_synced(self, alice, alice_laptop):
        med = post(alice, medication())
        op = adh_op(med)
        res = alice.push([op])["results"][0]
        assert res["status"] == "applied" and res["entity"]["status"] == "taken"
        assert res["entity"]["occurrence_id"] == str(
            occurrence_id(uuid.UUID(med["id"]), parse_key("2030-01-18T08:00:00"))
        )
        changes, _ = alice_laptop.pull_all()
        evs = [c for c in changes if c["entity_type"] == "adherence"]
        assert len(evs) == 1 and evs[0]["entity"]["medication_name"] == "Vitamin D"
        assert evs[0]["origin_device_id"] == alice.device_id

    def test_retry_with_same_idempotency_key_is_replayed(self, alice):
        med = post(alice, medication())
        op = adh_op(med)
        first = alice.push([op])["results"][0]
        again = alice.push([op])["results"][0]
        assert first["status"] == "applied" and again["status"] == "already_applied"
        assert len(alice.client.get("/api/v1/adherence/").json()["results"]) == 1

    def test_same_dose_taken_twice_from_two_devices_collapses(self, alice, alice_laptop):
        med = post(alice, medication())
        a = alice.push([adh_op(med)])["results"][0]
        b = alice_laptop.push([adh_op(med)])["results"][0]  # different id, key, op id; same dose
        assert b["status"] == "applied" and b["change_seq"] is None
        assert b["entity"]["id"] == a["entity"]["id"]  # the canonical stored event comes back
        assert alice.client.get("/api/v1/adherence/").json()["count"] == 1

    def test_taken_and_skipped_both_kept_latest_wins(self, alice):
        med = post(alice, medication())
        alice.push([adh_op(med, "taken", data={"occurred_at": "2030-01-18T02:35:00Z"})])
        alice.push([adh_op(med, "skipped", data={"occurred_at": "2030-01-18T03:00:00Z"})])
        doses = alice.client.get("/api/v1/adherence/doses/").json()["results"]
        assert len(doses) == 1 and doses[0]["status"] == "skipped" and len(doses[0]["events"]) == 2

    def test_missed_then_late_taken(self, alice):
        med = post(alice, medication())
        alice.push([adh_op(med, "missed", data={"occurred_at": "2030-01-18T04:00:00Z"})])
        assert alice.client.get("/api/v1/adherence/doses/").json()["results"][0]["status"] == "missed"
        alice.push([adh_op(med, "taken", data={"occurred_at": "2030-01-18T05:00:00Z"})])
        d = alice.client.get("/api/v1/adherence/doses/").json()["results"][0]
        assert d["status"] == "taken" and {e["status"] for e in d["events"]} == {"missed", "taken"}

    def test_snoozed_is_not_final(self, alice):
        med = post(alice, medication())
        alice.push([adh_op(med, "snoozed")])
        assert alice.client.get("/api/v1/adherence/doses/").json()["results"][0]["status"] == "snoozed"

    def test_snooze_requires_until_and_only_snooze_has_it(self, alice):
        med = post(alice, medication())
        res = alice.push([adh_op(med, "snoozed", data={"snoozed_until": None})])["results"][0]
        assert res["status"] == "rejected"
        res = alice.push([adh_op(med, "taken", data={"snoozed_until": "2030-01-18T02:50:00Z"})])["results"][0]
        assert res["status"] == "rejected"

    def test_history_is_append_only(self, alice):
        med = post(alice, medication())
        op = adh_op(med)
        alice.push([op])
        for kind in ("update", "delete"):
            bad = make_op(
                kind,
                op["entity_id"],
                {"status": "skipped"} if kind == "update" else None,
                base=1,
                entity_type="adherence",
            )
            res = alice.push([bad])["results"][0]
            assert res["status"] == "rejected", kind
        assert alice.client.get("/api/v1/adherence/").json()["results"][0]["status"] == "taken"

    def test_same_event_id_different_content_is_refused(self, alice):
        med = post(alice, medication())
        op = adh_op(med)
        alice.push([op])
        clash = adh_op(med, "skipped", entity_id=op["entity_id"])
        assert alice.push([clash])["results"][0]["status"] == "rejected"

    def test_unknown_fields_and_bad_values_rejected(self, alice):
        med = post(alice, medication())
        assert alice.push([adh_op(med, data={"surprise": 1})])["results"][0]["status"] == "rejected"
        assert alice.push([adh_op(med, data={"status": "overdosed"})])["results"][0]["status"] == "rejected"
        assert (
            alice.push([adh_op(med, data={"original_start": "tomorrow"})])["results"][0]["status"]
            == "rejected"
        )
        future = adh_op(med, data={"occurred_at": "2040-01-01T00:00:00Z"})
        assert alice.push([future])["results"][0]["status"] == "rejected"

    def test_event_for_unknown_or_non_medication_reminder_rejected(self, alice):
        plain = post(alice, {"title": "x", "due_at": DUE, "timezone": "UTC"})
        assert alice.push([adh_op(plain)])["results"][0]["status"] == "rejected"
        ghost = {"id": str(uuid.uuid4()), "title": "ghost"}
        assert alice.push([adh_op(ghost)])["results"][0]["status"] == "rejected"

    def test_history_survives_schedule_edit_and_deletion(self, alice):
        med = post(alice, medication())
        alice.push([adh_op(med)])
        alice.client.patch(
            f"{URL}{med['id']}/",
            {"title": "Vitamin D3", "due_at": "2030-01-18T09:00:00+05:30", "base_revision": 1},
            format="json",
        )
        alice.client.delete(f"{URL}{med['id']}/")
        hist = alice.client.get("/api/v1/adherence/").json()["results"]
        assert len(hist) == 1 and hist[0]["medication_name"] == "Vitamin D"  # name snapshotted at the time
        assert hist[0]["status"] == "taken"

    def test_late_event_for_deleted_schedule_still_accepted(self, alice):
        med = post(alice, medication())
        alice.client.delete(f"{URL}{med['id']}/")
        res = alice.push([adh_op(med)])["results"][0]  # recorded offline before the delete arrived
        assert res["status"] == "applied"

    def test_claimed_occurrence_id_must_match(self, alice):
        med = post(alice, medication())
        good = str(occurrence_id(uuid.UUID(med["id"]), parse_key("2030-01-18T08:00:00")))
        assert alice.push([adh_op(med, data={"occurrence_id": good})])["results"][0]["status"] == "applied"
        bad = alice.push([adh_op(med, "skipped", data={"occurrence_id": str(uuid.uuid4())})])
        assert bad["results"][0]["status"] == "rejected"
        assert bad["results"][0]["error"]["code"] == "occurrence_id_mismatch"

    def test_dismissal_has_no_server_representation(self, alice):
        """There is no endpoint or status that means 'dismissed': only explicit user actions exist."""
        from apps.reminders.models import AdherenceStatus

        assert set(AdherenceStatus.values) == {"taken", "skipped", "snoozed", "missed"}

    def test_isolation_between_users(self, alice, bob):
        med = post(alice, medication())
        alice.push([adh_op(med)])
        assert bob.client.get("/api/v1/adherence/").json()["results"] == []
        assert bob.client.get("/api/v1/adherence/doses/").json()["results"] == []
        res = bob.push([adh_op(med)])["results"][0]  # bob cannot attach events to alice's medication
        assert res["status"] == "rejected"
        assert bob.pull_all()[0] == []

    def test_cannot_reuse_another_users_event_id(self, alice, bob):
        med_a = post(alice, medication())
        op = adh_op(med_a)
        alice.push([op])
        med_b = post(bob, medication())
        steal = adh_op(med_b, entity_id=op["entity_id"])
        assert bob.push([steal])["results"][0]["status"] == "rejected"

    def test_history_pagination_and_filters(self, alice):
        med = post(alice, medication())
        ops = []
        for day in range(8, 18):
            ops.append(
                adh_op(
                    med,
                    start=f"2030-01-{day:02d}T08:00:00",
                    data={
                        "scheduled_at": f"2030-01-{day:02d}T02:30:00Z",
                        "occurred_at": f"2030-01-{day:02d}T02:40:00Z",
                    },
                )
            )
        alice.push(ops)
        page = alice.client.get("/api/v1/adherence/", {"limit": 4}).json()
        assert page["count"] == 10 and len(page["results"]) == 4 and page["next"]
        assert page["results"][0]["original_start"].startswith("2030-01-17")  # newest first
        f = alice.client.get(
            "/api/v1/adherence/", {"from": "2030-01-10T00:00:00Z", "to": "2030-01-12T00:00:00Z"}
        ).json()
        assert f["count"] == 2
        assert alice.client.get("/api/v1/adherence/", {"status": "missed"}).json()["count"] == 0
        assert alice.client.get("/api/v1/adherence/", {"limit": 500}).status_code == 200

    def test_unauthenticated_rejected(self, db):
        from rest_framework.test import APIClient

        assert APIClient().get("/api/v1/adherence/").status_code == 401

    def test_adherence_write_via_sync_only(self, alice):
        assert alice.client.post("/api/v1/adherence/", {}, format="json").status_code == 405

    def test_cursor_pull_pages_do_not_skip_events(self, alice, alice_laptop):
        med = post(alice, medication())
        alice.push([adh_op(med, start=f"2030-01-{d:02d}T08:00:00") for d in range(8, 16)])
        got, cursor = [], 0
        while True:
            page = alice_laptop.pull(cursor, limit=3)
            got += [c for c in page["changes"] if c["entity_type"] == "adherence"]
            cursor = page["next_cursor"]
            if not page["has_more"]:
                break
        assert len(got) == 8 and len({c["entity_id"] for c in got}) == 8
