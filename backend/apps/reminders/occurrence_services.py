"""Mutations of single occurrences (overrides). Same transaction/sync/idempotency rules as reminders."""

import logging
from dataclasses import dataclass, field
from datetime import datetime
from typing import Any

from django.db import transaction
from django.utils import timezone
from rest_framework import serializers

from apps.common.exceptions import ApiError
from apps.sync.changelog import lock_state, record_change
from apps.sync.models import Operation, SyncChange

from .conflicts import OCCURRENCE_GROUPS, check_base_revision
from .models import OccurrenceOverride, OccurrenceStatus, Reminder
from .occurrences import (
    assert_is_occurrence,
    local_key,
    occurrence_id,
    snapshot_override,
    virtual_snapshot,
)
from .serializers import StrictDateTimeField
from .services import InvalidTransition, ReminderDeleted, ReminderNotFound

logger = logging.getLogger(__name__)
ENTITY_TYPE = "occurrence"
OCCURRENCE_FIELDS = ("status", "snoozed_until", "title", "description", "priority", "due_at")
DEFAULTS: dict[str, Any] = {
    "status": OccurrenceStatus.ACTIVE,
    "snoozed_until": None,
    "title": None,
    "description": None,
    "priority": None,
    "due_at": None,
}
ALLOWED_TRANSITIONS = {
    ("active", "completed"),
    ("active", "skipped"),
    ("completed", "active"),
    ("skipped", "active"),
}


class OccurrenceDataSerializer(serializers.Serializer):
    """Writable fields of an occurrence. Explicit null clears an override (back to the series value)."""

    status = serializers.ChoiceField(choices=OccurrenceStatus.choices, required=False)
    snoozed_until = StrictDateTimeField(required=False, allow_null=True)
    title = serializers.CharField(max_length=200, required=False, allow_null=True)
    description = serializers.CharField(required=False, allow_null=True, allow_blank=True)
    priority = serializers.IntegerField(min_value=0, max_value=3, required=False, allow_null=True)
    due_at = StrictDateTimeField(required=False, allow_null=True)

    def to_internal_value(self, data: Any) -> dict[str, Any]:
        if not isinstance(data, dict):
            raise serializers.ValidationError({"non_field_errors": ["Expected an object."]})
        unknown = sorted(set(data) - set(OCCURRENCE_FIELDS))
        if unknown:
            raise serializers.ValidationError({k: ["This field is not writable."] for k in unknown})
        return super().to_internal_value(data)


@dataclass
class OccurrenceResult:
    series: Reminder
    original_local: datetime
    override: OccurrenceOverride | None
    change: SyncChange | None
    auto_merged: bool = False
    merged_fields: list[str] = field(default_factory=list)

    def snapshot(self) -> dict[str, Any]:
        if self.override is not None:
            return snapshot_override(self.override, self.series)
        return virtual_snapshot(self.series, self.original_local)


def update_occurrence(
    user: Any,
    series_id: Any,
    original_local: datetime,
    values: dict[str, Any],
    *,
    base_revision: int | None,
    device: Any = None,
    op_id: Any = None,
) -> OccurrenceResult:
    """Create/update the override of one occurrence. `base_revision` 0 = "no override known"."""
    with transaction.atomic():
        state = lock_state(user)
        try:
            series = Reminder.objects.for_owner(user).select_for_update().get(pk=series_id)
        except Reminder.DoesNotExist:
            raise ReminderNotFound() from None
        if series.deleted_at is not None:
            raise ReminderDeleted(series)
        assert_is_occurrence(series, original_local)

        oid = occurrence_id(series.pk, original_local)
        override = OccurrenceOverride.objects.select_for_update().filter(pk=oid).first()
        current_rev = override.revision if override else 0

        def current_snapshot() -> dict[str, Any]:
            return (
                snapshot_override(override, series) if override else virtual_snapshot(series, original_local)
            )

        auto_merged = check_base_revision(
            user,
            ENTITY_TYPE,
            oid,
            current_rev,
            base_revision,
            set(values),
            OCCURRENCE_GROUPS,
            current_snapshot,
        )

        creating = override is None
        if override is None:
            override = OccurrenceOverride(
                id=oid, owner=user, series=series, original_local=local_key(original_local), revision=0
            )
        old_status = str(override.status)
        changed: set[str] = set()
        for key, value in values.items():
            if getattr(override, key) != value:
                setattr(override, key, value)
                changed.add(key)
        if "status" in changed:
            old = old_status
            if (old, str(override.status)) not in ALLOWED_TRANSITIONS:
                raise InvalidTransition(
                    f"Cannot change an occurrence from {old} to {override.status}; reopen it first."
                )
            override.completed_at = timezone.now() if override.status == OccurrenceStatus.COMPLETED else None
            changed.add("completed_at")
            if override.status != OccurrenceStatus.ACTIVE and override.snoozed_until is not None:
                override.snoozed_until = None  # completing/skipping ends a snooze
                changed.add("snoozed_until")
        if override.snoozed_until is not None and override.status != OccurrenceStatus.ACTIVE:
            raise InvalidTransition("Only an active occurrence can be snoozed.")
        if not changed:
            return OccurrenceResult(series, original_local, None if creating else override, None)

        override.revision += 1
        override.save()
        change = record_change(
            state,
            entity_type=ENTITY_TYPE,
            entity_id=oid,
            operation=Operation.CREATE if creating else Operation.UPDATE,
            revision=override.revision,
            changed_fields=list(changed),
            device=device,
            op_id=op_id,
        )
    logger.info(
        "occurrence_updated user=%s series=%s occ=%s rev=%s", user.pk, series.pk, oid, override.revision
    )
    return OccurrenceResult(
        series, original_local, override, change, auto_merged, sorted(changed) if auto_merged else []
    )


def reset_occurrence(
    user: Any, series_id: Any, original_local: datetime, *, base_revision: int | None, device: Any = None
) -> OccurrenceResult:
    """Back to the series defaults. The override row stays (never deleted) so devices converge."""
    return update_occurrence(
        user, series_id, original_local, dict(DEFAULTS), base_revision=base_revision, device=device
    )


def validate_occurrence_data(data: Any, *, partial: bool = True) -> dict[str, Any]:
    ser = OccurrenceDataSerializer(data=data, partial=partial)
    ser.is_valid(raise_exception=True)
    values = dict(ser.validated_data)
    if "title" in values and values["title"] is not None and not values["title"].strip():
        raise serializers.ValidationError({"title": ["This field may not be blank."]})
    if not values:
        raise ApiError(
            "validation_error", "No occurrence fields supplied.", details={"non_field_errors": ["Empty."]}
        )
    return values
