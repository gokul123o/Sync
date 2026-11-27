"""Occurrence model: virtual occurrences of recurring series merged with persisted overrides.

An *occurrence dict* is the single representation used by the REST feed, the sync pull
snapshot and (later) native notification scheduling. See docs/recurrence-and-timezones.md.
"""

import logging
import uuid
from datetime import UTC, date, datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

from django.db.models import Q
from django.utils import timezone

from apps.common.exceptions import ApiError

from .models import OCCURRENCE_NAMESPACE, OccurrenceOverride, Reminder
from .recurrence import (
    RecurrenceError,
    Rule,
    TooManyOccurrences,
    day_bounds,
    is_occurrence,
    occurrences_in_window,
    parse_recurrence,
    resolve_local,
    to_local,
)

logger = logging.getLogger(__name__)
MAX_WINDOW_DAYS = 366
MAX_OCCURRENCES = 5000
KEY_FORMAT = "%Y-%m-%dT%H:%M:%S"


def local_key(local: datetime) -> str:
    return local.strftime(KEY_FORMAT)


def parse_key(text: str) -> datetime:
    """Accepts YYYY-MM-DDTHH:MM:SS or the URL-friendly YYYYMMDDTHHMMSS."""
    for fmt in (KEY_FORMAT, "%Y%m%dT%H%M%S"):
        try:
            return datetime.strptime(text, fmt)
        except ValueError:
            continue
    raise ApiError("invalid_occurrence_key", "Occurrence key must be YYYYMMDDTHHMMSS (series local time).")


def occurrence_id(series_id: Any, local: datetime) -> uuid.UUID:
    return uuid.uuid5(OCCURRENCE_NAMESPACE, f"{series_id}:{local_key(local)}")


def series_context(series: Reminder) -> tuple[Rule, ZoneInfo, datetime]:
    """(rule, zone, local start). Raises RecurrenceError for legacy/invalid stored data."""
    rule = parse_recurrence(series.recurrence)
    tz = ZoneInfo(series.timezone)
    return rule, tz, to_local(series.due_at, tz)


def _iso(dt: datetime | None) -> str | None:
    return dt.astimezone(UTC).isoformat().replace("+00:00", "Z") if dt else None


def overdue_at(scheduled: datetime, effective: datetime, all_day: bool, tz: ZoneInfo) -> datetime:
    """Instant after which an unfinished occurrence is overdue.

    Timed: its effective time (snooze if any). All-day: the end of its local day, unless snoozed.
    """
    if all_day and effective == scheduled:
        return day_bounds(to_local(scheduled, tz).date(), tz)[1]
    return effective


def build_occurrence(
    reminder: Reminder,
    *,
    override: OccurrenceOverride | None,
    original_local: datetime | None,
    resolved: datetime | None,
    now: datetime,
) -> dict[str, Any]:
    """Merge a series (or one-time reminder) with its override into the canonical occurrence dict."""
    tz = ZoneInfo(reminder.timezone)
    recurring = original_local is not None
    if original_local is not None:
        assert resolved is not None
        oid = occurrence_id(reminder.pk, original_local)
        title = override.title if override and override.title is not None else reminder.title
        description = (
            override.description if override and override.description is not None else reminder.description
        )
        priority = override.priority if override and override.priority is not None else reminder.priority
        scheduled = override.due_at if override and override.due_at else resolved
        snoozed = override.snoozed_until if override else None
        status = override.status if override else "active"
        completed_at = override.completed_at if override else None
        original = resolved
        local_start = original_local
        override_revision = override.revision if override else 0
    else:
        oid = reminder.pk
        title, description, priority = reminder.title, reminder.description, reminder.priority
        scheduled = original = reminder.due_at
        snoozed = reminder.snoozed_until
        status = reminder.status
        completed_at = reminder.completed_at
        local_start = to_local(reminder.due_at, tz)
        override_revision = 0
    effective = snoozed or scheduled
    od_at = overdue_at(scheduled, effective, reminder.all_day, tz)
    is_overridden = bool(
        override
        and (
            override.title is not None
            or override.description is not None
            or override.priority is not None
            or override.due_at is not None
        )
    )
    out: dict[str, Any] = {
        "occurrence_id": str(oid),
        "series_id": str(reminder.pk) if recurring else None,
        "recurring": recurring,
        "original_start": local_key(local_start),
        "timezone": reminder.timezone,
        "all_day": reminder.all_day,
        "scheduled_at": _iso(scheduled),
        "original_scheduled_at": _iso(original),
        "effective_at": _iso(effective),
        "snoozed_until": _iso(snoozed),
        "is_snoozed": snoozed is not None,
        "is_overridden": is_overridden,
        "status": status,
        "completed_at": _iso(completed_at),
        "overdue_at": _iso(od_at),
        "is_overdue": status == "active" and od_at <= now,
        "title": title,
        "description": description,
        "category": reminder.category,
        "priority": priority,
        "kind": reminder.kind,
        "details": reminder.details,
        "enabled": reminder.enabled,
        "override_revision": override_revision,
        "series_revision": reminder.revision,
        "reminder_id": str(reminder.pk),
    }
    if recurring:
        out["override"] = (
            {
                "title": override.title,
                "description": override.description,
                "priority": override.priority,
                "due_at": _iso(override.due_at),
            }
            if override
            else None
        )
    return out


