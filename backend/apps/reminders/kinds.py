"""Specialised reminder kinds (Phase 5): birthday, meeting, daily alert, alarm, medication.

A specialised reminder is an ordinary `Reminder` (same revisions, sync, tombstones, occurrence
overrides, notification planning) whose `kind` selects a strict, validated `details` object.
Nothing here schedules anything: recurrence stays in `recurrence.py`, notifications on the clients.

Policies (documented in docs/phase-5-features.md, all covered by tests):
  * Birthday: date-only `birth_date` ("YYYY-MM-DD" or year-less "--MM-DD"); repeats YEARLY. A Feb 29
    birthday is observed on Feb 28 in common years (the engine's month-end clamp).
  * Meeting: `url` must be an https URL without credentials; anything else is rejected.
  * Daily alert / alarm / medication: wall-clock time in the reminder's explicit IANA time zone.
"""

import re
import uuid
from datetime import date
from typing import Any
from urllib.parse import urlsplit
from zoneinfo import ZoneInfo

from django.db import models
from rest_framework import serializers

from .recurrence import RecurrenceError, parse_recurrence, to_local


class Kind(models.TextChoices):
    REMINDER = "reminder", "Reminder"
    BIRTHDAY = "birthday", "Birthday"
    MEETING = "meeting", "Meeting"
    DAILY_ALERT = "daily_alert", "Daily alert"
    ALARM = "alarm", "Alarm"
    MEDICATION = "medication", "Medication"


DEVICE_PLATFORMS = ("android", "windows")
APPROVED_URL_SCHEMES = ("https",)  # extend only deliberately (docs/phase-5-features.md)
MAX_URL_LENGTH = 2000
MAX_ADVANCE = 5
_BIRTH_RE = re.compile(r"^(?:(\d{4})-|--)(\d{2})-(\d{2})$")
_CONTROL = re.compile(r"[\x00-\x20\x7f]")


def _err(field: str, message: str) -> serializers.ValidationError:
    return serializers.ValidationError({"details": {field: [message]}})


def _only_keys(details: dict[str, Any], allowed: set[str]) -> None:
    unknown = sorted(set(details) - allowed)
    if unknown:
        raise serializers.ValidationError({"details": {k: ["Unknown field."] for k in unknown}})


def _text(details: dict[str, Any], key: str, *, required: bool, max_len: int) -> str | None:
    value = details.get(key)
    if value is None or value == "":
        if required:
            raise _err(key, "This field is required.")
        return None
    if not isinstance(value, str):
        raise _err(key, "Must be a string.")
    value = value.strip()
    if not value:
        if required:
            raise _err(key, "This field may not be blank.")
        return None
    if len(value) > max_len:
        raise _err(key, f"Ensure this field has no more than {max_len} characters.")
    if re.search(r"[\x00-\x08\x0b-\x1f\x7f]", value):
        raise _err(key, "Must not contain control characters.")
    return value


def _int(details: dict[str, Any], key: str, default: int, lo: int, hi: int) -> int:
    value = details.get(key, default)
    if isinstance(value, bool) or not isinstance(value, int) or not lo <= value <= hi:
        raise _err(key, f"Must be an integer between {lo} and {hi}.")
    return value


def _bool(details: dict[str, Any], key: str, default: bool) -> bool:
    value = details.get(key, default)
    if not isinstance(value, bool):
        raise _err(key, "Must be true or false.")
    return value


def _int_list(details: dict[str, Any], key: str, lo: int, hi: int) -> list[int]:
    value = details.get(key, [])
    if not isinstance(value, list) or len(value) > MAX_ADVANCE:
        raise _err(key, f"Must be a list of at most {MAX_ADVANCE} integers.")
    out: list[int] = []
    for item in value:
        if isinstance(item, bool) or not isinstance(item, int) or not lo <= item <= hi:
            raise _err(key, f"Values must be integers between {lo} and {hi}.")
        out.append(item)
    if len(set(out)) != len(out):
        raise _err(key, "Values must be unique.")
    return sorted(out)


