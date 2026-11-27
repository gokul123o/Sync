import re
from datetime import UTC, datetime
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from django.utils import timezone as dj_tz
from rest_framework import serializers

from .kinds import Kind, normalise_details, validate_kind_rules
from .models import Reminder
from .recurrence import RecurrenceError, parse_recurrence, to_local, validate_for_start

WRITABLE_FIELDS = (
    "title",
    "description",
    "category",
    "due_at",
    "timezone",
    "all_day",
    "priority",
    "recurrence",
    "is_completed",
    "snoozed_until",
    "kind",
    "details",
    "enabled",
)
_CONTROL_CHARS = re.compile(r"[\x00-\x1f\x7f]")


class StrictDateTimeField(serializers.DateTimeField):
    """Rejects naive datetimes so the intended instant is never guessed."""

    def enforce_timezone(self, value: datetime) -> datetime:
        if dj_tz.is_naive(value):
            raise serializers.ValidationError(
                "Datetime must include a UTC offset, e.g. 2026-01-31T09:00:00+05:30."
            )
        # Whole seconds only: occurrence identity (original_start) has second precision.
        return value.astimezone(UTC).replace(microsecond=0)


def validate_timezone_name(value: str) -> str:
    try:
        ZoneInfo(value)
    except (ZoneInfoNotFoundError, ValueError, OSError):
        raise serializers.ValidationError("Unknown IANA time-zone identifier.") from None
    return value


class ReminderSerializer(serializers.ModelSerializer):
    due_at = StrictDateTimeField()
    snoozed_until = StrictDateTimeField(required=False, allow_null=True)
    status = serializers.ReadOnlyField()
    series_id = serializers.ReadOnlyField()

    class Meta:
        model = Reminder
        fields = [
            "id",
            "title",
            "description",
            "category",
            "due_at",
            "timezone",
            "all_day",
            "priority",
            "status",
            "is_completed",
            "completed_at",
            "snoozed_until",
            "recurrence",
            "kind",
            "details",
            "enabled",
            "series_id",
            "created_at",
            "updated_at",
            "revision",
            "deleted_at",
        ]
        read_only_fields = [
            "id",
            "status",
            "completed_at",
            "series_id",
            "created_at",
            "updated_at",
            "revision",
            "deleted_at",
        ]

    def to_internal_value(self, data: Any) -> dict[str, Any]:
        if not isinstance(data, dict):
            raise serializers.ValidationError({"non_field_errors": ["Expected an object."]})
        unknown = sorted(set(data) - set(WRITABLE_FIELDS))
        if unknown:
            # owner, revision, status, series_id, timestamps, ids ... are server-managed.
            raise serializers.ValidationError({k: ["This field is not writable."] for k in unknown})
        return super().to_internal_value(data)

    def validate_timezone(self, value: str) -> str:
        return validate_timezone_name(value)

    def validate_category(self, value: str) -> str:
        value = value.strip()
        if _CONTROL_CHARS.search(value):
            raise serializers.ValidationError("Category must not contain control characters.")
        return value

    def validate_recurrence(self, value: Any) -> Any:
        if value is None:
            return None
        try:
            return parse_recurrence(value).to_dict()  # canonical, so equal rules compare equal
        except RecurrenceError as exc:
            raise serializers.ValidationError(exc.message) from None

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        merged = {
            k: attrs[k] if k in attrs else getattr(self.instance, k, None)
            for k in ("all_day", "due_at", "timezone", "recurrence", "is_completed")
        }
        due_at, tz_name = merged["due_at"], merged["timezone"]
        if due_at and tz_name:
            local = to_local(due_at, ZoneInfo(tz_name))
            if merged["all_day"] and (local.hour, local.minute, local.second, local.microsecond) != (
                0,
                0,
                0,
                0,
            ):
                raise serializers.ValidationError(
                    {"due_at": ["All-day reminders must be at local midnight in their time zone."]}
                )
            if merged["recurrence"]:
                try:
                    validate_for_start(parse_recurrence(merged["recurrence"]), local)
                except RecurrenceError as exc:
                    raise serializers.ValidationError({exc.field: [exc.message]}) from None
        if merged["recurrence"] and merged["is_completed"]:
            raise serializers.ValidationError(
                {"is_completed": ["A recurring series cannot be completed; complete its occurrences."]}
            )
        self._validate_kind(attrs, merged)
        return attrs

    def _validate_kind(self, attrs: dict[str, Any], merged: dict[str, Any]) -> None:
        """Phase 5: `kind` is fixed at creation; `details` must match it; schedule rules per kind."""
        kind = attrs.get("kind", getattr(self.instance, "kind", Kind.REMINDER))
        if self.instance is not None and kind != self.instance.kind:
            raise serializers.ValidationError({"kind": ["The kind of a reminder cannot be changed."]})
        raw = attrs["details"] if "details" in attrs else getattr(self.instance, "details", None)
        if "kind" in attrs and self.instance is None and "details" not in attrs and kind != Kind.REMINDER:
            raw = {}  # let the per-kind validator report the missing required fields
        attrs_details = normalise_details(kind, raw)
        if "details" in attrs or kind != Kind.REMINDER or "kind" in attrs:
            attrs["details"] = attrs_details
        local = None
        if merged["due_at"] and merged["timezone"]:
            local = to_local(merged["due_at"], ZoneInfo(merged["timezone"]))
        validate_kind_rules(
            kind,
            attrs_details,
            all_day=bool(merged["all_day"]),
            recurrence=merged["recurrence"],
            start_local=local,
            tz_name=merged["timezone"] or "UTC",
        )
