"""WebSocket notifications. Best effort: pull sync stays authoritative, so failures only log."""

import logging
from typing import Any

from asgiref.sync import async_to_sync
from channels.layers import get_channel_layer

logger = logging.getLogger(__name__)


def user_group(user_id: Any) -> str:
    return f"user.{uuid_hex(user_id)}"


def device_group(device_id: Any) -> str:
    return f"device.{uuid_hex(device_id)}"


def uuid_hex(value: Any) -> str:
    return str(value).replace("-", "")


def _send(group: str, event: dict[str, Any]) -> None:
    layer = get_channel_layer()
    if layer is None:
        return
    try:
        async_to_sync(layer.group_send)(group, {"type": "sync.event", "event": event})
    except Exception:  # noqa: BLE001 - never fail a committed write because of a socket
        logger.warning("ws_notify_failed group=%s", group, exc_info=True)


def notify_changes_available(user_id: Any, seq: int) -> None:
    """Payload deliberately holds only the cursor, never reminder contents."""
    _send(user_group(user_id), {"type": "changes_available", "cursor": seq})


def notify_device_revoked(user_id: Any, device_id: Any) -> None:
    _send(device_group(device_id), {"type": "device_revoked", "device_id": str(device_id)})


def notify_sync_error(user_id: Any, code: str) -> None:
    _send(user_group(user_id), {"type": "sync_error", "code": code})
