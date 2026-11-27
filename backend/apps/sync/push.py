"""Push processing: one DB transaction per operation, an explicit result for every operation."""

import logging
import uuid
from dataclasses import dataclass
from typing import Any

from django.db import IntegrityError, transaction
from rest_framework import serializers

from apps.common.exceptions import ApiError
from apps.reminders import adherence, occurrence_services, occurrences
from apps.reminders import services as reminder_services
from apps.reminders.models import Reminder
from apps.reminders.serializers import ReminderSerializer

from .changelog import lock_state
from .idempotency import IdempotencyKeyReused, complete, fingerprint, reserve
from .models import Operation, SyncChange

logger = logging.getLogger(__name__)
SCOPE = "sync.push"

APPLIED = "applied"
ALREADY_APPLIED = "already_applied"
CONFLICT = "conflict"
REJECTED = "rejected"


class OperationSerializer(serializers.Serializer):
    op_id = serializers.UUIDField()
    idempotency_key = serializers.CharField(min_length=8, max_length=255)
    entity_type = serializers.ChoiceField(
        choices=[reminder_services.ENTITY_TYPE, occurrence_services.ENTITY_TYPE, adherence.ENTITY_TYPE]
    )
    entity_id = serializers.UUIDField()
    type = serializers.ChoiceField(choices=Operation.choices)
    base_revision = serializers.IntegerField(min_value=0, required=False, allow_null=True)
    data = serializers.DictField(required=False)

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        op_type = attrs["type"]
        if attrs["entity_type"] == adherence.ENTITY_TYPE:
            if op_type != Operation.CREATE:
                raise serializers.ValidationError(
                    {"type": ["Adherence history is append-only: only 'create' is allowed."]}
                )
        elif attrs["entity_type"] == occurrence_services.ENTITY_TYPE:
            if op_type != Operation.UPDATE:
                raise serializers.ValidationError(
                    {"type": ["Occurrences only support 'update' (reset = update back to defaults)."]}
                )
        elif attrs.get("base_revision") == 0:
            raise serializers.ValidationError({"base_revision": ["Must be >= 1 for reminders."]})
        if op_type == Operation.CREATE and attrs.get("base_revision") is not None:
            raise serializers.ValidationError({"base_revision": ["Not allowed for create."]})
        if op_type == Operation.UPDATE:
            if attrs.get("base_revision") is None:
                raise serializers.ValidationError({"base_revision": ["Required for update."]})
            if not attrs.get("data"):
                raise serializers.ValidationError({"data": ["Required for update."]})
        if op_type == Operation.CREATE and "data" not in attrs:
            raise serializers.ValidationError({"data": ["Required for create."]})
        return attrs


def _result(index: int, op_id: Any, entity_id: Any, status: str, **extra: Any) -> dict[str, Any]:
    return {
        "index": index,
        "op_id": str(op_id) if op_id else None,
        "entity_id": str(entity_id) if entity_id else None,
        "status": status,
        "revision": None,
        "change_seq": None,
        "entity": None,
        "auto_merged": False,
        "error": None,
        "conflict": None,
        **extra,
    }


def _rejected(
    index: int,
    op_id: Any,
    entity_id: Any,
    code: str,
    message: str,
    fields: Any = None,
    retryable: bool = False,
) -> dict[str, Any]:
    return _result(
        index,
        op_id,
        entity_id,
        REJECTED,
        error={"code": code, "message": message, "fields": fields, "retryable": retryable},
    )


def _conflict(index: int, op: dict[str, Any], exc: Any, reason: str) -> dict[str, Any]:
    if isinstance(exc, reminder_services.RevisionConflict):
        details = exc.details
        conflict = {
            "reason": reason,
            "base_revision": details["base_revision"],
            "server_revision": details["server_revision"],
            "conflicting_fields": details["conflicting_fields"],
            "server_entity": details["server_entity"],
        }
        revision = details["server_revision"]
    else:  # deleted on the server
        conflict = {
            "reason": reason,
            "base_revision": op.get("base_revision"),
            "server_revision": exc.reminder.revision,
            "conflicting_fields": ["deleted_at"],
            "server_entity": reminder_services.snapshot(exc.reminder),
        }
        revision = exc.reminder.revision
    return _result(index, op["op_id"], op["entity_id"], CONFLICT, revision=revision, conflict=conflict)


@dataclass
class Applied:
    revision: int
    change: Any
    entity: dict[str, Any]
    auto_merged: bool


def _apply_occurrence(user: Any, device: Any, op: dict[str, Any]) -> Applied:
    data = dict(op["data"])
    series_id, original = data.pop("series_id", None), data.pop("original_start", None)
    if not isinstance(series_id, str) or not isinstance(original, str):
        raise serializers.ValidationError(
            {"data": ["series_id and original_start are required for occurrence operations."]}
        )
    try:
        series_uuid = uuid.UUID(series_id)
    except ValueError:
        raise serializers.ValidationError({"series_id": ["Invalid UUID."]}) from None
    local = occurrences.parse_key(original)
    if occurrences.occurrence_id(series_uuid, local) != op["entity_id"]:
        raise ApiError(
            "occurrence_id_mismatch", "entity_id does not match series_id + original_start.", status_code=400
        )
    values = occurrence_services.validate_occurrence_data(data)
    res = occurrence_services.update_occurrence(
        user,
        series_uuid,
        local,
        values,
        base_revision=op["base_revision"],
        device=device,
        op_id=op["op_id"],
    )
    snap = res.snapshot()
    return Applied(snap["revision"], res.change, snap, res.auto_merged)


