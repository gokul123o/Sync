import uuid

from django.conf import settings
from django.db import models
from django.db.models import Q


class SyncState(models.Model):
    """Per-user sync bookkeeping, and the serialisation point for writers.

    Every mutation locks this row (`SELECT ... FOR UPDATE`) and takes `last_seq + 1`. Because
    the lock is held until commit, sequence numbers become visible in commit order with no gaps,
    so a pull cursor can never skip a change that commits late. (Plain autoincrement IDs
    cannot give that guarantee.)

    `compacted_through`: highest seq whose rows were purged by tombstone compaction. A client
    cursor in (0, compacted_through) may have missed tombstones and must resync from 0.
    """

    user = models.OneToOneField(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="sync_state")
    last_seq = models.PositiveBigIntegerField(default=0)
    compacted_through = models.PositiveBigIntegerField(default=0)


class Operation(models.TextChoices):
    CREATE = "create", "Create"
    UPDATE = "update", "Update"
    DELETE = "delete", "Delete"


class SyncChange(models.Model):
    """Durable, user-scoped change log entry. Carries no reminder content."""

    id = models.BigAutoField(primary_key=True)
    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="sync_changes")
    seq = models.PositiveBigIntegerField(help_text="Per-user monotonic cursor value.")
    entity_type = models.CharField(max_length=32)
    entity_id = models.UUIDField()
    operation = models.CharField(max_length=8, choices=Operation.choices)
    revision = models.PositiveBigIntegerField()
    changed_fields = models.JSONField(
        default=list, help_text="Field names touched; used for safe auto-merge."
    )
    origin_device = models.ForeignKey(
        "devices.RegisteredDevice", null=True, blank=True, on_delete=models.SET_NULL, related_name="+"
    )
    op_id = models.UUIDField(null=True, blank=True, help_text="Client operation id, if pushed via sync.")
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["user", "seq"], name="syncchange_user_seq_unique"),
            models.UniqueConstraint(
                fields=["user", "op_id"], condition=Q(op_id__isnull=False), name="syncchange_user_op_unique"
            ),
        ]
        indexes = [
            models.Index(
                fields=["user", "entity_type", "entity_id", "revision"], name="syncchange_entity_idx"
            )
        ]


class DeviceCursor(models.Model):
    """Highest cursor a device acknowledged. Tombstones are only purged below the minimum of these."""

    device = models.OneToOneField("devices.RegisteredDevice", on_delete=models.CASCADE, related_name="cursor")
    acked_seq = models.PositiveBigIntegerField(default=0)
    updated_at = models.DateTimeField(auto_now=True)


class IdempotencyRecord(models.Model):
    """Result of a successfully applied request, replayed on retry.

    Unique on (user, scope, key). A retry with the same key but a different fingerprint is
    rejected. The row is written in the same transaction as the mutation, so it exists
    iff the mutation committed.
    """

    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    user = models.ForeignKey(settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="+")
    key = models.CharField(max_length=255)
    scope = models.CharField(max_length=64)
    request_fingerprint = models.CharField(max_length=64)
    response_status = models.PositiveSmallIntegerField(default=200)
    response_body = models.JSONField(null=True, blank=True)
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        constraints = [
            models.UniqueConstraint(fields=["user", "scope", "key"], name="idempotency_user_scope_key_unique")
        ]
        indexes = [models.Index(fields=["created_at"], name="idempotency_created_idx")]
