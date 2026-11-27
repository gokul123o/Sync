"""Tombstone and idempotency-record retention.

A tombstone (soft-deleted reminder and its change rows) is purged only when ALL hold:
  1. it is older than SYNC_TOMBSTONE_RETENTION_DAYS, and
  2. every *eligible* device has acknowledged a cursor at or past the delete change.
Eligible = not revoked and seen within SYNC_DEVICE_STALE_DAYS. Revoked and stale devices never
block purging; if one returns with a cursor below `compacted_through` it gets 410 cursor_expired
and must do a full resync from cursor 0 (its local outbox is kept and re-pushed).
"""

import logging
from datetime import timedelta
from typing import Any

from django.conf import settings
from django.contrib.auth import get_user_model
from django.db import transaction
from django.utils import timezone

from apps.devices.models import RegisteredDevice
from apps.reminders.models import OccurrenceOverride, Reminder

from .changelog import lock_state
from .models import DeviceCursor, IdempotencyRecord, Operation, SyncChange

logger = logging.getLogger(__name__)


def _min_ack(user: Any, last_seq: int, now: Any) -> int:
    stale_before = now - timedelta(days=settings.SYNC_DEVICE_STALE_DAYS)
    devices = RegisteredDevice.objects.filter(
        owner=user, revoked_at__isnull=True, last_seen_at__gte=stale_before
    )
    if not devices.exists():
        return last_seq  # nobody to wait for
    acked = dict(DeviceCursor.objects.filter(device__in=devices).values_list("device_id", "acked_seq"))
    return min(acked.get(pk, 0) for pk in devices.values_list("pk", flat=True))


def compact_user(user: Any, now: Any = None) -> int:
    now = now or timezone.now()
    cutoff = now - timedelta(days=settings.SYNC_TOMBSTONE_RETENTION_DAYS)
    with transaction.atomic():
        state = lock_state(user)
        min_ack = _min_ack(user, state.last_seq, now)
        old_ids = list(
            Reminder.objects.filter(owner=user, deleted_at__lt=cutoff).values_list("pk", flat=True)
        )
        if not old_ids:
            return 0
        deletes = SyncChange.objects.filter(
            user=user, operation=Operation.DELETE, entity_id__in=old_ids, seq__lte=min_ack
        )
        purge_ids = list(deletes.values_list("entity_id", flat=True))
        if not purge_ids:
            return 0
        max_seq = max(deletes.values_list("seq", flat=True))
        # Occurrence overrides die with their series: drop their change history too (they cascade-delete).
        override_ids = list(
            OccurrenceOverride.objects.filter(owner=user, series_id__in=purge_ids).values_list(
                "pk", flat=True
            )
        )
        SyncChange.objects.filter(user=user, entity_id__in=[*purge_ids, *override_ids]).delete()
        Reminder.objects.filter(owner=user, pk__in=purge_ids).delete()
        if max_seq > state.compacted_through:
            state.compacted_through = max_seq
            state.save(update_fields=["compacted_through"])
    logger.info("tombstones_compacted user=%s count=%s through=%s", user.pk, len(purge_ids), max_seq)
    return len(purge_ids)


def compact_all(now: Any = None) -> dict[str, int]:
    now = now or timezone.now()
    cutoff = now - timedelta(days=settings.SYNC_TOMBSTONE_RETENTION_DAYS)
    User = get_user_model()
    owners = Reminder.objects.filter(deleted_at__lt=cutoff).values_list("owner_id", flat=True).distinct()
    purged = sum(compact_user(u, now) for u in User.objects.filter(pk__in=list(owners)))
    idem_cutoff = now - timedelta(days=settings.IDEMPOTENCY_RETENTION_DAYS)
    idem, _ = IdempotencyRecord.objects.filter(created_at__lt=idem_cutoff).delete()
    return {"tombstones_purged": purged, "idempotency_records_purged": idem}
