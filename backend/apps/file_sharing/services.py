"""Core domain services and state transitions for file transfers.

Guarantees:
- Validates device ownership, active status, and non-revocation.
- Manages single-use 256-bit cryptographic tokens.
- Enforces strict state machine transitions.
- Evaluates SHA-256 verification evidence before marking completed.
- Transmits WebSocket notifications via Channels on commit.
"""

import logging
import os
import re
import secrets
from datetime import timedelta
from typing import Any

from django.db import transaction
from django.utils import timezone

from apps.accounts.authentication import device_is_active
from apps.common.exceptions import ApiError
from apps.devices.models import RegisteredDevice

from . import notify
from .models import FileTransfer, SharedFile, TransferStatus

logger = logging.getLogger(__name__)

TRANSFER_EXPIRY_MINUTES = 10


def sanitize_filename(name: str) -> str:
    """Strips directory traversal, illegal chars, and limits length to 255."""
    clean = os.path.basename(name.replace("\\", "/"))
    clean = re.sub(r"[^a-zA-Z0-9._\- ]", "_", clean).strip()
    if not clean or clean.startswith("."):
        clean = f"file_{clean}".lstrip(".")
    return clean[:255]


def get_active_device_for_user(user: Any, device_id: Any) -> RegisteredDevice:
    """Ensures device exists, belongs to user, and is not revoked."""
    try:
        device = RegisteredDevice.objects.get(id=device_id, owner=user)
    except (RegisteredDevice.DoesNotExist, ValueError):
        raise ApiError("device_not_found", "Device not found.", status_code=404) from None

    if not device.is_active:
        raise ApiError("device_revoked", "This device has been revoked.", status_code=403)
    return device


def serialize_transfer_summary(transfer: FileTransfer) -> dict[str, Any]:
    """Lightweight dictionary for WebSocket signaling and notifications."""
    return {
        "id": str(transfer.id),
        "sender_device_id": str(transfer.sender_device_id),
        "sender_device_name": transfer.sender_device.name,
        "receiver_device_id": str(transfer.receiver_device_id),
        "receiver_device_name": transfer.receiver_device.name,
        "status": transfer.status,
        "total_bytes": transfer.total_bytes,
        "file_count": transfer.file_count,
        "session_token": transfer.session_token,
        "candidate_endpoints": transfer.candidate_endpoints,
        "expires_at": transfer.expires_at.isoformat(),
        "created_at": transfer.created_at.isoformat(),
        "files": [
            {
                "id": str(f.id),
                "name": f.sanitized_filename,
                "size": f.file_size,
                "expected_sha256": f.expected_sha256,
                "mime_type": f.mime_type,
            }
            for f in transfer.files.all()
        ],
    }


