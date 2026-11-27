"""Recurrence engine: a strict RFC 5545 RRULE subset evaluated on wall-clock time.

Pure functions, no Django/database access. See docs/recurrence-and-timezones.md for policy.

Rules are evaluated on *naive local* datetimes in the reminder's IANA zone; each occurrence is
then resolved to a UTC instant (`resolve_local`). Calendar arithmetic is done on dates, never by
adding fixed seconds, so months/years/DST behave correctly.

Policies (all tested):
  * Day missing from a month (31st in April, Feb 29 in common years) clamps to the month's last day.
    An ordinal weekday that does not exist (5th Tuesday) clamps to the last such weekday.
  * COUNT counts every generated occurrence (including excluded ones, like RFC 5545 EXDATE).
  * UNTIL is inclusive. A date-only UNTIL includes the whole day.
  * Nonexistent local time (DST gap) is shifted forward by the gap; ambiguous time uses the first instant.
"""

import calendar
import re
from collections.abc import Iterator
from dataclasses import dataclass
from datetime import UTC, date, datetime, time, timedelta
from typing import Any
from zoneinfo import ZoneInfo

WEEKDAY_CODES = ("MO", "TU", "WE", "TH", "FR", "SA", "SU")
WEEKDAY_INDEX = {c: i for i, c in enumerate(WEEKDAY_CODES)}
FREQS = ("DAILY", "WEEKLY", "MONTHLY", "YEARLY")
MAX_INTERVAL = 1000
MAX_COUNT = 5000
MAX_EXDATES = 366
MAX_EMPTY_PERIODS = 2000

_BYDAY_RE = re.compile(r"^([+-]?\d{1,2})?(MO|TU|WE|TH|FR|SA|SU)$")
_UNTIL_RE = re.compile(r"^(\d{4})(\d{2})(\d{2})(?:T(\d{2})(\d{2})(\d{2}))?$")


class RecurrenceError(ValueError):
    """Invalid recurrence configuration. `field` names the offending input."""

    def __init__(self, message: str, field: str = "rrule") -> None:
        super().__init__(message)
        self.message = message
        self.field = field


class TooManyOccurrences(RuntimeError):
    pass


@dataclass(frozen=True)
class Rule:
    freq: str
    interval: int = 1
    byday: tuple[tuple[int | None, int], ...] = ()  # (ordinal or None, weekday 0=Mon)
    bymonthday: tuple[int, ...] = ()
    bymonth: int | None = None
    count: int | None = None
    until: datetime | None = None  # inclusive naive local bound
    until_text: str | None = None
    exdates: frozenset[date] = frozenset()

    def to_rrule(self) -> str:
        parts = [f"FREQ={self.freq}"]
        if self.interval != 1:
            parts.append(f"INTERVAL={self.interval}")
        if self.byday:
            tokens = [
                f"{'' if o is None else o}{WEEKDAY_CODES[w]}"
                for o, w in sorted(self.byday, key=lambda t: (t[0] or 0, t[1]))
            ]
            parts.append("BYDAY=" + ",".join(tokens))
        if self.bymonthday:
            parts.append("BYMONTHDAY=" + ",".join(str(d) for d in sorted(self.bymonthday)))
        if self.bymonth is not None:
            parts.append(f"BYMONTH={self.bymonth}")
        if self.count is not None:
            parts.append(f"COUNT={self.count}")
        if self.until_text:
            parts.append(f"UNTIL={self.until_text}")
        return ";".join(parts)

    def to_dict(self) -> dict[str, Any]:
        """Canonical JSON form stored in the database (stable, so change detection is exact)."""
        return {"rrule": self.to_rrule(), "exdates": sorted(d.isoformat() for d in self.exdates)}


# ----------------------------------------------------------------------------- parsing


def _int(value: str, what: str, lo: int, hi: int) -> int:
    if not re.fullmatch(r"[+-]?\d+", value):
        raise RecurrenceError(f"{what} must be an integer.")
    n = int(value)
    if not lo <= n <= hi:
        raise RecurrenceError(f"{what} must be between {lo} and {hi}.")
    return n


