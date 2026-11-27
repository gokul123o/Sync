"""Pure unit tests of the recurrence engine (no database)."""

from datetime import UTC, date, datetime, timedelta
from zoneinfo import ZoneInfo

import pytest
from dateutil.rrule import rrulestr

from apps.reminders.recurrence import (
    RecurrenceError,
    TooManyOccurrences,
    day_bounds,
    is_occurrence,
    iter_local,
    occurrences_in_window,
    parse_recurrence,
    resolve_local,
    validate_for_start,
)

NY = ZoneInfo("America/New_York")
KOL = ZoneInfo("Asia/Kolkata")


def gen(rrule, start, until=None, exdates=(), limit=60):
    rule = parse_recurrence({"rrule": rrule, "exdates": list(exdates)})
    it = iter_local(rule, start, to_local=until)
    out = []
    for x in it:
        out.append(x)
        if len(out) >= limit:
            break
    return out


def dates(xs):
    return [x.date().isoformat() for x in xs]


S = datetime(2030, 1, 15, 9, 0)  # Tuesday


# ---------------------------------------------------------------- validation


@pytest.mark.parametrize(
    "data",
    [
        "daily",
        {},
        {"rrule": ""},
        {"rrule": "FREQ=HOURLY"},
        {"rrule": "FREQ=DAILY;INTERVAL=0"},
        {"rrule": "FREQ=DAILY;INTERVAL=abc"},
        {"rrule": "FREQ=DAILY;INTERVAL=1001"},
        {"rrule": "FREQ=DAILY;COUNT=0"},
        {"rrule": "FREQ=DAILY;COUNT=5001"},
        {"rrule": "FREQ=DAILY;COUNT=3;UNTIL=20300201"},
        {"rrule": "FREQ=DAILY;UNTIL=20300201T000000Z"},
        {"rrule": "FREQ=DAILY;UNTIL=20301301"},
        {"rrule": "FREQ=DAILY;FOO=1"},
        {"rrule": "FREQ=DAILY;BYSETPOS=1"},
        {"rrule": "FREQ=DAILY;FREQ=WEEKLY"},
        {"rrule": "FREQ=DAILY;"},
        {"rrule": "FREQ=WEEKLY;BYDAY=XX"},
        {"rrule": "FREQ=WEEKLY;BYDAY=2MO"},
        {"rrule": "FREQ=MONTHLY;BYDAY=6MO"},
        {"rrule": "FREQ=MONTHLY;BYDAY=0MO"},
        {"rrule": "FREQ=WEEKLY;BYMONTHDAY=5"},
        {"rrule": "FREQ=MONTHLY;BYMONTHDAY=0"},
        {"rrule": "FREQ=MONTHLY;BYMONTHDAY=32"},
        {"rrule": "FREQ=MONTHLY;BYMONTHDAY=5;BYDAY=MO"},
        {"rrule": "FREQ=MONTHLY;BYMONTH=3"},
        {"rrule": "FREQ=YEARLY;BYMONTH=13"},
        {"rrule": "FREQ=YEARLY;BYDAY=1MO"},
        {"rrule": "FREQ=WEEKLY;WKST=SU"},
        {"rrule": "FREQ=DAILY", "exdates": "2030-01-01"},
        {"rrule": "FREQ=DAILY", "exdates": ["01/02/2030"]},
        {"rrule": "FREQ=DAILY", "exdates": ["2030-02-30"]},
        {"rrule": "FREQ=DAILY", "extra": 1},
        {"rrule": 5},
    ],
)
def test_invalid_rules_rejected(data):
    with pytest.raises(RecurrenceError):
        parse_recurrence(data)


def test_canonical_form_is_stable():
    a = parse_recurrence(
        {
            "rrule": "rrule:freq=weekly;byday=we,mo;interval=1",
            "exdates": ["2030-02-01", "2030-01-01", "2030-02-01"],
        }
    )
    assert a.to_dict() == {"rrule": "FREQ=WEEKLY;BYDAY=MO,WE", "exdates": ["2030-01-01", "2030-02-01"]}
    b = parse_recurrence(a.to_dict())
    assert b.to_dict() == a.to_dict()


def test_start_must_be_an_occurrence():
    rule = parse_recurrence({"rrule": "FREQ=WEEKLY;BYDAY=MO"})
    with pytest.raises(RecurrenceError) as e:
        validate_for_start(rule, S)  # Tuesday
    assert e.value.field == "due_at" and "2030-01-21" in e.value.message
    validate_for_start(rule, datetime(2030, 1, 14, 9, 0))


# ---------------------------------------------------------------- daily / weekly


def test_every_day_and_interval():
    assert dates(gen("FREQ=DAILY", S, limit=3)) == ["2030-01-15", "2030-01-16", "2030-01-17"]
    assert dates(gen("FREQ=DAILY;INTERVAL=3", S, limit=3)) == ["2030-01-15", "2030-01-18", "2030-01-21"]


