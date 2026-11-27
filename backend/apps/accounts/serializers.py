from typing import Any

from django.contrib.auth import authenticate, get_user_model
from django.contrib.auth.password_validation import validate_password
from django.core.exceptions import ValidationError as DjangoValidationError
from rest_framework import serializers
from rest_framework_simplejwt.exceptions import InvalidToken
from rest_framework_simplejwt.serializers import TokenRefreshSerializer
from rest_framework_simplejwt.tokens import RefreshToken

from apps.devices.models import Platform

from .authentication import DEVICE_CLAIM, device_is_active

User = get_user_model()


class DeviceHintSerializer(serializers.Serializer):
    """Optional device binding accepted by register/login."""

    device_id = serializers.UUIDField(required=False)
    device_name = serializers.CharField(max_length=100, required=False)
    platform = serializers.ChoiceField(choices=Platform.choices, required=False)

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        if "device_id" in attrs and ("device_name" in attrs or "platform" in attrs):
            raise serializers.ValidationError("Provide device_id OR device_name+platform, not both.")
        if ("device_name" in attrs) != ("platform" in attrs):
            raise serializers.ValidationError("device_name and platform must be given together.")
        return attrs


class RegisterSerializer(DeviceHintSerializer):
    email = serializers.EmailField(max_length=254)
    password = serializers.CharField(write_only=True, trim_whitespace=False, max_length=128)
    display_name = serializers.CharField(max_length=100, required=False, allow_blank=True)

    def validate_email(self, value: str) -> str:
        value = value.strip().lower()
        if User.objects.filter(email__iexact=value).exists():
            raise serializers.ValidationError("An account with this email already exists.")
        return value

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        attrs = super().validate(attrs)
        if "device_id" in attrs:
            raise serializers.ValidationError("A new account has no existing devices.")
        candidate = User(email=attrs["email"], display_name=attrs.get("display_name", ""))
        try:
            validate_password(attrs["password"], user=candidate)
        except DjangoValidationError as exc:
            raise serializers.ValidationError({"password": list(exc.messages)}) from exc
        return attrs


class LoginSerializer(DeviceHintSerializer):
    email = serializers.EmailField(max_length=254)
    password = serializers.CharField(write_only=True, trim_whitespace=False, max_length=128)

    def validate(self, attrs: dict[str, Any]) -> dict[str, Any]:
        attrs = super().validate(attrs)
        user = authenticate(username=attrs["email"].strip().lower(), password=attrs["password"])
        if user is None or not user.is_active:
            raise serializers.ValidationError(
                {"non_field_errors": ["Invalid email or password."]}, code="invalid_credentials"
            )
        attrs["user"] = user
        return attrs


class UserSerializer(serializers.ModelSerializer):
    class Meta:
        model = User
        fields = ["id", "email", "display_name", "date_joined"]
        read_only_fields = ["id", "email", "date_joined"]


class LogoutSerializer(serializers.Serializer):
    refresh = serializers.CharField()


class PasswordResetRequestSerializer(serializers.Serializer):
    email = serializers.EmailField()


class PasswordResetConfirmSerializer(serializers.Serializer):
    uid = serializers.CharField()
    token = serializers.CharField()
    new_password = serializers.CharField(write_only=True, trim_whitespace=False, max_length=128)


class ChangePasswordSerializer(serializers.Serializer):
    current_password = serializers.CharField(write_only=True, trim_whitespace=False)
    new_password = serializers.CharField(write_only=True, trim_whitespace=False, max_length=128)


class DeviceAwareRefreshSerializer(TokenRefreshSerializer):
    """Refuse to rotate refresh tokens of revoked devices or deactivated users."""

    def validate(self, attrs: dict[str, Any]) -> dict[str, str]:
        try:
            token = RefreshToken(attrs["refresh"])
        except Exception as exc:  # simplejwt raises TokenError; surface uniformly
            raise InvalidToken("Token is invalid or expired.") from exc
        user = User.objects.filter(pk=token.get("user_id"), is_active=True).first()
        if user is None:
            raise InvalidToken("User is inactive.")
        device_id = token.get(DEVICE_CLAIM)
        if device_id and not device_is_active(user.pk, device_id):
            raise InvalidToken("Device session has been revoked.")
        return super().validate(attrs)