def parse_recurrence(data: Any) -> Rule:
    """Validate and normalise recurrence input. Raises RecurrenceError; never falls back silently."""
    if not isinstance(data, dict):
        raise RecurrenceError("Recurrence must be an object with an 'rrule' string.", "recurrence")
    unknown = sorted(set(data) - {"rrule", "exdates"})
    if unknown:
        raise RecurrenceError(f"Unknown recurrence keys: {', '.join(unknown)}.", "recurrence")
    text = data.get("rrule")
    if not isinstance(text, str) or not text.strip():
        raise RecurrenceError("'rrule' is required and must be a non-empty string.")
    if len(text) > 200:
        raise RecurrenceError("'rrule' is too long.")
    if text.upper().startswith("RRULE:"):
        text = text[6:]

    parts: dict[str, str] = {}
    for piece in text.strip().split(";"):
        if piece.count("=") != 1:
            raise RecurrenceError(f"Malformed rule component {piece!r}.")
        key, value = (s.strip().upper() for s in piece.split("="))
        if key in parts:
            raise RecurrenceError(f"Duplicate component {key}.")
        if not value:
            raise RecurrenceError(f"Empty value for {key}.")
        parts[key] = value

    allowed = {"FREQ", "INTERVAL", "BYDAY", "BYMONTHDAY", "BYMONTH", "COUNT", "UNTIL", "WKST"}
    for key in parts:
        if key not in allowed:
            raise RecurrenceError(f"Unsupported rule component {key}.")
    freq = parts.get("FREQ")
    if freq not in FREQS:
        raise RecurrenceError("FREQ must be one of DAILY, WEEKLY, MONTHLY, YEARLY.")
    if parts.get("WKST", "MO") != "MO":
        raise RecurrenceError("Only WKST=MO is supported.")

    interval = _int(parts["INTERVAL"], "INTERVAL", 1, MAX_INTERVAL) if "INTERVAL" in parts else 1
    count = _int(parts["COUNT"], "COUNT", 1, MAX_COUNT) if "COUNT" in parts else None
    if "COUNT" in parts and "UNTIL" in parts:
        raise RecurrenceError("COUNT and UNTIL are mutually exclusive.")

    until = until_text = None
    if "UNTIL" in parts:
        until_text = parts["UNTIL"]
        m = _UNTIL_RE.match(until_text)
        if not m:
            raise RecurrenceError("UNTIL must be local YYYYMMDD or YYYYMMDDTHHMMSS (no 'Z').")
        y, mo, d, hh, mi, ss = (int(g) if g is not None else None for g in m.groups())
        try:
            if hh is None:
                until = datetime(y, mo, d, 23, 59, 59, 999999)  # type: ignore[arg-type]
            else:
                until = datetime(y, mo, d, hh, mi, ss)  # type: ignore[arg-type]
        except ValueError:
            raise RecurrenceError("UNTIL is not a valid date/time.") from None

    byday: list[tuple[int | None, int]] = []
    if "BYDAY" in parts:
        for token in parts["BYDAY"].split(","):
            m = _BYDAY_RE.match(token)
            if not m:
                raise RecurrenceError(f"Invalid BYDAY value {token!r}.")
            ordinal = None
            if m.group(1):
                ordinal = int(m.group(1))
                if ordinal == 0 or abs(ordinal) > 5:
                    raise RecurrenceError("BYDAY ordinals must be 1..5 or -1..-5.")
                if freq in ("DAILY", "WEEKLY"):
                    raise RecurrenceError("BYDAY ordinals are only valid with MONTHLY or YEARLY.")
            entry = (ordinal, WEEKDAY_INDEX[m.group(2)])
            if entry not in byday:
                byday.append(entry)

    bymonthday: list[int] = []
    if "BYMONTHDAY" in parts:
        if freq not in ("MONTHLY", "YEARLY"):
            raise RecurrenceError("BYMONTHDAY is only valid with MONTHLY or YEARLY.")
        if byday:
            raise RecurrenceError("BYMONTHDAY cannot be combined with BYDAY.")
        for token in parts["BYMONTHDAY"].split(","):
            n = _int(token, "BYMONTHDAY", -31, 31)
            if n == 0:
                raise RecurrenceError("BYMONTHDAY cannot be 0.")
            if n not in bymonthday:
                bymonthday.append(n)

    bymonth = None
    if "BYMONTH" in parts:
        if freq != "YEARLY":
            raise RecurrenceError("BYMONTH is only valid with YEARLY.")
        bymonth = _int(parts["BYMONTH"], "BYMONTH", 1, 12)
    if freq == "YEARLY" and byday and bymonth is None:
        raise RecurrenceError("YEARLY with BYDAY requires BYMONTH.")

    exdates: set[date] = set()
    raw_ex = data.get("exdates", [])
    if not isinstance(raw_ex, list) or len(raw_ex) > MAX_EXDATES:
        raise RecurrenceError(f"'exdates' must be a list of at most {MAX_EXDATES} dates.", "exdates")
    for item in raw_ex:
        try:
            if not isinstance(item, str) or not re.fullmatch(r"\d{4}-\d{2}-\d{2}", item):
                raise ValueError
            exdates.add(date.fromisoformat(item))
        except ValueError:
            raise RecurrenceError(f"Invalid exdate {item!r}; use YYYY-MM-DD.", "exdates") from None

    return Rule(
        freq=freq,
        interval=interval,
        byday=tuple(byday),
        bymonthday=tuple(bymonthday),
        bymonth=bymonth,
        count=count,
        until=until,
        until_text=until_text,
        exdates=frozenset(exdates),
    )


