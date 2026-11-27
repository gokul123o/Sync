"""Cursor-based incremental pull.

The cursor is the per-user `seq` of the last change the client processed. Because writers are
serialised per user (see SyncState), committed seqs form a gap-free prefix: a page ending at
seq N can never be followed by a late-committing change with seq <= N.
"""

from typing import Any

from django.utils import timezone

from apps.common.exceptions import ApiError
from apps.reminders import adherence
from apps.reminders import occurrences as occurrence_lib
from apps.reminders import services as reminder_services
from apps.reminders.models import AdherenceEvent, OccurrenceOverride, Reminder

from .models import SyncChange, SyncState


def get_state(user: Any) -> SyncState:
    state, _ = SyncState.objects.get_or_create(user=user)
    return state


def pull_changes(user: Any, cursor: int, limit: int) -> dict[str, Any]:
    state = get_state(user)
    if cursor > state.last_seq:
        raise ApiError(
            "invalid_cursor",
            "Cursor is ahead of the server. Reset to 0 and resync.",
            details={"server_cursor": state.last_seq},
        )
    if 0 < cursor < state.compacted_through:
        raise ApiError(
            "cursor_expired",
            "Cursor is older than retained history. Reset to 0 and resync.",
            status_code=410,
            details={"compacted_through": state.compacted_through},
        )

    rows = list(SyncChange.objects.filter(user=user, seq__gt=cursor).order_by("seq")[: limit + 1])
    has_more = len(rows) > limit
    rows = rows[:limit]

    reminder_ids = {r.entity_id for r in rows if r.entity_type == "reminder"}
    occurrence_ids = {r.entity_id for r in rows if r.entity_type == "occurrence"}
    adherence_ids = {r.entity_id for r in rows if r.entity_type == adherence.ENTITY_TYPE}
    adherence_events = {e.pk: e for e in AdherenceEvent.objects.filter(owner=user, pk__in=adherence_ids)}
    entities = {r.pk: r for r in Reminder.objects.filter(owner=user, pk__in=reminder_ids)}
    overrides = {
        o.pk: o
        for o in OccurrenceOverride.objects.filter(owner=user, pk__in=occurrence_ids).select_related("series")
    }
    now = timezone.now()
    changes = []
    for row in rows:
        if row.entity_type == adherence.ENTITY_TYPE:
            ev = adherence_events.get(row.entity_id)
            snap = adherence.snapshot(ev) if ev else None
        elif row.entity_type == "occurrence":
            ov = overrides.get(row.entity_id)
            snap = occurrence_lib.snapshot_override(ov, ov.series, now) if ov else None
        else:
            entity = entities.get(row.entity_id)
            snap = reminder_services.snapshot(entity) if entity else None
        changes.append(
            {
                "seq": row.seq,
                "entity_type": row.entity_type,
                "entity_id": str(row.entity_id),
                "operation": row.operation,
                "revision": row.revision,
                "changed_at": row.created_at.isoformat().replace("+00:00", "Z"),
                "origin_device_id": str(row.origin_device_id) if row.origin_device_id else None,
                # Authoritative CURRENT state (may be newer than `revision`); tombstone has deleted_at set.
                "entity": snap,
            }
        )
    next_cursor = rows[-1].seq if rows else cursor
    return {
        "changes": changes,
        "next_cursor": next_cursor,
        "has_more": has_more,
        "server_cursor": state.last_seq,
    }
