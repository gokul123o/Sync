"""WebSocket JWT authentication.

Tokens are never accepted in the query string (they end up in logs). Clients send either
  Authorization: Bearer <access>            (native clients), or
  Sec-WebSocket-Protocol: bearer, <access>  (clients that cannot set headers)
"""

from typing import Any

from channels.db import database_sync_to_async
from channels.middleware import BaseMiddleware
from channels.security.websocket import OriginValidator
from django.conf import settings
from django.contrib.auth import get_user_model
from rest_framework_simplejwt.exceptions import TokenError
from rest_framework_simplejwt.tokens import AccessToken

from apps.accounts.authentication import DEVICE_CLAIM, device_is_active

SUBPROTOCOL = "bearer"


def extract_token(scope: dict[str, Any]) -> str | None:
    headers = {k.lower(): v for k, v in scope.get("headers", [])}
    auth = headers.get(b"authorization", b"").decode("latin-1")
    if auth.lower().startswith("bearer "):
        return auth[7:].strip() or None
    protocols = scope.get("subprotocols", [])
    if len(protocols) >= 2 and protocols[0] == SUBPROTOCOL:
        return protocols[1]
    return None


@database_sync_to_async
def authenticate_token(raw: str) -> tuple[Any, str | None, int] | None:
    try:
        token = AccessToken(raw)  # type: ignore[arg-type]
    except TokenError:
        return None
    User = get_user_model()
    user = User.objects.filter(pk=token.get("user_id"), is_active=True).first()
    if user is None:
        return None
    device_id = token.get(DEVICE_CLAIM)
    if device_id and not device_is_active(user.pk, device_id):
        return None
    return user, device_id, int(token["exp"])


class JWTAuthMiddleware(BaseMiddleware):
    async def __call__(self, scope: dict[str, Any], receive: Any, send: Any) -> Any:
        scope = dict(scope)
        scope["user"] = None
        scope["device_id"] = None
        scope["token_exp"] = None
        raw = extract_token(scope)
        if raw:
            auth = await authenticate_token(raw)
            if auth:
                scope["user"], scope["device_id"], scope["token_exp"] = auth
        return await super().__call__(scope, receive, send)


class NativeFriendlyOriginValidator(OriginValidator):
    """Browsers always send Origin and are checked against ALLOWED_HOSTS (blocks cross-site
    WebSocket hijacking). Native Android/Windows clients send none and are authenticated by JWT only."""

    def __init__(self, application: Any) -> None:
        hosts = list(settings.ALLOWED_HOSTS)
        if settings.DEBUG and not hosts:
            hosts = ["localhost", "127.0.0.1", "[::1]"]
        super().__init__(application, hosts)

    def valid_origin(self, parsed_origin: Any) -> bool:
        if parsed_origin is None:
            return True
        return super().valid_origin(parsed_origin)
