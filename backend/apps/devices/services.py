import logging
from datetime import timedelta
from typing import Any

from django.conf import settings
from django.db import transaction
from django.utils import timezone
from rest_framework_simplejwt.token_blacklist.models import OutstandingToken

from apps.common.exceptions import ApiError

from .models import RegisteredDevice

logger = logging.getLogger(__name__)
LAST_SEEN_THROTTLE = timedelta(minutes=1)


def register_device(owner: Any, *, name: str, platform: str) -> RegisteredDevice:
    with transaction.atomic():
        # Lock the owner row so concurrent registrations cannot exceed the cap.
        type(owner).objects.select_for_update().get(pk=owner.pk)
        active = RegisteredDevice.objects.filter(owner=owner, revoked_at__isnull=True).count()
        if active >= settings.MAX_ACTIVE_DEVICES_PER_USER:
            raise ApiError(
                "device_limit_reached",
                "Too many active devices. Revoke one first.",
                status_code=409,
            )
        device = RegisteredDevice.objects.create(
            owner=owner, name=name, platform=platform, last_seen_at=timezone.now()
        )
    logger.info("device_registered user=%s device=%s", owner.pk, device.pk)
    return device


def get_active_device(owner: Any, device_id: Any) -> RegisteredDevice:
    """Fetch a device owned by `owner`; unknown/foreign ids are indistinguishable (404)."""
    try:
        device = RegisteredDevice.objects.get(id=device_id, owner=owner)
    except RegisteredDevice.DoesNotExist:
        raise ApiError("device_not_found", "Device not found.", status_code=404) from None
    if device.revoked_at is not None:
        raise ApiError("device_revoked", "This device has been revoked.", status_code=403)
    return device


def touch_device(device: RegisteredDevice) -> None:
    now = timezone.now()
    if device.last_seen_at is None or now - device.last_seen_at > LAST_SEEN_THROTTLE:
        RegisteredDevice.objects.filter(pk=device.pk).update(last_seen_at=now)


def revoke_device(device: RegisteredDevice) -> None:
    """Revoke a device. Bound JWTs are rejected by the auth class; WebSockets are closed."""
    from apps.sync.notify import notify_device_revoked

    with transaction.atomic():
        if device.revoked_at is None:
            device.revoked_at = timezone.now()
            device.save(update_fields=["revoked_at"])
        transaction.on_commit(lambda: notify_device_revoked(device.owner_id, device.pk))
    logger.info("device_revoked user=%s device=%s", device.owner_id, device.pk)


def blacklist_all_user_tokens(user: Any) -> None:
    from rest_framework_simplejwt.token_blacklist.models import BlacklistedToken

    tokens = OutstandingToken.objects.filter(user=user)
    BlacklistedToken.objects.bulk_create(
        [BlacklistedToken(token=t) for t in tokens.exclude(blacklistedtoken__isnull=False)],
        ignore_conflicts=True,
    )


def device_from_request(request: Any) -> RegisteredDevice | None:
    """Optional device context for origin tagging: X-Device-Id header, else the token's device claim."""
    import uuid

    raw = request.headers.get("X-Device-Id")
    if raw is None and request.auth is not None:
        try:
            raw = request.auth.get("device_id")
        except AttributeError:
            raw = None
    if not raw:
        return None
    try:
        device_id = uuid.UUID(str(raw))
    except ValueError:
        raise ApiError("invalid_device_id", "X-Device-Id must be a UUID.") from None
    device = get_active_device(request.user, device_id)
    touch_device(device)
    return device