def validate_for_start(rule: Rule, start_local: datetime) -> None:
    """The series start must itself be an occurrence, otherwise the stored due date would not match
    the schedule (e.g. due Tuesday but BYDAY=MO)."""
    first = next(iter_local(rule, start_local, apply_exdates=False), None)
    if first != start_local:
        shown = first.isoformat() if first else "none"
        raise RecurrenceError(
            f"due_at must match the recurrence rule (first occurrence would be {shown}).", "due_at"
        )


# ----------------------------------------------------------------------------- generation


def _add_months(year: int, month: int, delta: int) -> tuple[int, int]:
    index = year * 12 + (month - 1) + delta
    return index // 12, index % 12 + 1


def _month_dates(rule: Rule, start_date: date, year: int, month: int) -> list[date]:
    ndays = calendar.monthrange(year, month)[1]
    days: set[int] = set()
    if rule.byday:
        for ordinal, wd in rule.byday:
            cand = [d for d in range(1, ndays + 1) if date(year, month, d).weekday() == wd]
            if ordinal is None:
                days.update(cand)
            elif ordinal > 0:
                days.add(cand[ordinal - 1] if ordinal <= len(cand) else cand[-1])
            else:
                days.add(cand[ordinal] if -ordinal <= len(cand) else cand[0])
    else:
        for md in rule.bymonthday or (start_date.day,):
            day = md if md > 0 else ndays + 1 + md
            days.add(min(max(day, 1), ndays))  # clamp: missing day -> last day of month
    return [date(year, month, d) for d in sorted(days)]


def _period_dates(rule: Rule, start: datetime, p: int) -> list[date]:
    sd = start.date()
    if rule.freq == "DAILY":
        d = sd + timedelta(days=p * rule.interval)
        if rule.byday and d.weekday() not in {wd for _, wd in rule.byday}:
            return []
        return [d]
    if rule.freq == "WEEKLY":
        week_start = sd - timedelta(days=sd.weekday()) + timedelta(weeks=p * rule.interval)
        weekdays = sorted({wd for _, wd in rule.byday}) or [sd.weekday()]
        return [week_start + timedelta(days=w) for w in weekdays]
    if rule.freq == "MONTHLY":
        y, m = _add_months(sd.year, sd.month, p * rule.interval)
        return _month_dates(rule, sd, y, m)
    y = sd.year + p * rule.interval
    return _month_dates(rule, sd, y, rule.bymonth or sd.month)


