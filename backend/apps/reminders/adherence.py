"""Medication adherence history: append-only events that travel through the normal sync protocol.

Entity type `adherence`, operation `create` only. There is deliberately no update or delete:
history is never rewritten. What "status" of a dose means (docs/phase-5-features.md):

    Pending  no event yet.
    Taken / Skipped   the user's explicit action (never inferred from a dismissed notification).
    Snoozed  the user postponed the dose; not final.
    Missed   recorded by a client once the dose is `missed_after_minutes` overdue with no Taken/Skipped.
    Effective status of a dose = the latest (by occurred_at) of Taken/Skipped, else Missed, else the
    latest Snoozed, else Pending. A late Taken after Missed is therefore possible and keeps both facts.
"""

import json
import logging
from dataclasses import dataclass
from datetime import datetime
from typing import Any

from django.db import IntegrityError, transaction
from django.utils import timezone
from rest_framework import serializers
from rest_framework.renderers import JSONRenderer

from apps.common.exceptions import ApiError
from apps.sync.changelog import lock_state, record_change
from apps.sync.models import Operation, SyncChange

from .kinds import Kind
from .models import AdherenceEvent, AdherenceStatus, Reminder
from .occurrences import KEY_FORMAT, occurrence_id, parse_key
from .serializers import StrictDateTimeField

logger = logging.getLogger(__name__)
ENTITY_TYPE = "adherence"
MAX_FUTURE_SKEW_SECONDS = 24 * 3600  # a client clock may run ahead, but not by days
FINAL_STATUSES = ("taken", "skipped")


class AdherenceSerializer(serializers.ModelSerializer):
    scheduled_at = StrictDateTimeField()
    occurred_at = StrictDateTimeField()
    snoozed_until = StrictDateTimeField(required=False, allow_null=True)
    medication_name = serializers.CharField(max_length=200)

    class Meta:
        model = AdherenceEvent
        fields = [
            "id",
            "medication_id",
            "medication_name",
            "occurrence_id",
            "original_start",
            "scheduled_at",
            "status",
            "occurred_at",
            "snoozed_until",
            "origin_device_id",
            "created_at",
            "revision",
        ]
        read_only_fields = ["id", "origin_device_id", "created_at", "revision"]
        extra_kwargs = {"occurrence_id": {"required": False}}

    WRITABLE = (
        "medication_id",
        "occurrence_id",
        "medication_name",
        "original_start",
        "scheduled_at",
        "status",
        "occurred_at",
        "snoozed_until",
    )

    def to_internal_value(self, data: Any) -> dict[str, Any]:
        if not isinstance(data, dict):
            raise serializers.ValidationError({"non_field_errors": ["Expected an object."]})
        unknown = sorted(set(data) - set(self.WRITABLE))
        if unknown:
            raise serializers.ValidationError({k: ["This field is not writable."] for k in unknown})
        return super().to_internal_value(data)

    def validate_medication_name(self, value: str) -> str:
        value = value.strip()
        if not value:
            raise serializers.ValidationError("This field may not be blank.")
        return value

    def validate_original_start(self, value: str) -> str:
        try:
            datetime.strptime(value, KEY_FORMAT)
        except ValueError:
            raise serializers.ValidationError("Use YYYY-MM-DDTHH:MM:SS (series local time).") from None
        return value

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        status = attrs["status"]
        snoozed = attrs.get("snoozed_until")
        if status == AdherenceStatus.SNOOZED and snoozed is None:
            raise serializers.ValidationError({"snoozed_until": ["Required for a snoozed event."]})
        if status != AdherenceStatus.SNOOZED and snoozed is not None:
            raise serializers.ValidationError({"snoozed_until": ["Only a snoozed event has snoozed_until."]})
        if (attrs["occurred_at"] - timezone.now()).total_seconds() > MAX_FUTURE_SKEW_SECONDS:
            raise serializers.ValidationError({"occurred_at": ["Cannot be in the future."]})
        return attrs


def snapshot(event: AdherenceEvent) -> dict[str, Any]:
    return json.loads(JSONRenderer().render(AdherenceSerializer(event).data))


@dataclass
class AdherenceResult:
    event: AdherenceEvent
    change: SyncChange | None  # None: an equivalent event already existed (duplicate request)
    duplicate: bool = False


def record_event(
    user: Any, values: dict[str, Any], *, entity_id: Any, device: Any = None, op_id: Any = None
) -> AdherenceResult:
    """Append one event. Idempotent: the same id, or the same Taken/Skipped/Missed for the same
    dose, returns the stored event instead of creating a second one."""
    with transaction.atomic():
        state = lock_state(user)
        existing = AdherenceEvent.objects.filter(pk=entity_id).first()
        if existing is not None:
            if existing.owner_id != user.pk:
                raise ApiError("entity_exists", "An entity with this id already exists.", status_code=409)
            same = (
                existing.medication_id == values["medication_id"]
                and existing.status == values["status"]
                and existing.original_start == values["original_start"]
            )
            if not same:
                raise ApiError("entity_exists", "An entity with this id already exists.", status_code=409)
            return AdherenceResult(existing, None, True)

        med = Reminder.objects.for_owner(user).filter(pk=values["medication_id"]).first()
        if med is None or med.kind != Kind.MEDICATION:
            raise ApiError(
                "medication_not_found", "No such medication schedule.", status_code=404
            )  # deleted schedules still resolve: their tombstone row exists, so history can be completed
        local = parse_key(values["original_start"])
        occ_id = occurrence_id(med.pk, local)
        claimed = values.pop("occurrence_id", None)
        if claimed is not None and claimed != occ_id:
            raise ApiError(
                "occurrence_id_mismatch",
                "occurrence_id does not match medication_id + original_start.",
                status_code=400,
            )

        if values["status"] in ("taken", "skipped", "missed"):
            dup = AdherenceEvent.objects.filter(
                owner=user, occurrence_id=occ_id, status=values["status"]
            ).first()
            if dup is not None:
                return AdherenceResult(dup, None, True)

        event = AdherenceEvent(id=entity_id, owner=user, occurrence_id=occ_id, origin_device=device, **values)
        try:
            with transaction.atomic():
                event.save(force_insert=True)
        except IntegrityError:
            raise ApiError("integrity_error", "Operation violated a constraint.", status_code=409) from None
        change = record_change(
            state,
            entity_type=ENTITY_TYPE,
            entity_id=event.pk,
            operation=Operation.CREATE,
            revision=1,
            changed_fields=list(AdherenceSerializer.WRITABLE),
            device=device,
            op_id=op_id,
        )
    logger.info("adherence_recorded user=%s status=%s", user.pk, event.status)  # no names, no notes
    return AdherenceResult(event, change)


def effective_status(events: list[AdherenceEvent]) -> str:
    """Effective dose status from the events of ONE dose (see module docstring)."""
    final = [e for e in events if e.status in FINAL_STATUSES]
    if final:
        return max(final, key=lambda e: (e.occurred_at, e.created_at)).status
    if any(e.status == "missed" for e in events):
        return "missed"
    if any(e.status == "snoozed" for e in events):
        return "snoozed"
    return "pending"