def test_every_weekday():
    out = gen("FREQ=WEEKLY;BYDAY=MO,TU,WE,TH,FR", S, limit=6)
    assert dates(out) == ["2030-01-15", "2030-01-16", "2030-01-17", "2030-01-18", "2030-01-21", "2030-01-22"]
    daily = gen("FREQ=DAILY;BYDAY=MO,TU,WE,TH,FR", S, limit=6)
    assert dates(daily) == dates(out)


def test_selected_weekdays_and_default_weekday():
    start = datetime(2030, 1, 14, 8, 30)  # Monday
    assert dates(gen("FREQ=WEEKLY;BYDAY=MO,WE,FR", start, limit=5)) == [
        "2030-01-14", "2030-01-16", "2030-01-18", "2030-01-21", "2030-01-23",
    ]  # fmt: skip
    assert dates(gen("FREQ=WEEKLY", start, limit=3)) == ["2030-01-14", "2030-01-21", "2030-01-28"]


def test_fortnightly_skips_alternate_weeks():
    start = datetime(2030, 1, 14, 8, 30)
    assert dates(gen("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE", start, limit=5)) == [
        "2030-01-14", "2030-01-16", "2030-01-28", "2030-01-30", "2030-02-11",
    ]  # fmt: skip


def test_weekly_start_mid_week_ignores_earlier_days_of_first_week():
    # Start Wednesday; BYDAY includes Monday of that same week, which is before the start.
    start = datetime(2030, 1, 16, 8, 0)
    assert dates(gen("FREQ=WEEKLY;BYDAY=MO,WE", start, limit=3)) == ["2030-01-16", "2030-01-21", "2030-01-23"]


# ---------------------------------------------------------------- monthly / yearly


def test_monthly_specific_day():
    assert dates(gen("FREQ=MONTHLY", S, limit=3)) == ["2030-01-15", "2030-02-15", "2030-03-15"]
    assert dates(gen("FREQ=MONTHLY;INTERVAL=2;BYMONTHDAY=15", S, limit=3)) == [
        "2030-01-15",
        "2030-03-15",
        "2030-05-15",
    ]


def test_monthly_on_31st_clamps_to_last_day_and_returns_to_31():
    start = datetime(2030, 1, 31, 9, 0)
    assert dates(gen("FREQ=MONTHLY", start, limit=6)) == [
        "2030-01-31", "2030-02-28", "2030-03-31", "2030-04-30", "2030-05-31", "2030-06-30",
    ]  # fmt: skip


def test_monthly_29th_and_30th_in_february():
    leap = datetime(2032, 1, 29, 9, 0)
    assert dates(gen("FREQ=MONTHLY", leap, limit=2)) == ["2032-01-29", "2032-02-29"]
    common = datetime(2030, 1, 30, 9, 0)
    assert dates(gen("FREQ=MONTHLY", common, limit=2)) == ["2030-01-30", "2030-02-28"]


def test_monthly_last_day_negative_index():
    start = datetime(2030, 1, 31, 9, 0)
    out = gen("FREQ=MONTHLY;BYMONTHDAY=-1", start, limit=4)
    assert dates(out) == ["2030-01-31", "2030-02-28", "2030-03-31", "2030-04-30"]


def test_monthly_nth_weekday_and_clamp():
    second_tue = datetime(2030, 1, 8, 9, 0)
    assert dates(gen("FREQ=MONTHLY;BYDAY=2TU", second_tue, limit=3)) == [
        "2030-01-08",
        "2030-02-12",
        "2030-03-12",
    ]
    last_fri = datetime(2030, 1, 25, 9, 0)
    assert dates(gen("FREQ=MONTHLY;BYDAY=-1FR", last_fri, limit=3)) == [
        "2030-01-25",
        "2030-02-22",
        "2030-03-29",
    ]
    # 5th Tuesday exists in Jan 2030 (29th) but not in Feb: clamps to the last Tuesday.
    fifth = datetime(2030, 1, 29, 9, 0)
    assert dates(gen("FREQ=MONTHLY;BYDAY=5TU", fifth, limit=2)) == ["2030-01-29", "2030-02-26"]


def test_monthly_every_monday_plain_byday():
    start = datetime(2030, 1, 7, 9, 0)
    assert dates(gen("FREQ=MONTHLY;BYDAY=MO", start, limit=6)) == [
        "2030-01-07", "2030-01-14", "2030-01-21", "2030-01-28", "2030-02-04", "2030-02-11",
    ]  # fmt: skip


