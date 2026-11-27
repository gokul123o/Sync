"""Reminder mutations. Each public function is one transaction: the row change and its
SyncChange commit together or not at all, serialised per user via the SyncState lock."""

import json
import logging
from dataclasses import dataclass, field
from typing import Any

from django.db import transaction
from django.utils import timezone
from rest_framework.renderers import JSONRenderer

from apps.common.exceptions import ApiError
from apps.sync.changelog import lock_state, record_change
from apps.sync.models import Operation, SyncChange

from .conflicts import REMINDER_GROUPS, RevisionConflict, check_base_revision
from .models import Reminder
from .serializers import WRITABLE_FIELDS, ReminderSerializer

logger = logging.getLogger(__name__)
ENTITY_TYPE = "reminder"

__all__ = [
    "ENTITY_TYPE",
    "MutationResult",
    "ReminderDeleted",
    "ReminderNotFound",
    "RevisionConflict",
    "create_reminder",
    "delete_reminder",
    "snapshot",
    "update_reminder",
]


def snapshot(reminder: Reminder) -> dict[str, Any]:
    """JSON-safe authoritative representation."""
    return json.loads(JSONRenderer().render(ReminderSerializer(reminder).data))


class ReminderNotFound(ApiError):
    def __init__(self) -> None:
        super().__init__("not_found", "Reminder not found.", status_code=404)


class ReminderDeleted(ApiError):
    def __init__(self, reminder: Reminder) -> None:
        super().__init__("reminder_deleted", "Reminder was deleted.", status_code=410)
        self.reminder = reminder


class InvalidTransition(ApiError):
    def __init__(self, message: str) -> None:
        super().__init__("invalid_transition", message, status_code=409)


@dataclass
class MutationResult:
    reminder: Reminder
    change: SyncChange | None  # None when the request changed nothing
    auto_merged: bool = False
    merged_fields: list[str] = field(default_factory=list)


def _lock_reminder(user: Any, reminder_id: Any) -> Reminder:
    try:
        return Reminder.objects.for_owner(user).select_for_update().get(pk=reminder_id)
    except Reminder.DoesNotExist:
        raise ReminderNotFound() from None


def _apply(reminder: Reminder, values: dict[str, Any]) -> set[str]:
    """Set values; return the fields that actually changed. Maintains derived state."""
    changed: set[str] = set()
    for key, value in values.items():
        if getattr(reminder, key) != value:
            setattr(reminder, key, value)
            changed.add(key)
    if "is_completed" in changed:
        reminder.completed_at = timezone.now() if reminder.is_completed else None
        changed.add("completed_at")
        if reminder.is_completed and reminder.snoozed_until is not None:
            reminder.snoozed_until = None  # completing ends any snooze
            changed.add("snoozed_until")
    return changed


def _check_state(reminder: Reminder, values: dict[str, Any]) -> None:
    """State-transition rules (docs/reminder-states.md)."""
    if reminder.is_completed and reminder.recurrence:
        raise InvalidTransition("A recurring series cannot be completed; complete its occurrences instead.")
    if reminder.is_completed and values.get("snoozed_until") is not None:
        raise InvalidTransition("A completed reminder cannot be snoozed. Reopen it first.")
    if (
        reminder.is_completed
        and ("due_at" in values or "recurrence" in values)
        and "is_completed" not in values
    ):
        raise InvalidTransition("A completed reminder cannot be rescheduled. Reopen it first.")


def create_reminder(
    user: Any, values: dict[str, Any], *, entity_id: Any = None, device: Any = None, op_id: Any = None
) -> MutationResult:
    with transaction.atomic():
        state = lock_state(user)
        if entity_id is not None and Reminder.objects.filter(pk=entity_id).exists():
            raise ApiError("entity_exists", "An entity with this id already exists.", status_code=409)
        reminder = Reminder(owner=user, **({"id": entity_id} if entity_id else {}))
        for key, value in values.items():
            if key in WRITABLE_FIELDS:
                setattr(reminder, key, value)
        if reminder.is_completed:
            reminder.completed_at = timezone.now()
            reminder.snoozed_until = None
        _check_state(reminder, {})
        reminder.save()
        change = record_change(
            state,
            entity_type=ENTITY_TYPE,
            entity_id=reminder.pk,
            operation=Operation.CREATE,
            revision=reminder.revision,
            changed_fields=list(WRITABLE_FIELDS) + ["completed_at"],
            device=device,
            op_id=op_id,
        )
    logger.info("reminder_created user=%s reminder=%s", user.pk, reminder.pk)
    return MutationResult(reminder, change)


def update_reminder(
    user: Any,
    reminder_id: Any,
    values: dict[str, Any],
    *,
    base_revision: int | None,
    device: Any = None,
    op_id: Any = None,
) -> MutationResult:
    """Apply a patch.

    Stale base_revision: auto-merge only if the fields the server changed since then are
    disjoint from the fields being written; otherwise raise RevisionConflict.
    """
    with transaction.atomic():
        state = lock_state(user)
        reminder = _lock_reminder(user, reminder_id)
        if reminder.deleted_at is not None:
            raise ReminderDeleted(reminder)

        auto_merged = check_base_revision(
            user,
            ENTITY_TYPE,
            reminder.pk,
            reminder.revision,
            base_revision,
            set(values),
            REMINDER_GROUPS,
            lambda: snapshot(reminder),
        )
        changed = _apply(reminder, values)
        if not changed:
            return MutationResult(reminder, None)
        _check_state(reminder, values)
        reminder.revision += 1
        reminder.save()
        change = record_change(
            state,
            entity_type=ENTITY_TYPE,
            entity_id=reminder.pk,
            operation=Operation.UPDATE,
            revision=reminder.revision,
            changed_fields=list(changed),
            device=device,
            op_id=op_id,
        )
    logger.info(
        "reminder_updated user=%s reminder=%s rev=%s merged=%s",
        user.pk,
        reminder.pk,
        reminder.revision,
        auto_merged,
    )
    return MutationResult(reminder, change, auto_merged, sorted(changed) if auto_merged else [])


def delete_reminder(
    user: Any,
    reminder_id: Any,
    *,
    base_revision: int | None = None,
    device: Any = None,
    op_id: Any = None,
) -> MutationResult:
    """Soft delete into a tombstone. Deleting twice is a no-op. A stale base_revision conflicts:
    deleting data another device just edited is never auto-merged."""
    with transaction.atomic():
        state = lock_state(user)
        reminder = _lock_reminder(user, reminder_id)
        if reminder.deleted_at is not None:
            return MutationResult(reminder, None)
        if base_revision is not None and base_revision != reminder.revision:
            raise RevisionConflict(snapshot(reminder), reminder.revision, ["deleted_at"], base_revision)
        reminder.deleted_at = timezone.now()
        # Tombstones keep only what clients need to reconcile: scrub free-text content.
        reminder.description = ""
        reminder.details = {}  # names, notes and links of specialised kinds are content too
        reminder.recurrence = None
        reminder.snoozed_until = None
        reminder.revision += 1
        reminder.save()
        change = record_change(
            state,
            entity_type=ENTITY_TYPE,
            entity_id=reminder.pk,
            operation=Operation.DELETE,
            revision=reminder.revision,
            changed_fields=["deleted_at"],
            device=device,
            op_id=op_id,
        )
    logger.info("reminder_deleted user=%s reminder=%s", user.pk, reminder.pk)
    return MutationResult(reminder, change)
