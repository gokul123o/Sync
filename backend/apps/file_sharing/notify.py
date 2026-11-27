"""WebSocket signaling for file transfer coordination via existing Django Channels infrastructure."""

import logging
from typing import Any

from apps.sync.notify import _send, device_group

logger = logging.getLogger(__name__)


def notify_transfer_invite(receiver_device_id: Any, data: dict[str, Any]) -> None:
    """Delivers incoming transfer invitation to receiver device over WebSocket."""
    group = device_group(receiver_device_id)
    event = {
        "type": "file_transfer_invite",
        "transfer": data,
    }
    _send(group, event)
    logger.info("ws_file_invite_sent device=%s transfer=%s", receiver_device_id, data.get("id"))


def notify_transfer_accepted(sender_device_id: Any, data: dict[str, Any]) -> None:
    """Notifies sender that receiver accepted and sends receiver's candidate IP/port."""
    group = device_group(sender_device_id)
    event = {
        "type": "file_transfer_accepted",
        "transfer": data,
    }
    _send(group, event)
    logger.info("ws_file_accepted_sent device=%s transfer=%s", sender_device_id, data.get("id"))


def notify_transfer_rejected(sender_device_id: Any, data: dict[str, Any]) -> None:
    """Notifies sender that receiver rejected the transfer."""
    group = device_group(sender_device_id)
    event = {
        "type": "file_transfer_rejected",
        "transfer": data,
    }
    _send(group, event)
    logger.info("ws_file_rejected_sent device=%s transfer=%s", sender_device_id, data.get("id"))


def notify_transfer_cancelled(target_device_id: Any, data: dict[str, Any]) -> None:
    """Notifies peer device that the transfer was cancelled."""
    group = device_group(target_device_id)
    event = {
        "type": "file_transfer_cancelled",
        "transfer": data,
    }
    _send(group, event)
    logger.info("ws_file_cancelled_sent device=%s transfer=%s", target_device_id, data.get("id"))


def notify_transfer_completed(target_device_id: Any, data: dict[str, Any]) -> None:
    """Notifies peer device that the transfer completed and verified successfully."""
    group = device_group(target_device_id)
    event = {
        "type": "file_transfer_completed",
        "transfer": data,
    }
    _send(group, event)
    logger.info("ws_file_completed_sent device=%s transfer=%s", target_device_id, data.get("id"))
