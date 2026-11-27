import uuid

from django.conf import settings
from django.db import models
from django.utils import timezone


class TransferStatus(models.TextChoices):
    PENDING = "pending", "Pending"
    AWAITING_ACCEPTANCE = "awaiting_acceptance", "Awaiting Acceptance"
    ACCEPTED = "accepted", "Accepted"
    CONNECTING = "connecting", "Connecting"
    TRANSFERRING = "transferring", "Transferring"
    PAUSED = "paused", "Paused"
    VERIFYING = "verifying", "Verifying"
    COMPLETED = "completed", "Completed"
    VERIFICATION_FAILED = "verification_failed", "Verification Failed"
    REJECTED = "rejected", "Rejected"
    CANCELLED = "cancelled", "Cancelled"
    FAILED = "failed", "Failed"
    EXPIRED = "expired", "Expired"


class FileTransfer(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    owner = models.ForeignKey(
        settings.AUTH_USER_MODEL, on_delete=models.CASCADE, related_name="file_transfers"
    )
    sender_device = models.ForeignKey(
        "devices.RegisteredDevice", on_delete=models.CASCADE, related_name="sent_transfers"
    )
    receiver_device = models.ForeignKey(
        "devices.RegisteredDevice", on_delete=models.CASCADE, related_name="received_transfers"
    )

    status = models.CharField(
        max_length=24, choices=TransferStatus.choices, default=TransferStatus.AWAITING_ACCEPTANCE
    )
    total_bytes = models.BigIntegerField(default=0)
    file_count = models.PositiveIntegerField(default=1)

    # Cryptographic one-time token for authenticating peer-to-peer TCP connection
    session_token = models.CharField(max_length=64, unique=True)

    # Candidate endpoints format:
    # {"sender": ["192.168.1.25"], "receiver": ["192.168.1.40"], "port": 52431}
    candidate_endpoints = models.JSONField(default=dict, blank=True)

    idempotency_key = models.CharField(max_length=128, blank=True)
    failure_reason = models.TextField(blank=True)
    expires_at = models.DateTimeField()
    created_at = models.DateTimeField(auto_now_add=True)
    updated_at = models.DateTimeField(auto_now=True)
    completed_at = models.DateTimeField(null=True, blank=True)

    class Meta:
        ordering = ["-created_at"]
        indexes = [
            models.Index(fields=["owner", "-created_at"], name="transfer_owner_created_idx"),
            models.Index(fields=["receiver_device", "status"], name="transfer_recv_status_idx"),
            models.Index(fields=["sender_device", "status"], name="transfer_send_status_idx"),
        ]

    @property
    def is_expired(self) -> bool:
        return timezone.now() >= self.expires_at

    def __str__(self) -> str:
        return f"FileTransfer {self.id} ({self.status}) - {self.file_count} file(s)"


class SharedFile(models.Model):
    id = models.UUIDField(primary_key=True, default=uuid.uuid4, editable=False)
    transfer = models.ForeignKey(FileTransfer, on_delete=models.CASCADE, related_name="files")
    original_filename = models.CharField(max_length=255)
    sanitized_filename = models.CharField(max_length=255)
    mime_type = models.CharField(max_length=128, default="application/octet-stream")
    file_size = models.BigIntegerField()
    expected_sha256 = models.CharField(max_length=64)
    actual_sha256 = models.CharField(max_length=64, blank=True)
    status = models.CharField(max_length=24, default="pending")
    created_at = models.DateTimeField(auto_now_add=True)

    class Meta:
        ordering = ["created_at"]
        indexes = [
            models.Index(fields=["transfer", "created_at"], name="sharedfile_transfer_idx"),
        ]

    def __str__(self) -> str:
        return f"{self.sanitized_filename} ({self.file_size} bytes)"