# ----------------------------------------------------------------------------- birthdays


def parse_birth_date(value: str) -> tuple[int | None, int, int]:
    """(year or None, month, day). Feb 29 is valid without a year or in a leap year."""
    m = _BIRTH_RE.match(value)
    if not m:
        raise _err("birth_date", "Use YYYY-MM-DD, or --MM-DD when the year is unknown.")
    year = int(m.group(1)) if m.group(1) else None
    month, day = int(m.group(2)), int(m.group(3))
    try:
        date(year if year is not None else 2000, month, day)  # 2000 is a leap year
    except ValueError:
        raise _err("birth_date", "Not a valid calendar date.") from None
    if year is not None and not 1900 <= year <= 2100:
        raise _err("birth_date", "Birth year must be between 1900 and 2100.")
    return year, month, day


def _birthday(details: dict[str, Any]) -> dict[str, Any]:
    _only_keys(details, {"person_name", "birth_date", "advance_days"})
    name = _text(details, "person_name", required=True, max_len=100)
    raw = details.get("birth_date")
    if not isinstance(raw, str):
        raise _err("birth_date", "This field is required.")
    parse_birth_date(raw)
    return {
        "person_name": name,
        "birth_date": raw,
        "advance_days": _int_list(details, "advance_days", 1, 60),
    }


# ----------------------------------------------------------------------------- meetings


def validate_meeting_url(value: str) -> str:
    """Untrusted input: https only, host required, no credentials, no whitespace/control characters."""
    if len(value) > MAX_URL_LENGTH or _CONTROL.search(value):
        raise _err("url", "Not a valid URL.")
    try:
        parts = urlsplit(value)
        _ = parts.port  # raises for an invalid port
    except ValueError:
        raise _err("url", "Not a valid URL.") from None
    if parts.scheme.lower() not in APPROVED_URL_SCHEMES:
        raise _err("url", "Only https:// links are allowed.")
    if not parts.hostname:
        raise _err("url", "The link must include a host name.")
    if parts.username is not None or parts.password is not None:
        raise _err("url", "Links with embedded credentials are not allowed.")
    return value


def _meeting(details: dict[str, Any]) -> dict[str, Any]:
    _only_keys(details, {"location", "url", "duration_minutes", "advance_minutes", "meeting_status"})
    out: dict[str, Any] = {
        "location": _text(details, "location", required=False, max_len=200),
        "url": None,
        "duration_minutes": None,
        "advance_minutes": _int_list(details, "advance_minutes", 1, 10080),
        "meeting_status": details.get("meeting_status", "scheduled"),
    }
    if out["meeting_status"] not in ("scheduled", "cancelled"):
        raise _err("meeting_status", "Must be 'scheduled' or 'cancelled'.")
    url = _text(details, "url", required=False, max_len=MAX_URL_LENGTH)
    if url is not None:
        out["url"] = validate_meeting_url(url)
    if details.get("duration_minutes") is not None:
        out["duration_minutes"] = _int(details, "duration_minutes", 60, 1, 10080)
    return out


# ----------------------------------------------------------------------------- alerts, alarms, medication


def _daily_alert(details: dict[str, Any]) -> dict[str, Any]:
    _only_keys(details, {"devices"})
    devices = details.get("devices", list(DEVICE_PLATFORMS))
    if (
        not isinstance(devices, list)
        or not devices
        or len(set(devices)) != len(devices)
        or any(d not in DEVICE_PLATFORMS for d in devices)
    ):
        raise _err("devices", f"Must be a non-empty list of unique values from {list(DEVICE_PLATFORMS)}.")
    return {"devices": sorted(devices)}


def _alarm(details: dict[str, Any]) -> dict[str, Any]:
    _only_keys(details, {"snooze_minutes", "sound", "vibrate"})
    return {
        "snooze_minutes": _int(details, "snooze_minutes", 10, 1, 120),
        "sound": _bool(details, "sound", True),
        "vibrate": _bool(details, "vibrate", True),
    }