def snapshot_override(
    override: OccurrenceOverride, series: Reminder, now: datetime | None = None
) -> dict[str, Any]:
    """Authoritative snapshot of an override row (sync pull / conflicts). Includes `revision`."""
    tz = ZoneInfo(series.timezone)
    local = datetime.strptime(override.original_local, KEY_FORMAT)
    out = build_occurrence(
        series,
        override=override,
        original_local=local,
        resolved=resolve_local(local, tz),
        now=now or timezone.now(),
    )
    out["revision"] = override.revision
    return out


def virtual_snapshot(
    series: Reminder, original_local: datetime, now: datetime | None = None
) -> dict[str, Any]:
    """Snapshot of an occurrence that has no override row yet (revision 0)."""
    tz = ZoneInfo(series.timezone)
    out = build_occurrence(
        series,
        override=None,
        original_local=original_local,
        resolved=resolve_local(original_local, tz),
        now=now or timezone.now(),
    )
    out["revision"] = 0
    return out


def assert_is_occurrence(series: Reminder, original_local: datetime) -> None:
    if not series.recurrence:
        raise ApiError("not_recurring", "This reminder is not a recurring series.", status_code=400)
    try:
        rule, _, start = series_context(series)
    except RecurrenceError:
        raise ApiError("invalid_recurrence", "Stored recurrence is invalid.", status_code=409) from None
    if not is_occurrence(rule, start, original_local):
        raise ApiError(
            "not_an_occurrence",
            "No occurrence of this series starts at that local time.",
            status_code=404,
        )


# ------------------------------------------------------------------------------ feed


def _in(field: str, lo: datetime | None, hi: datetime | None) -> Q:
    q = Q(**{f"{field}__isnull": False})
    if lo is not None:
        q &= Q(**{f"{field}__gte": lo})
    if hi is not None:
        q &= Q(**{f"{field}__lt": hi})
    return q