def test_yearly_and_feb_29():
    assert dates(gen("FREQ=YEARLY", S, limit=3)) == ["2030-01-15", "2031-01-15", "2032-01-15"]
    leap = datetime(2032, 2, 29, 9, 0)
    assert dates(gen("FREQ=YEARLY", leap, limit=6)) == [
        "2032-02-29", "2033-02-28", "2034-02-28", "2035-02-28", "2036-02-29", "2037-02-28",
    ]  # fmt: skip
    assert dates(gen("FREQ=YEARLY;INTERVAL=4", leap, limit=3)) == ["2032-02-29", "2036-02-29", "2040-02-29"]


def test_yearly_nth_weekday_thanksgiving():
    start = datetime(2030, 11, 28, 9, 0)
    assert dates(gen("FREQ=YEARLY;BYMONTH=11;BYDAY=4TH", start, limit=3)) == [
        "2030-11-28",
        "2031-11-27",
        "2032-11-25",
    ]


# ---------------------------------------------------------------- bounds, count, exdates


def test_count_limits_occurrences():
    assert len(gen("FREQ=DAILY;COUNT=4", S, limit=100)) == 4


def test_until_is_inclusive_date_and_datetime():
    assert dates(gen("FREQ=DAILY;UNTIL=20300117", S)) == ["2030-01-15", "2030-01-16", "2030-01-17"]
    # Date-only UNTIL includes the whole day even though the series time is 09:00.
    assert len(gen("FREQ=DAILY;UNTIL=20300117T090000", S)) == 3
    assert len(gen("FREQ=DAILY;UNTIL=20300117T085959", S)) == 2


def test_exdates_remove_occurrences_but_still_consume_count():
    out = gen("FREQ=DAILY;COUNT=4", S, exdates=["2030-01-16"])
    assert dates(out) == ["2030-01-15", "2030-01-17", "2030-01-18"]  # 4 generated, 1 excluded


def test_exdates_match_by_local_date():
    out = gen("FREQ=DAILY", S, exdates=["2030-01-15"], limit=2)
    assert dates(out) == ["2030-01-16", "2030-01-17"]


def test_fast_forward_equals_filtered_full_generation():
    cases = [
        ("FREQ=DAILY;INTERVAL=3", S),
        ("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE", datetime(2030, 1, 14, 8, 0)),
        ("FREQ=MONTHLY;BYMONTHDAY=31", datetime(2030, 1, 31, 8, 0)),
        ("FREQ=YEARLY;INTERVAL=3", S),
    ]
    lo, hi = datetime(2034, 3, 1), datetime(2036, 9, 1)
    for text, start in cases:
        rule = parse_recurrence({"rrule": text})
        full = [x for x in iter_local(rule, start, to_local=hi) if x >= lo]
        fast = list(iter_local(rule, start, from_local=lo, to_local=hi))
        assert fast == full, text


def test_count_rules_never_fast_forward_incorrectly():
    rule = parse_recurrence({"rrule": "FREQ=DAILY;COUNT=10"})
    assert list(iter_local(rule, S, from_local=datetime(2030, 3, 1))) == []
    assert len(list(iter_local(rule, S, from_local=datetime(2030, 1, 20)))) == 5  # days 20..24


def test_is_occurrence():
    rule = parse_recurrence({"rrule": "FREQ=WEEKLY;BYDAY=TU"})
    assert is_occurrence(rule, S, datetime(2030, 1, 22, 9, 0))
    assert not is_occurrence(rule, S, datetime(2030, 1, 23, 9, 0))
    assert not is_occurrence(rule, S, datetime(2030, 1, 22, 9, 1))


def test_open_ended_rule_that_never_matches_terminates():
    # Interval 7 keeps hitting Tuesdays; BYDAY=MO never matches, so nothing is produced and it must not hang.
    rule = parse_recurrence({"rrule": "FREQ=DAILY;INTERVAL=7;BYDAY=MO"})
    assert list(iter_local(rule, S)) == []


# ---------------------------------------------------------------- dateutil cross-check


