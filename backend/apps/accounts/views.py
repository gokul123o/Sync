from typing import Any

from drf_spectacular.utils import OpenApiResponse, extend_schema
from rest_framework import status
from rest_framework.generics import GenericAPIView
from rest_framework.permissions import AllowAny
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework_simplejwt.exceptions import TokenError
from rest_framework_simplejwt.tokens import RefreshToken
from rest_framework_simplejwt.views import TokenRefreshView

from apps.common.exceptions import ApiError
from apps.devices.serializers import DeviceSerializer

from . import services
from .serializers import (
    ChangePasswordSerializer,
    DeviceAwareRefreshSerializer,
    LoginSerializer,
    LogoutSerializer,
    PasswordResetConfirmSerializer,
    PasswordResetRequestSerializer,
    RegisterSerializer,
    UserSerializer,
)
from .throttles import AuthRateThrottle, PasswordResetRateThrottle


def _auth_payload(user: Any, device: Any, tokens: dict[str, str]) -> dict[str, Any]:
    return {
        "user": UserSerializer(user).data,
        "device": DeviceSerializer(device).data if device else None,
        **tokens,
    }


class RegisterView(GenericAPIView):
    permission_classes = [AllowAny]
    authentication_classes: list = []
    throttle_classes = [AuthRateThrottle]
    serializer_class = RegisterSerializer

    @extend_schema(request=RegisterSerializer, responses={201: OpenApiResponse(description="User + tokens")})
    def post(self, request: Request) -> Response:
        ser = RegisterSerializer(data=request.data)
        ser.is_valid(raise_exception=True)
        user, device, tokens = services.register_user(ser.validated_data)
        return Response(_auth_payload(user, device, tokens), status=status.HTTP_201_CREATED)


class LoginView(GenericAPIView):
    permission_classes = [AllowAny]
    authentication_classes: list = []
    throttle_classes = [AuthRateThrottle]
    serializer_class = LoginSerializer

    @extend_schema(request=LoginSerializer, responses={200: OpenApiResponse(description="User + tokens")})
    def post(self, request: Request) -> Response:
        ser = LoginSerializer(data=request.data)
        ser.is_valid(raise_exception=True)
        user = ser.validated_data["user"]
        hint = {k: v for k, v in ser.validated_data.items() if k in {"device_id", "device_name", "platform"}}
        device, tokens = services.login_user(user, hint)
        return Response(_auth_payload(user, device, tokens))


class RefreshView(TokenRefreshView):
    """Rotates the refresh token; the presented one is blacklisted."""

    authentication_classes = ()
    throttle_classes = [AuthRateThrottle]
    serializer_class = DeviceAwareRefreshSerializer


class LogoutView(GenericAPIView):
    serializer_class = LogoutSerializer

    @extend_schema(request=LogoutSerializer, responses={204: None})
    def post(self, request: Request) -> Response:
        ser = LogoutSerializer(data=request.data)
        ser.is_valid(raise_exception=True)
        try:
            token = RefreshToken(ser.validated_data["refresh"])
        except TokenError:
            # Already expired/blacklisted: the goal state (unusable token) is reached.
            return Response(status=status.HTTP_204_NO_CONTENT)
        if str(token.get("user_id")) != str(request.user.pk):
            raise ApiError("invalid_token", "Token does not belong to this user.", status_code=403)
        token.blacklist()
        return Response(status=status.HTTP_204_NO_CONTENT)


class MeView(GenericAPIView):
    serializer_class = UserSerializer

    @extend_schema(responses=UserSerializer)
    def get(self, request: Request) -> Response:
        return Response(UserSerializer(request.user).data)

    @extend_schema(request=UserSerializer, responses=UserSerializer)
    def patch(self, request: Request) -> Response:
        ser = UserSerializer(request.user, data=request.data, partial=True)
        ser.is_valid(raise_exception=True)
        ser.save()
        return Response(ser.data)


class ChangePasswordView(GenericAPIView):
    serializer_class = ChangePasswordSerializer
    throttle_classes = [AuthRateThrottle]

    @extend_schema(request=ChangePasswordSerializer, responses={204: None})
    def post(self, request: Request) -> Response:
        ser = ChangePasswordSerializer(data=request.data)
        ser.is_valid(raise_exception=True)
        if not request.user.check_password(ser.validated_data["current_password"]):
            raise ApiError("invalid_credentials", "Current password is incorrect.", status_code=400)
        services.set_new_password(request.user, ser.validated_data["new_password"])
        return Response(status=status.HTTP_204_NO_CONTENT)


class PasswordResetRequestView(GenericAPIView):
    permission_classes = [AllowAny]
    authentication_classes: list = []
    throttle_classes = [PasswordResetRateThrottle]
    serializer_class = PasswordResetRequestSerializer

    @extend_schema(request=PasswordResetRequestSerializer, responses={202: None})
    def post(self, request: Request) -> Response:
        ser = PasswordResetRequestSerializer(data=request.data)
        ser.is_valid(raise_exception=True)
        services.request_password_reset(ser.validated_data["email"])
        return Response(status=status.HTTP_202_ACCEPTED)


class PasswordResetConfirmView(GenericAPIView):
    permission_classes = [AllowAny]
    authentication_classes: list = []
    throttle_classes = [PasswordResetRateThrottle]
    serializer_class = PasswordResetConfirmSerializer

    @extend_schema(request=PasswordResetConfirmSerializer, responses={204: None})
    def post(self, request: Request) -> Response:
        ser = PasswordResetConfirmSerializer(data=request.data)
        ser.is_valid(raise_exception=True)
        services.confirm_password_reset(**ser.validated_data)
        return Response(status=status.HTTP_204_NO_CONTENT)
