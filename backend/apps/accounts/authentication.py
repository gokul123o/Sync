"""JWT authentication that also honours device revocation."""

from typing import Any

from rest_framework_simplejwt.authentication import JWTAuthentication
from rest_framework_simplejwt.exceptions import InvalidToken
from rest_framework_simplejwt.tokens import Token

from apps.devices.models import RegisteredDevice

DEVICE_CLAIM = "device_id"


def device_is_active(owner_id: Any, device_id: str) -> bool:
    return RegisteredDevice.objects.filter(id=device_id, owner_id=owner_id, revoked_at__isnull=True).exists()


class DeviceAwareJWTAuthentication(JWTAuthentication):
    def get_user(self, validated_token: Token):  # type: ignore[no-untyped-def]
        user = super().get_user(validated_token)
        device_id = validated_token.get(DEVICE_CLAIM)
        if device_id and not device_is_active(user.pk, device_id):
            raise InvalidToken("Device session has been revoked.")
        return user


try:  # OpenAPI description of the auth scheme (documentation only)
    from drf_spectacular.extensions import OpenApiAuthenticationExtension

    class DeviceAwareJWTScheme(OpenApiAuthenticationExtension):
        target_class = "apps.accounts.authentication.DeviceAwareJWTAuthentication"
        name = "bearerAuth"

        def get_security_definition(self, auto_schema):  # type: ignore[no-untyped-def]
            return {"type": "http", "scheme": "bearer", "bearerFormat": "JWT"}

except ImportError:  # pragma: no cover
    pass