@pytest.mark.parametrize(
    "text,start",
    [
        ("FREQ=DAILY;INTERVAL=3", datetime(2030, 1, 15, 9, 0)),
        ("FREQ=WEEKLY;INTERVAL=2;BYDAY=MO,WE,FR", datetime(2030, 1, 14, 9, 0)),
        ("FREQ=WEEKLY;BYDAY=SU,SA", datetime(2030, 1, 12, 9, 0)),
        ("FREQ=MONTHLY;BYMONTHDAY=15", datetime(2030, 1, 15, 9, 0)),
        ("FREQ=MONTHLY;INTERVAL=5;BYMONTHDAY=10,20", datetime(2030, 1, 10, 9, 0)),
        ("FREQ=MONTHLY;BYDAY=2TU", datetime(2030, 1, 8, 9, 0)),
        ("FREQ=MONTHLY;BYDAY=-1FR", datetime(2030, 1, 25, 9, 0)),
        ("FREQ=MONTHLY;BYMONTHDAY=-2", datetime(2030, 1, 30, 9, 0)),
        ("FREQ=YEARLY;BYMONTH=11;BYDAY=4TH", datetime(2030, 11, 28, 9, 0)),
        ("FREQ=YEARLY", datetime(2030, 7, 4, 9, 0)),
        ("FREQ=DAILY;COUNT=12", datetime(2030, 1, 15, 9, 0)),
        ("FREQ=WEEKLY;COUNT=7;BYDAY=MO,TH", datetime(2030, 1, 14, 9, 0)),
    ],
)
def test_matches_python_dateutil_when_no_clamping_applies(text, start):
    end = datetime(2036, 12, 31, 23, 59)
    mine = list(iter_local(parse_recurrence({"rrule": text}), start, to_local=end))
    theirs = list(rrulestr(text, dtstart=start).between(start, end, inc=True))
    assert mine == theirs


# ---------------------------------------------------------------- time zones / DST


def test_nonexistent_local_time_shifts_forward():
    # 2030-03-10 02:30 does not exist in New York (clocks jump 02:00 -> 03:00).
    assert resolve_local(datetime(2030, 3, 10, 2, 30), NY) == datetime(
        2030, 3, 10, 7, 30, tzinfo=UTC
    )  # = 03:30 EDT


def test_ambiguous_local_time_uses_first_instant():
    # 2030-11-03 01:30 occurs twice; first is EDT (UTC-4).
    assert resolve_local(datetime(2030, 11, 3, 1, 30), NY) == datetime(2030, 11, 3, 5, 30, tzinfo=UTC)


def test_daily_series_keeps_wall_clock_across_dst():
    rule = parse_recurrence({"rrule": "FREQ=DAILY"})
    start = datetime(2030, 3, 8, 9, 0)
    resolved = [resolve_local(x, NY) for x in iter_local(rule, start, to_local=datetime(2030, 3, 11, 9, 0))]
    assert [r.hour for r in resolved] == [14, 14, 13, 13]  # 9:00 EST=14Z, after Mar 10 EDT=13Z
    assert resolved[2] - resolved[1] == timedelta(hours=23)


def test_day_bounds_are_not_always_24_hours():
    lo, hi = day_bounds(date(2030, 3, 10), NY)
    assert hi - lo == timedelta(hours=23)
    lo, hi = day_bounds(date(2030, 11, 3), NY)
    assert hi - lo == timedelta(hours=25)
    lo, hi = day_bounds(date(2030, 6, 1), KOL)
    assert hi - lo == timedelta(hours=24)


def test_time_zone_change_keeps_local_wall_time_new_instants():
    rule = parse_recurrence({"rrule": "FREQ=DAILY"})
    start = datetime(2030, 1, 15, 9, 0)
    in_ny = occurrences_in_window(
        rule, start, NY, datetime(2030, 1, 15, tzinfo=UTC), datetime(2030, 1, 17, tzinfo=UTC)
    )
    in_kol = occurrences_in_window(
        rule, start, KOL, datetime(2030, 1, 15, tzinfo=UTC), datetime(2030, 1, 17, tzinfo=UTC)
    )
    assert [o[0] for o in in_ny] == [o[0] for o in in_kol][: len(in_ny)]  # same local identity
    assert in_ny[0][1] == datetime(2030, 1, 15, 14, 0, tzinfo=UTC)
    assert in_kol[0][1] == datetime(2030, 1, 15, 3, 30, tzinfo=UTC)


def test_window_is_half_open_and_bounded():
    rule = parse_recurrence({"rrule": "FREQ=DAILY"})
    ws = datetime(2030, 1, 15, 3, 30, tzinfo=UTC)  # exactly the first Kolkata occurrence
    out = occurrences_in_window(rule, S, KOL, ws, ws + timedelta(days=3))
    assert [o[0].date().isoformat() for o in out] == ["2030-01-15", "2030-01-16", "2030-01-17"]
    out = occurrences_in_window(rule, S, KOL, ws + timedelta(seconds=1), ws + timedelta(days=1))
    assert out == []


def test_window_far_in_the_future_is_cheap_and_correct():
    rule = parse_recurrence({"rrule": "FREQ=DAILY"})
    ws = datetime(2090, 6, 1, tzinfo=UTC)
    out = occurrences_in_window(rule, S, KOL, ws, ws + timedelta(days=2))
    assert len(out) == 2


def test_too_many_occurrences_guard():
    rule = parse_recurrence({"rrule": "FREQ=DAILY"})
    with pytest.raises(TooManyOccurrences):
        occurrences_in_window(
            rule, S, KOL, datetime(2030, 1, 1, tzinfo=UTC), datetime(2032, 1, 1, tzinfo=UTC), limit=100
        )
