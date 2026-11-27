"""Append-only change log. Call only inside transaction.atomic()."""

from typing import Any

from django.db import transaction

from .models import Operation, SyncChange, SyncState
from .notify import notify_changes_available


def lock_state(user: Any) -> SyncState:
    """Serialise this user's writers. Hold until commit (see SyncState docstring)."""
    SyncState.objects.get_or_create(user=user)
    return SyncState.objects.select_for_update().get(user=user)


def record_change(
    state: SyncState,
    *,
    entity_type: str,
    entity_id: Any,
    operation: str,
    revision: int,
    changed_fields: list[str],
    device: Any = None,
    op_id: Any = None,
) -> SyncChange:
    assert operation in Operation.values
    state.last_seq += 1
    state.save(update_fields=["last_seq"])
    change = SyncChange.objects.create(
        user_id=state.user_id,
        seq=state.last_seq,
        entity_type=entity_type,
        entity_id=entity_id,
        operation=operation,
        revision=revision,
        changed_fields=sorted(changed_fields),
        origin_device=device,
        op_id=op_id,
    )
    user_id, seq = state.user_id, state.last_seq
    transaction.on_commit(lambda: notify_changes_available(user_id, seq))
    return change
