"""Authenticated, user-scoped WebSocket. Events are hints only; pull sync is authoritative.

Event frames (JSON): hello{cursor} | changes_available{cursor} | device_revoked{device_id}
| sync_error{code} | auth_expired | pong.  Never contains reminder content.
Close codes: 4401 unauthenticated/expired token, 4403 device revoked.
"""

import asyncio
import time
from typing import Any

from channels.db import database_sync_to_async
from channels.generic.websocket import AsyncJsonWebsocketConsumer

from .middleware import SUBPROTOCOL
from .models import SyncState
from .notify import device_group, user_group


@database_sync_to_async
def current_cursor(user_id: Any) -> int:
    return SyncState.objects.filter(user_id=user_id).values_list("last_seq", flat=True).first() or 0


class SyncConsumer(AsyncJsonWebsocketConsumer):
    groups_joined: list[str]
    expiry_task: asyncio.Task[None] | None = None

    async def connect(self) -> None:
        user = self.scope.get("user")
        if user is None:
            await self.close(code=4401)
            return
        # The group names derive ONLY from the authenticated scope; clients cannot choose them.
        self.groups_joined = [user_group(user.pk)]
        if self.scope.get("device_id"):
            self.groups_joined.append(device_group(self.scope["device_id"]))
        for group in self.groups_joined:
            await self.channel_layer.group_add(group, self.channel_name)
        offered = self.scope.get("subprotocols") or []
        await self.accept(subprotocol=SUBPROTOCOL if SUBPROTOCOL in offered else None)
        await self.send_json({"type": "hello", "cursor": await current_cursor(user.pk)})
        exp = self.scope.get("token_exp")
        if exp:
            self.expiry_task = asyncio.ensure_future(self._expire_at(exp))

    async def _expire_at(self, exp: int) -> None:
        await asyncio.sleep(max(exp - time.time(), 0))
        await self.send_json({"type": "auth_expired"})
        await self.close(code=4401)

    async def disconnect(self, code: int) -> None:
        if self.expiry_task:
            self.expiry_task.cancel()
        for group in getattr(self, "groups_joined", []):
            await self.channel_layer.group_discard(group, self.channel_name)

    async def receive_json(self, content: Any, **kwargs: Any) -> None:
        # Inbound frames carry no authority; only a keep-alive is understood.
        if isinstance(content, dict) and content.get("type") == "ping":
            await self.send_json({"type": "pong"})

    async def sync_event(self, message: dict[str, Any]) -> None:
        event = message["event"]
        await self.send_json(event)
        if event.get("type") == "device_revoked":
            await self.close(code=4403)
