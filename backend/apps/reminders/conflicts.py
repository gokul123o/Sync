"""Optimistic-concurrency helpers shared by reminder and occurrence mutations."""

from collections.abc import Callable
from typing import Any

from apps.common.exceptions import ApiError
from apps.sync.models import SyncChange

# Fields that only make sense together; a change to one counts as a change to all.
REMINDER_GROUPS = (
    frozenset({"due_at", "timezone", "all_day", "recurrence"}),
    frozenset({"is_completed", "completed_at", "snoozed_until"}),
)
OCCURRENCE_GROUPS = (
    frozenset({"status", "completed_at", "snoozed_until"}),
    frozenset({"due_at"}),
)


class RevisionConflict(ApiError):
    def __init__(
        self,
        server_entity: dict[str, Any],
        server_revision: int,
        conflicting_fields: list[str],
        base_revision: int,
    ) -> None:
        self.server_entity = server_entity
        super().__init__(
            "revision_conflict",
            "Entity was changed on the server since base_revision.",
            status_code=409,
            details={
                "base_revision": base_revision,
                "server_revision": server_revision,
                "conflicting_fields": conflicting_fields,
                "server_entity": server_entity,
            },
        )
        self.conflicting_fields = conflicting_fields


def expand_fields(fields: set[str], groups: tuple[frozenset[str], ...]) -> set[str]:
    out = set(fields)
    for group in groups:
        if out & group:
            out |= group
    return out


def server_changed_fields(
    user: Any,
    entity_type: str,
    entity_id: Any,
    current_revision: int,
    base_revision: int,
    groups: tuple[frozenset[str], ...],
) -> set[str] | None:
    """Union of fields changed after base_revision, or None if the history is incomplete."""
    rows = list(
        SyncChange.objects.filter(
            user=user, entity_type=entity_type, entity_id=entity_id, revision__gt=base_revision
        ).values_list("changed_fields", flat=True)
    )
    if len(rows) != current_revision - base_revision:
        return None
    return expand_fields({f for fields in rows for f in fields}, groups)


def check_base_revision(
    user: Any,
    entity_type: str,
    entity_id: Any,
    current_revision: int,
    base_revision: int | None,
    written_fields: set[str],
    groups: tuple[frozenset[str], ...],
    snapshot: Callable[[], dict[str, Any]],
) -> bool:
    """Return True if the write is a safe auto-merge of a stale base, False if base is current/absent.

    Raises RevisionConflict when the fields written overlap fields the server changed since
    base_revision (or when that cannot be proven disjoint).
    """
    if base_revision is None or base_revision == current_revision:
        return False
    if base_revision > current_revision:
        raise ApiError("invalid_base_revision", "base_revision is ahead of the server.", status_code=400)
    server_changed = server_changed_fields(
        user, entity_type, entity_id, current_revision, base_revision, groups
    )
    mine = expand_fields(written_fields, groups)
    overlap = sorted(mine) if server_changed is None else sorted(mine & server_changed)
    if overlap:
        raise RevisionConflict(snapshot(), current_revision, overlap, base_revision)
    return True