def create_transfer(
    owner: Any,
    sender_device: RegisteredDevice,
    receiver_device_id: Any,
    files_data: list[dict[str, Any]],
    candidate_endpoints: list[str],
    idempotency_key: str = "",
) -> FileTransfer:
    """Initiates an authenticated file transfer session."""
    if not device_is_active(owner.pk, str(sender_device.pk)):
        raise ApiError("device_revoked", "Sender device has been revoked.", status_code=403)

    receiver_device = get_active_device_for_user(owner, receiver_device_id)

    if sender_device.pk == receiver_device.pk:
        raise ApiError("invalid_recipient", "Cannot transfer files to the same device.", status_code=400)

    if not files_data:
        raise ApiError("empty_transfer", "At least one file is required.", status_code=400)

    if idempotency_key:
        existing = FileTransfer.objects.filter(owner=owner, idempotency_key=idempotency_key).first()
        if (
            existing
            and not existing.is_expired
            and existing.status
            not in (
                TransferStatus.COMPLETED,
                TransferStatus.REJECTED,
                TransferStatus.CANCELLED,
                TransferStatus.FAILED,
            )
        ):
            return existing

    total_bytes = sum(int(f.get("size", 0)) for f in files_data)
    file_count = len(files_data)
    session_token = secrets.token_urlsafe(32)
    expires_at = timezone.now() + timedelta(minutes=TRANSFER_EXPIRY_MINUTES)

    endpoints_dict = {
        "sender": candidate_endpoints or [],
        "receiver": [],
        "port": 52431,
    }

    with transaction.atomic():
        transfer = FileTransfer.objects.create(
            owner=owner,
            sender_device=sender_device,
            receiver_device=receiver_device,
            status=TransferStatus.AWAITING_ACCEPTANCE,
            total_bytes=total_bytes,
            file_count=file_count,
            session_token=session_token,
            candidate_endpoints=endpoints_dict,
            idempotency_key=idempotency_key,
            expires_at=expires_at,
        )

        shared_files = []
        for f in files_data:
            orig_name = f.get("name", "unnamed_file")
            clean_name = sanitize_filename(orig_name)
            size = int(f.get("size", 0))
            expected_hash = str(f.get("expected_sha256", "")).lower().strip()
            mime = f.get("mime_type", "application/octet-stream")

            if size < 0:
                raise ApiError("invalid_file_size", f"Invalid size for {orig_name}.", status_code=400)
            if len(expected_hash) != 64:
                raise ApiError("invalid_checksum", f"Invalid SHA-256 for {orig_name}.", status_code=400)

            shared_files.append(
                SharedFile(
                    transfer=transfer,
                    original_filename=orig_name,
                    sanitized_filename=clean_name,
                    mime_type=mime,
                    file_size=size,
                    expected_sha256=expected_hash,
                    status="pending",
                )
            )

        SharedFile.objects.bulk_create(shared_files)

    # Dispatch invite via WebSocket on commit
    def send_invite() -> None:
        payload = serialize_transfer_summary(transfer)
        notify.notify_transfer_invite(transfer.receiver_device_id, payload)

    transaction.on_commit(send_invite)

    logger.info(
        "file_transfer_created id=%s sender=%s receiver=%s files=%s bytes=%s",
        transfer.id,
        sender_device.id,
        receiver_device.id,
        file_count,
        total_bytes,
    )
    return transfer


def accept_transfer(
    transfer: FileTransfer,
    receiver_device: RegisteredDevice,
    candidate_endpoints: list[str],
    port: int = 52431,
) -> FileTransfer:
    """Receiver accepts transfer and provides its candidate listening IP and port."""
    if transfer.receiver_device_id != receiver_device.pk:
        raise ApiError(
            "forbidden", "Only the designated receiver device can accept this transfer.", status_code=403
        )

    if transfer.is_expired:
        transfer.status = TransferStatus.EXPIRED
        transfer.failure_reason = "Transfer invitation expired."
        transfer.save(update_fields=["status", "failure_reason", "updated_at"])
        raise ApiError("transfer_expired", "Transfer invitation has expired.", status_code=410)

    if transfer.status != TransferStatus.AWAITING_ACCEPTANCE:
        raise ApiError(
            "invalid_transition",
            f"Cannot accept transfer in status '{transfer.status}'.",
            status_code=409,
        )

    endpoints = transfer.candidate_endpoints or {}
    endpoints["receiver"] = candidate_endpoints or []
    endpoints["port"] = port

    transfer.candidate_endpoints = endpoints
    transfer.status = TransferStatus.ACCEPTED
    transfer.save(update_fields=["status", "candidate_endpoints", "updated_at"])

    def send_accepted() -> None:
        payload = serialize_transfer_summary(transfer)
        notify.notify_transfer_accepted(transfer.sender_device_id, payload)

    transaction.on_commit(send_accepted)
    logger.info("file_transfer_accepted id=%s receiver=%s port=%s", transfer.id, receiver_device.id, port)
    return transfer


def reject_transfer(
    transfer: FileTransfer,
    receiver_device: RegisteredDevice,
    reason: str = "User declined the transfer.",
) -> FileTransfer:
    """Receiver rejects transfer."""
    if transfer.receiver_device_id != receiver_device.pk:
        raise ApiError(
            "forbidden", "Only the designated receiver device can reject this transfer.", status_code=403
        )

    if transfer.status != TransferStatus.AWAITING_ACCEPTANCE:
        raise ApiError(
            "invalid_transition",
            f"Cannot reject transfer in status '{transfer.status}'.",
            status_code=409,
        )

    transfer.status = TransferStatus.REJECTED
    transfer.failure_reason = reason
    transfer.save(update_fields=["status", "failure_reason", "updated_at"])

    def send_rejected() -> None:
        payload = serialize_transfer_summary(transfer)
        notify.notify_transfer_rejected(transfer.sender_device_id, payload)

    transaction.on_commit(send_rejected)
    logger.info("file_transfer_rejected id=%s receiver=%s reason=%s", transfer.id, receiver_device.id, reason)
    return transfer


