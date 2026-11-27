"""Concurrency and locking behaviour that SQLite cannot reproduce. Needs TEST_DATABASE_URL (PostgreSQL)."""

import threading
import uuid

import pytest
from django.db import connection, connections

from apps.accounts.models import User
from apps.devices import services as device_services
from apps.reminders.models import Reminder
from apps.reminders.services import update_reminder
from apps.sync.models import SyncChange, SyncState
from apps.sync.push import process_operation
from tests.conftest import create_data, make_op

pytestmark = [pytest.mark.pg, pytest.mark.django_db(transaction=True)]


def run_parallel(fn, n):
    """Run fn(i) in n threads released simultaneously; return results (exceptions captured)."""
    barrier = threading.Barrier(n)
    results: list = [None] * n

    def worker(i):
        try:
            barrier.wait()
            results[i] = fn(i)
        except Exception as exc:  # noqa: BLE001
            results[i] = exc
        finally:
            connections.close_all()

    threads = [threading.Thread(target=worker, args=(i,)) for i in range(n)]
    for t in threads:
        t.start()
    for t in threads:
        t.join(30)
    return results


@pytest.fixture
def actor():
    user = User.objects.create_user("conc@example.com", "correct-horse-battery-staple-91")
    device = device_services.register_device(user, name="Phone", platform="android")
    return user, device


def test_is_postgres():
    assert connection.vendor == "postgresql"


def test_simultaneous_duplicate_push_applies_once(actor):
    user, device = actor
    eid = uuid.uuid4()
    op = make_op("create", eid, create_data())
    results = run_parallel(lambda i: process_operation(user, device, op, 0), 8)
    assert not [r for r in results if isinstance(r, Exception)], results
    statuses = sorted(r["status"] for r in results)
    assert statuses == ["already_applied"] * 7 + ["applied"]
    assert Reminder.objects.filter(pk=eid).count() == 1
    assert SyncChange.objects.filter(user=user).count() == 1


def test_concurrent_updates_same_base_one_wins_others_conflict(actor):
    user, device = actor
    eid = uuid.uuid4()
    process_operation(user, device, make_op("create", eid, create_data()), 0)
    ops = [make_op("update", eid, {"title": f"writer {i}"}, base=1) for i in range(6)]
    results = run_parallel(lambda i: process_operation(user, device, ops[i], i), 6)
    assert not [r for r in results if isinstance(r, Exception)], results
    statuses = [r["status"] for r in results]
    assert statuses.count("applied") == 1 and statuses.count("conflict") == 5
    row = Reminder.objects.get(pk=eid)
    assert row.revision == 2
    winner = next(r for r in results if r["status"] == "applied")
    assert row.title == winner["entity"]["title"]
    for loser in (r for r in results if r["status"] == "conflict"):
        assert loser["conflict"]["server_entity"]["title"] == row.title


def test_concurrent_writes_produce_gap_free_unique_sequence(actor):
    user, device = actor
    n = 12
    results = run_parallel(
        lambda i: process_operation(user, device, make_op("create", uuid.uuid4(), create_data(f"r{i}")), i), n
    )
    assert all(not isinstance(r, Exception) and r["status"] == "applied" for r in results), results
    seqs = sorted(SyncChange.objects.filter(user=user).values_list("seq", flat=True))
    assert seqs == list(range(1, n + 1))
    assert SyncState.objects.get(user=user).last_seq == n


def test_cursor_never_skips_changes_committed_out_of_order(actor):
    """Readers polling during concurrent writes always see a contiguous prefix of seqs."""
    from apps.sync.pull import pull_changes

    user, device = actor
    stop = threading.Event()
    observed: list[int] = []

    def reader():
        cursor = 0
        try:
            while not stop.is_set():
                page = pull_changes(user, cursor, 50)
                observed.extend(c["seq"] for c in page["changes"])
                cursor = page["next_cursor"]
        finally:
            connections.close_all()

    t = threading.Thread(target=reader)
    t.start()
    run_parallel(
        lambda i: process_operation(user, device, make_op("create", uuid.uuid4(), create_data(f"r{i}")), i),
        20,
    )
    stop.set()
    t.join(30)
    final = []
    cursor = observed[-1] if observed else 0
    while True:
        page = pull_changes(user, cursor, 50)
        final.extend(c["seq"] for c in page["changes"])
        cursor = page["next_cursor"]
        if not page["has_more"]:
            break
    assert observed + final == list(range(1, 21))


def test_concurrent_update_and_delete_serialise(actor):
    user, device = actor
    eid = uuid.uuid4()
    process_operation(user, device, make_op("create", eid, create_data()), 0)

    def act(i):
        if i == 0:
            return process_operation(user, device, make_op("delete", eid, base=1), 0)
        return process_operation(user, device, make_op("update", eid, {"title": "edit"}, base=1), 1)

    results = run_parallel(act, 2)
    assert not [r for r in results if isinstance(r, Exception)], results
    row = Reminder.objects.get(pk=eid)
    assert row.revision == 2  # exactly one of the two applied
    assert sorted(r["status"] for r in results) == ["applied", "conflict"]


