"""Snooze/reschedule input validation and target-time calculation."""

from datetime import datetime, timedelta
from typing import Any
from zoneinfo import ZoneInfo

from rest_framework import serializers

from .recurrence import resolve_local
from .serializers import StrictDateTimeField

MAX_SNOOZE_MINUTES = 60 * 24 * 30  # 30 days
MAX_SNOOZE_HORIZON = timedelta(days=366)


class SnoozeSerializer(serializers.Serializer):
    """Exactly one of: duration_minutes | until (aware instant) | until_local (wall clock, reminder zone)."""

    duration_minutes = serializers.IntegerField(min_value=1, max_value=MAX_SNOOZE_MINUTES, required=False)
    until = StrictDateTimeField(required=False)
    until_local = serializers.CharField(required=False)

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        given = [k for k in ("duration_minutes", "until", "until_local") if k in attrs]
        if len(given) != 1:
            raise serializers.ValidationError("Provide exactly one of duration_minutes, until, until_local.")
        if "until_local" in attrs:
            text = attrs["until_local"]
            try:
                parsed = datetime.fromisoformat(text)
            except ValueError:
                raise serializers.ValidationError(
                    {"until_local": ["Use local ISO format YYYY-MM-DDTHH:MM[:SS]."]}
                ) from None
            if parsed.tzinfo is not None:
                raise serializers.ValidationError({"until_local": ["Must not include a UTC offset."]})
            attrs["until_local"] = parsed
        return attrs


def resolve_snooze(attrs: dict[str, Any], tz_name: str, now: datetime) -> datetime:
    """Target instant. Duration is elapsed time from `now`; until_local uses the reminder's IANA zone
    (DST gap/overlap per docs/recurrence-and-timezones.md)."""
    if "duration_minutes" in attrs:
        target = now + timedelta(minutes=attrs["duration_minutes"])
    elif "until" in attrs:
        target = attrs["until"]
    else:
        target = resolve_local(attrs["until_local"], ZoneInfo(tz_name))
    if target <= now:
        raise serializers.ValidationError({"until": ["Snooze target must be in the future."]})
    if target - now > MAX_SNOOZE_HORIZON:
        raise serializers.ValidationError(
            {"until": ["Snooze target is too far in the future (max 366 days)."]}
        )
    return target


class RescheduleSerializer(serializers.Serializer):
    due_at = StrictDateTimeField()
    timezone = serializers.CharField(required=False, max_length=64)
    all_day = serializers.BooleanField(required=False)