def cancel_transfer(
    transfer: FileTransfer,
    acting_device: RegisteredDevice,
    reason: str = "User cancelled the transfer.",
) -> FileTransfer:
    """Either sender or receiver cancels active transfer."""
    if acting_device.pk not in (transfer.sender_device_id, transfer.receiver_device_id):
        raise ApiError("forbidden", "Only participating devices can cancel this transfer.", status_code=403)

    if transfer.status in (TransferStatus.COMPLETED, TransferStatus.REJECTED, TransferStatus.CANCELLED):
        raise ApiError(
            "invalid_transition",
            f"Cannot cancel transfer in status '{transfer.status}'.",
            status_code=409,
        )

    transfer.status = TransferStatus.CANCELLED
    transfer.failure_reason = reason
    transfer.save(update_fields=["status", "failure_reason", "updated_at"])

    # Notify the opposite device
    target_device_id = (
        transfer.receiver_device_id
        if acting_device.pk == transfer.sender_device_id
        else transfer.sender_device_id
    )

    def send_cancelled() -> None:
        payload = serialize_transfer_summary(transfer)
        notify.notify_transfer_cancelled(target_device_id, payload)

    transaction.on_commit(send_cancelled)
    logger.info("file_transfer_cancelled id=%s by=%s reason=%s", transfer.id, acting_device.id, reason)
    return transfer


def complete_transfer(
    transfer: FileTransfer,
    receiver_device: RegisteredDevice,
    verified_files: list[dict[str, Any]],
) -> FileTransfer:
    """Receiver confirms transfer completion after full local SHA-256 verification."""
    if transfer.receiver_device_id != receiver_device.pk:
        raise ApiError("forbidden", "Only the receiver device can complete this transfer.", status_code=403)

    if transfer.status in (TransferStatus.COMPLETED, TransferStatus.REJECTED, TransferStatus.CANCELLED):
        raise ApiError(
            "invalid_transition",
            f"Transfer is already in final status '{transfer.status}'.",
            status_code=409,
        )

    file_map = {str(f.id): f for f in transfer.files.all()}
    if len(verified_files) != len(file_map):
        raise ApiError(
            "incomplete_files",
            f"Expected verification evidence for {len(file_map)} files, got {len(verified_files)}.",
            status_code=400,
        )

    # Check each file's checksum
    for vf in verified_files:
        file_id = str(vf.get("file_id"))
        actual_sha = str(vf.get("actual_sha256", "")).lower().strip()

        if file_id not in file_map:
            raise ApiError(
                "invalid_file_id", f"File ID '{file_id}' not part of this transfer.", status_code=400
            )

        f = file_map[file_id]
        f.actual_sha256 = actual_sha

        if actual_sha != f.expected_sha256.lower():
            f.status = "verification_failed"
            f.save(update_fields=["actual_sha256", "status"])

            transfer.status = TransferStatus.VERIFICATION_FAILED
            transfer.failure_reason = f"SHA-256 mismatch on file: {f.sanitized_filename}"
            transfer.save(update_fields=["status", "failure_reason", "updated_at"])

            msg = (
                f"SHA-256 mismatch for {f.sanitized_filename}. "
                f"Expected {f.expected_sha256}, got {actual_sha}."
            )
            raise ApiError("checksum_mismatch", msg, status_code=422)

        f.status = "completed"
        f.save(update_fields=["actual_sha256", "status"])

    transfer.status = TransferStatus.COMPLETED
    transfer.completed_at = timezone.now()
    transfer.save(update_fields=["status", "completed_at", "updated_at"])

    def send_completed() -> None:
        payload = serialize_transfer_summary(transfer)
        notify.notify_transfer_completed(transfer.sender_device_id, payload)

    transaction.on_commit(send_completed)
    logger.info("file_transfer_completed id=%s receiver=%s", transfer.id, receiver_device.id)
    return transfer