def _medication(details: dict[str, Any]) -> dict[str, Any]:
    _only_keys(details, {"group_id", "hide_on_lock_screen", "missed_after_minutes", "snooze_minutes"})
    group = details.get("group_id")
    if group is not None:
        try:
            group = str(uuid.UUID(str(group)))
        except ValueError:
            raise _err("group_id", "Must be a UUID.") from None
    return {
        "group_id": group,
        "hide_on_lock_screen": _bool(details, "hide_on_lock_screen", False),
        "missed_after_minutes": _int(details, "missed_after_minutes", 120, 5, 1440),
        "snooze_minutes": _int(details, "snooze_minutes", 10, 1, 120),
    }


_NORMALISERS = {
    Kind.BIRTHDAY: _birthday,
    Kind.MEETING: _meeting,
    Kind.DAILY_ALERT: _daily_alert,
    Kind.ALARM: _alarm,
    Kind.MEDICATION: _medication,
}


def normalise_details(kind: str, details: Any) -> dict[str, Any]:
    """Validate `details` for `kind`; return the canonical form stored in the database."""
    if details is None:
        details = {}
    if not isinstance(details, dict):
        raise serializers.ValidationError({"details": ["Must be an object."]})
    if kind == Kind.REMINDER:
        if details:
            raise serializers.ValidationError({"details": ["A plain reminder has no details."]})
        return {}
    return _NORMALISERS[Kind(kind)](details)


def validate_kind_rules(
    kind: str, details: dict[str, Any], *, all_day: bool, recurrence: Any, start_local: Any, tz_name: str
) -> None:
    """Cross-field rules between kind, schedule and details (details already normalised)."""
    if kind == Kind.REMINDER:
        return
    if all_day and kind != Kind.BIRTHDAY:
        raise serializers.ValidationError({"all_day": [f"A {kind.replace('_', ' ')} needs a time of day."]})
    rule = None
    if recurrence:
        try:
            rule = parse_recurrence(recurrence)
        except RecurrenceError as exc:
            raise serializers.ValidationError({"recurrence": [exc.message]}) from None
    if kind == Kind.BIRTHDAY:
        if (
            rule is None
            or rule.freq != "YEARLY"
            or rule.interval != 1
            or rule.byday
            or rule.count is not None
            or rule.until is not None
        ):
            raise serializers.ValidationError(
                {"recurrence": ["A birthday repeats every year (FREQ=YEARLY, no COUNT/UNTIL/BYDAY)."]}
            )
        _, month, day = parse_birth_date(details["birth_date"])
        if start_local is not None and (start_local.month, start_local.day) != (month, day):
            raise serializers.ValidationError(
                {"due_at": ["The first occurrence must fall on the birthday (month and day)."]}
            )
    elif kind in (Kind.DAILY_ALERT,):
        if rule is None or rule.freq not in ("DAILY", "WEEKLY"):
            raise serializers.ValidationError({"recurrence": ["A daily alert repeats DAILY or WEEKLY."]})
    elif kind == Kind.MEDICATION:
        # Always a series (a single dose is DAILY;COUNT=1): every dose then has a stable occurrence id.
        if rule is None or rule.freq not in ("DAILY", "WEEKLY"):
            raise serializers.ValidationError(
                {"recurrence": ["A medication schedule repeats DAILY or WEEKLY."]}
            )
    elif kind == Kind.ALARM and rule is not None and rule.freq not in ("DAILY", "WEEKLY"):
        raise serializers.ValidationError({"recurrence": ["An alarm repeats DAILY or WEEKLY."]})
    ZoneInfo(tz_name)  # already validated by the serializer; keeps the contract explicit


__all__ = [
    "APPROVED_URL_SCHEMES",
    "DEVICE_PLATFORMS",
    "Kind",
    "normalise_details",
    "parse_birth_date",
    "to_local",
    "validate_kind_rules",
    "validate_meeting_url",
]