def test_service_level_stale_update_is_atomic_under_race(actor):
    user, device = actor
    eid = uuid.uuid4()
    process_operation(user, device, make_op("create", eid, create_data()), 0)
    from apps.reminders.services import RevisionConflict

    def act(i):
        try:
            update_reminder(user, eid, {"title": f"t{i}"}, base_revision=1)
            return "ok"
        except RevisionConflict:
            return "conflict"

    out = run_parallel(act, 5)
    assert out.count("ok") == 1 and out.count("conflict") == 4


# ---------------------------------------------------------------- Phase 2: occurrences


def _series(user, device):
    from tests.test_phase2_sync import occ_op, series_data  # noqa: F401

    sid = uuid.uuid4()
    res = process_operation(user, device, make_op("create", sid, series_data()), 0)
    assert res["status"] == "applied", res
    return sid


def test_simultaneous_duplicate_occurrence_push_applies_once(actor):
    from apps.reminders.models import OccurrenceOverride
    from tests.test_phase2_sync import LOCAL, occ_op

    user, device = actor
    sid = _series(user, device)
    op = occ_op(sid, LOCAL, {"status": "completed"})
    results = run_parallel(lambda i: process_operation(user, device, op, 0), 8)
    assert not [r for r in results if isinstance(r, Exception)], results
    assert sorted(r["status"] for r in results) == ["already_applied"] * 7 + ["applied"]
    assert OccurrenceOverride.objects.count() == 1
    assert SyncChange.objects.filter(user=user, entity_type="occurrence").count() == 1


def test_concurrent_creation_of_the_same_occurrence_override_has_no_duplicates(actor):
    from apps.reminders.models import OccurrenceOverride
    from tests.test_phase2_sync import LOCAL, occ_op

    user, device = actor
    sid = _series(user, device)
    ops = [occ_op(sid, LOCAL, {"status": "completed" if i % 2 else "skipped"}) for i in range(6)]
    results = run_parallel(lambda i: process_operation(user, device, ops[i], i), 6)
    assert not [r for r in results if isinstance(r, Exception)], results
    statuses = [r["status"] for r in results]
    assert statuses.count("applied") == 1 and statuses.count("conflict") == 5, results
    assert OccurrenceOverride.objects.filter(series_id=sid).count() == 1
    assert SyncChange.objects.filter(user=user, entity_type="occurrence").count() == 1


def test_concurrent_distinct_occurrences_get_gap_free_sequence(actor):
    from apps.reminders.models import OccurrenceOverride
    from tests.test_phase2_sync import occ_op

    user, device = actor
    sid = _series(user, device)
    days = [f"2030-01-{d:02d}T09:00:00" for d in range(19, 31)]
    results = run_parallel(
        lambda i: process_operation(user, device, occ_op(sid, days[i], {"status": "completed"}), i), len(days)
    )
    assert all(not isinstance(r, Exception) and r["status"] == "applied" for r in results), results
    assert OccurrenceOverride.objects.filter(series_id=sid).count() == len(days)
    seqs = sorted(SyncChange.objects.filter(user=user).values_list("seq", flat=True))
    assert seqs == list(range(1, len(days) + 2))  # +1 for the series create


def test_concurrent_snooze_and_complete_of_one_occurrence_serialise(actor):
    from tests.test_phase2_sync import LOCAL, occ_op

    user, device = actor
    sid = _series(user, device)

    def act(i):
        values = {"status": "completed"} if i == 0 else {"snoozed_until": "2030-01-21T08:00:00Z"}
        return process_operation(user, device, occ_op(sid, LOCAL, values), i)

    results = run_parallel(act, 2)
    assert not [r for r in results if isinstance(r, Exception)], results
    assert sorted(r["status"] for r in results) == ["applied", "conflict"]  # coupled fields never merge


def test_concurrent_series_edit_and_occurrence_complete_both_survive(actor):
    from apps.reminders.models import OccurrenceOverride
    from tests.test_phase2_sync import LOCAL, occ_op

    user, device = actor
    sid = _series(user, device)

    def act(i):
        if i == 0:
            return process_operation(user, device, make_op("update", sid, {"title": "Edited"}, base=1), 0)
        return process_operation(user, device, occ_op(sid, LOCAL, {"status": "completed"}), 1)

    results = run_parallel(act, 2)
    assert [r["status"] for r in results] == ["applied", "applied"]
    assert Reminder.objects.get(pk=sid).title == "Edited"
    assert OccurrenceOverride.objects.get().status == "completed"