def _lower_bound(rule: Rule, start: datetime, target: date) -> int:
    sd = start.date()
    if rule.freq == "DAILY":
        return (target - sd).days // rule.interval
    if rule.freq == "WEEKLY":
        return ((target - (sd - timedelta(days=sd.weekday()))).days // 7) // rule.interval
    if rule.freq == "MONTHLY":
        return ((target.year - sd.year) * 12 + target.month - sd.month) // rule.interval
    return (target.year - sd.year) // rule.interval


def iter_local(
    rule: Rule,
    start: datetime,
    *,
    from_local: datetime | None = None,
    to_local: datetime | None = None,
    apply_exdates: bool = True,
) -> Iterator[datetime]:
    """Yield naive local occurrence datetimes in ascending order, lazily.

    `from_local`/`to_local` bound the output (inclusive). The generator is always finite when
    `to_local`, `COUNT` or `UNTIL` is present; callers must bound open-ended rules.
    """
    time_of_day: time = start.time()
    emitted = 0
    p = 0
    if rule.count is None and from_local is not None and from_local > start:
        p = max(0, _lower_bound(rule, start, from_local.date()) - 1)  # COUNT rules must start at 0
    empty_streak = 0
    while True:
        try:
            dates = _period_dates(rule, start, p)
            locals_ = [datetime.combine(d, time_of_day) for d in dates]
        except (OverflowError, ValueError):
            return  # beyond year 9999
        valid = [lc for lc in locals_ if lc >= start]
        empty_streak = 0 if valid else empty_streak + 1
        if empty_streak > MAX_EMPTY_PERIODS:
            return
        for local in valid:
            if rule.until is not None and local > rule.until:
                return
            if to_local is not None and local > to_local:
                return
            emitted += 1
            if rule.count is not None and emitted > rule.count:
                return
            if apply_exdates and local.date() in rule.exdates:
                continue
            if from_local is not None and local < from_local:
                continue
            yield local
        p += 1


def is_occurrence(rule: Rule, start: datetime, local: datetime) -> bool:
    return next(iter_local(rule, start, from_local=local, to_local=local), None) == local


# ----------------------------------------------------------------------------- time zones


def resolve_local(local: datetime, tz: ZoneInfo) -> datetime:
    """Naive local wall time -> aware UTC instant.

    DST gap (nonexistent time): shifted forward by the gap (pre-transition offset, per RFC 5545).
    DST overlap (ambiguous time): the first (earlier) instant.
    """
    return local.replace(tzinfo=tz, fold=0).astimezone(UTC)


def to_local(instant: datetime, tz: ZoneInfo) -> datetime:
    return instant.astimezone(tz).replace(tzinfo=None)


def day_bounds(day: date, tz: ZoneInfo) -> tuple[datetime, datetime]:
    """UTC bounds [start, end) of a local calendar day. Not always 24h (DST)."""
    return (
        resolve_local(datetime.combine(day, time.min), tz),
        resolve_local(datetime.combine(day + timedelta(days=1), time.min), tz),
    )


def occurrences_in_window(
    rule: Rule,
    start_local: datetime,
    tz: ZoneInfo,
    window_start: datetime,
    window_end: datetime,
    *,
    limit: int = 5000,
) -> list[tuple[datetime, datetime]]:
    """(original_local, resolved_utc) pairs with resolved_utc in [window_start, window_end)."""
    # Pad by a day each side: DST shifts and offset changes move resolved instants by < 24h.
    lo = to_local(window_start, tz) - timedelta(days=1)
    hi = to_local(window_end, tz) + timedelta(days=1)
    out: list[tuple[datetime, datetime]] = []
    for local in iter_local(rule, start_local, from_local=lo, to_local=hi):
        resolved = resolve_local(local, tz)
        if window_start <= resolved < window_end:
            out.append((local, resolved))
            if len(out) > limit:
                raise TooManyOccurrences(limit)
    return out