def _apply_adherence(user: Any, device: Any, op: dict[str, Any]) -> Applied:
    ser = adherence.AdherenceSerializer(data=op["data"])
    ser.is_valid(raise_exception=True)
    res = adherence.record_event(
        user, dict(ser.validated_data), entity_id=op["entity_id"], device=device, op_id=op["op_id"]
    )
    return Applied(res.event.revision, res.change, adherence.snapshot(res.event), False)


def _apply(user: Any, device: Any, op: dict[str, Any]) -> Applied:
    if op["entity_type"] == adherence.ENTITY_TYPE:
        return _apply_adherence(user, device, op)
    if op["entity_type"] == occurrence_services.ENTITY_TYPE:
        return _apply_occurrence(user, device, op)
    op_type = op["type"]
    entity_id = op["entity_id"]
    if op_type == Operation.CREATE:
        ser = ReminderSerializer(data=op["data"])
        ser.is_valid(raise_exception=True)
        out = reminder_services.create_reminder(
            user, ser.validated_data, entity_id=entity_id, device=device, op_id=op["op_id"]
        )
    elif op_type == Operation.UPDATE:
        instance = Reminder.objects.for_owner(user).filter(pk=entity_id).first()
        if instance is None:
            raise reminder_services.ReminderNotFound()
        if instance.deleted_at is not None:
            raise reminder_services.ReminderDeleted(instance)
        ser = ReminderSerializer(instance, data=op["data"], partial=True)
        ser.is_valid(raise_exception=True)
        out = reminder_services.update_reminder(
            user,
            entity_id,
            ser.validated_data,
            base_revision=op["base_revision"],
            device=device,
            op_id=op["op_id"],
        )
    else:
        out = reminder_services.delete_reminder(
            user, entity_id, base_revision=op.get("base_revision"), device=device, op_id=op["op_id"]
        )
    return Applied(
        out.reminder.revision, out.change, reminder_services.snapshot(out.reminder), out.auto_merged
    )


def process_operation(user: Any, device: Any, raw: Any, index: int) -> dict[str, Any]:
    raw_op_id = raw.get("op_id") if isinstance(raw, dict) else None
    raw_entity = raw.get("entity_id") if isinstance(raw, dict) else None
    ser = OperationSerializer(data=raw)
    if not ser.is_valid():
        return _rejected(index, raw_op_id, raw_entity, "validation_error", "Malformed operation.", ser.errors)
    op = ser.validated_data
    op_id, entity_id = op["op_id"], op["entity_id"]
    fp = fingerprint(
        {
            "op_id": str(op_id),
            "entity_type": op["entity_type"],
            "entity_id": str(entity_id),
            "type": op["type"],
            "base_revision": op.get("base_revision"),
            "data": op.get("data"),
        }
    )
    try:
        with transaction.atomic():
            lock_state(user)
            replay, reservation = reserve(user, SCOPE, op["idempotency_key"], fp)
            if replay is not None:
                stored = dict(replay.response_body or {})
                stored.update(index=index, status=ALREADY_APPLIED)
                return stored
            if SyncChange.objects.filter(user=user, op_id=op_id).exists():
                transaction.set_rollback(True)
                return _rejected(
                    index,
                    op_id,
                    entity_id,
                    "op_id_reused",
                    "op_id was already used with a different idempotency key.",
                )
            try:
                outcome = _apply(user, device, op)
            except reminder_services.RevisionConflict as exc:
                transaction.set_rollback(True)
                return _conflict(index, op, exc, "stale_revision")
            except reminder_services.ReminderDeleted as exc:
                transaction.set_rollback(True)
                return _conflict(index, op, exc, "deleted_on_server")
            result = _result(
                index,
                op_id,
                entity_id,
                APPLIED,
                revision=outcome.revision,
                change_seq=outcome.change.seq if outcome.change else None,
                entity=outcome.entity,
                auto_merged=outcome.auto_merged,
            )
            assert reservation is not None
            complete(reservation, 200, result)
            return result
    except IdempotencyKeyReused as exc:
        return _rejected(index, op_id, entity_id, exc.error_code, str(exc.detail))
    except serializers.ValidationError as exc:
        return _rejected(index, op_id, entity_id, "validation_error", "Invalid entity data.", exc.detail)
    except IntegrityError:
        logger.warning("push_integrity_error user=%s op=%s", user.pk, op_id, exc_info=True)
        return _rejected(index, op_id, entity_id, "integrity_error", "Operation violated a constraint.")
    except ApiError as exc:
        # Permanent unless the server says otherwise; 5xx-class errors would propagate instead.
        return _rejected(index, op_id, entity_id, exc.error_code, str(exc.detail), exc.details)