def feed(
    user: Any,
    window_start: datetime,
    window_end: datetime,
    *,
    now: datetime,
    series_id: Any = None,
    category: str | None = None,
    one_time_unbounded_start: bool = False,
) -> list[dict[str, Any]]:
    """All occurrences touching [window_start, window_end): original, scheduled or effective time inside.

    Bounded: <= MAX_OCCURRENCES results, else 400 window_too_large. Uses a constant number of
    queries (one-time reminders, series, overrides) regardless of how many reminders exist.
    """
    results: list[dict[str, Any]] = []
    base = Reminder.objects.for_owner(user).alive()
    if category is not None:
        base = base.filter(category__iexact=category)
    if series_id is not None:
        base = base.filter(pk=series_id)
    lo_one = None if one_time_unbounded_start else window_start

    # --- one-time reminders (database-filtered) ---
    one_time = base.filter(recurrence__isnull=True).filter(
        _in("due_at", lo_one, window_end) | _in("snoozed_until", lo_one, window_end)
    )
    for r in one_time:
        results.append(build_occurrence(r, override=None, original_local=None, resolved=None, now=now))

    # --- recurring series ---
    series_list = list(base.filter(recurrence__isnull=False))
    prepared: list[tuple[Reminder, Rule, ZoneInfo, list[tuple[datetime, datetime]]]] = []
    lo_key = hi_key = None
    for s in series_list:
        try:
            rule, tz, start = series_context(s)
        except RecurrenceError:
            logger.warning("series_invalid_recurrence series=%s", s.pk)
            continue
        if rule.until is not None and resolve_local(rule.until, tz) < window_start - timedelta(days=2):
            pass_ = True  # fully before the window; keep for overrides that were moved into it
        else:
            pass_ = False
        try:
            occs = (
                []
                if pass_ or start > to_local(window_end, tz) + timedelta(days=1)
                else occurrences_in_window(
                    rule, start, tz, window_start, window_end, limit=MAX_OCCURRENCES - len(results)
                )
            )
        except TooManyOccurrences:
            raise ApiError("window_too_large", "Too many occurrences; use a smaller window.") from None
        prepared.append((s, rule, tz, occs))
        for local, _ in occs:
            k = local_key(local)
            lo_key = k if lo_key is None or k < lo_key else lo_key
            hi_key = k if hi_key is None or k > hi_key else hi_key
    if prepared:
        ids = [p[0].pk for p in prepared]
        q = _in("due_at", window_start, window_end) | _in("snoozed_until", window_start, window_end)
        if lo_key is not None and hi_key is not None:
            q |= Q(original_local__gte=lo_key, original_local__lte=hi_key)
        by_series: dict[Any, dict[str, OccurrenceOverride]] = {}
        for ov in OccurrenceOverride.objects.filter(owner=user, series_id__in=ids).filter(q):
            by_series.setdefault(ov.series_id, {})[ov.original_local] = ov
        for s, rule, tz, occs in prepared:
            overrides = by_series.get(s.pk, {})
            seen: set[str] = set()
            for local, resolved in occs:
                key = local_key(local)
                seen.add(key)
                results.append(
                    build_occurrence(
                        s, override=overrides.get(key), original_local=local, resolved=resolved, now=now
                    )
                )
            # Overrides moved/snoozed into the window whose original time lies outside it.
            _, _, start = series_context(s)
            for key, ov in overrides.items():
                if key in seen:
                    continue
                local = datetime.strptime(key, KEY_FORMAT)
                if is_occurrence(rule, start, local) or ov.status == "completed":
                    results.append(
                        build_occurrence(
                            s, override=ov, original_local=local, resolved=resolve_local(local, tz), now=now
                        )
                    )
    if len(results) > MAX_OCCURRENCES:
        raise ApiError("window_too_large", "Too many occurrences; use a smaller window.")
    results.sort(key=lambda o: (o["effective_at"], o["scheduled_at"], o["occurrence_id"]))
    return results


def completed(user: Any, *, category: str | None = None, cap: int = 2000) -> list[dict[str, Any]]:
    """Completed one-time reminders and completed occurrences, newest first (bounded by `cap` each)."""
    now = timezone.now()
    out: list[dict[str, Any]] = []
    rem = Reminder.objects.for_owner(user).alive().filter(is_completed=True)
    if category is not None:
        rem = rem.filter(category__iexact=category)
    for r in rem.order_by("-completed_at")[:cap]:
        out.append(build_occurrence(r, override=None, original_local=None, resolved=None, now=now))
    ovs = (
        OccurrenceOverride.objects.filter(owner=user, status="completed", series__deleted_at__isnull=True)
        .select_related("series")
        .order_by("-completed_at")
    )
    if category is not None:
        ovs = ovs.filter(series__category__iexact=category)
    for ov in ovs[:cap]:
        out.append(snapshot_override(ov, ov.series, now))
    out.sort(key=lambda o: (o["completed_at"], o["occurrence_id"]), reverse=True)
    return out


def local_day_window(day: date, tz: ZoneInfo, days: int = 1) -> tuple[datetime, datetime]:
    lo, _ = day_bounds(day, tz)
    _, hi = day_bounds(day + timedelta(days=days - 1), tz)
    return lo, hi
