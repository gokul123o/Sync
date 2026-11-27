import logging
from typing import Any

from django.conf import settings
from django.contrib.auth import get_user_model
from django.contrib.auth.password_validation import validate_password
from django.contrib.auth.tokens import default_token_generator
from django.core.exceptions import ValidationError as DjangoValidationError
from django.core.mail import send_mail
from django.db import transaction
from django.utils.encoding import force_bytes, force_str
from django.utils.http import urlsafe_base64_decode, urlsafe_base64_encode
from rest_framework import serializers
from rest_framework_simplejwt.tokens import RefreshToken

from apps.devices import services as device_services
from apps.devices.models import RegisteredDevice

from .authentication import DEVICE_CLAIM

User = get_user_model()
logger = logging.getLogger(__name__)


def resolve_device(user: Any, hint: dict[str, Any]) -> RegisteredDevice | None:
    if "device_id" in hint:
        return device_services.get_active_device(user, hint["device_id"])
    if "device_name" in hint:
        return device_services.register_device(user, name=hint["device_name"], platform=hint["platform"])
    return None


def issue_tokens(user: Any, device: RegisteredDevice | None) -> dict[str, str]:
    refresh = RefreshToken.for_user(user)
    if device is not None:
        refresh[DEVICE_CLAIM] = str(device.pk)
    return {"access": str(refresh.access_token), "refresh": str(refresh)}


@transaction.atomic
def register_user(validated: dict[str, Any]) -> tuple[Any, RegisteredDevice | None, dict[str, str]]:
    user = User.objects.create_user(
        email=validated["email"],
        password=validated["password"],
        display_name=validated.get("display_name", ""),
    )
    device = resolve_device(user, validated)
    logger.info("user_registered user=%s", user.pk)
    return user, device, issue_tokens(user, device)


def login_user(user: Any, hint: dict[str, Any]) -> tuple[RegisteredDevice | None, dict[str, str]]:
    with transaction.atomic():
        device = resolve_device(user, hint)
        tokens = issue_tokens(user, device)
    logger.info("user_login user=%s", user.pk)
    return device, tokens


def request_password_reset(email: str) -> None:
    """Silently does nothing for unknown emails so the endpoint cannot enumerate accounts."""
    user = User.objects.filter(email__iexact=email.strip(), is_active=True).first()
    if user is None:
        return
    uid = urlsafe_base64_encode(force_bytes(user.pk))
    token = default_token_generator.make_token(user)
    link = settings.PASSWORD_RESET_URL_TEMPLATE.format(uid=uid, token=token)
    send_mail(
        "Reset your LifeSync password",
        f"Use this link to reset your password:\n{link}\n\nIf you did not ask, ignore this email.",
        settings.DEFAULT_FROM_EMAIL,
        [user.email],
    )
    logger.info("password_reset_sent user=%s", user.pk)


def confirm_password_reset(uid: str, token: str, new_password: str) -> None:
    try:
        user = User.objects.get(pk=force_str(urlsafe_base64_decode(uid)), is_active=True)
    except (User.DoesNotExist, ValueError, TypeError, OverflowError, DjangoValidationError):
        user = None
    if user is None or not default_token_generator.check_token(user, token):
        raise serializers.ValidationError({"token": ["Invalid or expired reset link."]})
    set_new_password(user, new_password)


def set_new_password(user: Any, new_password: str) -> None:
    try:
        validate_password(new_password, user=user)
    except DjangoValidationError as exc:
        raise serializers.ValidationError({"new_password": list(exc.messages)}) from exc
    with transaction.atomic():
        user.set_password(new_password)
        user.save(update_fields=["password"])
        device_services.blacklist_all_user_tokens(user)
    logger.info("password_changed user=%s", user.pk)


__all__ = ["DEVICE_CLAIM", "login_user", "register_user", "request_password_reset"]
