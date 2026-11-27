from typing import Any
from uuid import UUID

from django.shortcuts import get_object_or_404
from drf_spectacular.utils import extend_schema
from rest_framework import status
from rest_framework.generics import GenericAPIView
from rest_framework.request import Request
from rest_framework.response import Response

from apps.common.exceptions import ApiError
from apps.devices import services as device_services
from apps.devices.models import RegisteredDevice

from . import services
from .models import FileTransfer
from .serializers import (
    FileTransferSerializer,
    TransferAcceptInputSerializer,
    TransferCancelInputSerializer,
    TransferCompleteInputSerializer,
    TransferCreateInputSerializer,
    TransferRejectInputSerializer,
)


def resolve_caller_device(request: Request) -> RegisteredDevice:
    """Extracts calling device from JWT claim or header, and ensures it is active and owned."""
    device_id: Any = None
    if isinstance(request.auth, dict) and "device_id" in request.auth:
        device_id = request.auth["device_id"]
    elif hasattr(request.auth, "get") and request.auth.get("device_id"):
        device_id = request.auth.get("device_id")

    if not device_id:
        device_id = request.headers.get("X-Device-Id") or request.data.get("sender_device_id")

    if not device_id:
        raise ApiError(
            "missing_device_id", "A valid device_id claim or X-Device-Id header is required.", status_code=400
        )

    device = device_services.get_active_device(request.user, device_id)
    device_services.touch_device(device)
    return device


class TransferListCreateView(GenericAPIView):
    serializer_class = TransferCreateInputSerializer

    @extend_schema(responses=FileTransferSerializer(many=True))
    def get(self, request: Request) -> Response:
        qs = (
            FileTransfer.objects.filter(owner=request.user)
            .select_related("sender_device", "receiver_device")
            .prefetch_related("files")
            .order_by("-created_at")[:100]
        )
        return Response(FileTransferSerializer(qs, many=True).data)

    @extend_schema(request=TransferCreateInputSerializer, responses={201: FileTransferSerializer})
    def post(self, request: Request) -> Response:
        caller_device = resolve_caller_device(request)
        ser = TransferCreateInputSerializer(data=request.data)
        ser.is_valid(raise_exception=True)
        data = ser.validated_data

        transfer = services.create_transfer(
            owner=request.user,
            sender_device=caller_device,
            receiver_device_id=data["receiver_device_id"],
            files_data=data["files"],
            candidate_endpoints=data.get("candidate_endpoints", []),
            idempotency_key=data.get("idempotency_key", ""),
        )
        return Response(FileTransferSerializer(transfer).data, status=status.HTTP_201_CREATED)


class TransferDetailView(GenericAPIView):
    serializer_class = FileTransferSerializer

    def get_object(self) -> FileTransfer:
        return get_object_or_404(
            FileTransfer.objects.select_related("sender_device", "receiver_device").prefetch_related("files"),
            id=self.kwargs["transfer_id"],
            owner=self.request.user,
        )

    @extend_schema(responses=FileTransferSerializer)
    def get(self, request: Request, transfer_id: UUID) -> Response:
        transfer = self.get_object()
        return Response(FileTransferSerializer(transfer).data)


class TransferAcceptView(GenericAPIView):
    serializer_class = TransferAcceptInputSerializer

    @extend_schema(request=TransferAcceptInputSerializer, responses={200: FileTransferSerializer})
    def post(self, request: Request, transfer_id: UUID) -> Response:
        caller_device = resolve_caller_device(request)
        transfer = get_object_or_404(FileTransfer, id=transfer_id, owner=request.user)
        ser = TransferAcceptInputSerializer(data=request.data)
        ser.is_valid(raise_exception=True)

        updated = services.accept_transfer(
            transfer=transfer,
            receiver_device=caller_device,
            candidate_endpoints=ser.validated_data.get("candidate_endpoints", []),
            port=ser.validated_data.get("port", 52431),
        )
        return Response(FileTransferSerializer(updated).data)


class TransferRejectView(GenericAPIView):
    serializer_class = TransferRejectInputSerializer

    @extend_schema(request=TransferRejectInputSerializer, responses={200: FileTransferSerializer})
    def post(self, request: Request, transfer_id: UUID) -> Response:
        caller_device = resolve_caller_device(request)
        transfer = get_object_or_404(FileTransfer, id=transfer_id, owner=request.user)
        ser = TransferRejectInputSerializer(data=request.data)
        ser.is_valid(raise_exception=True)

        updated = services.reject_transfer(
            transfer=transfer,
            receiver_device=caller_device,
            reason=ser.validated_data.get("reason", "User declined the transfer."),
        )
        return Response(FileTransferSerializer(updated).data)


class TransferCancelView(GenericAPIView):
    serializer_class = TransferCancelInputSerializer

    @extend_schema(request=TransferCancelInputSerializer, responses={200: FileTransferSerializer})
    def post(self, request: Request, transfer_id: UUID) -> Response:
        caller_device = resolve_caller_device(request)
        transfer = get_object_or_404(FileTransfer, id=transfer_id, owner=request.user)
        ser = TransferCancelInputSerializer(data=request.data)
        ser.is_valid(raise_exception=True)

        updated = services.cancel_transfer(
            transfer=transfer,
            acting_device=caller_device,
            reason=ser.validated_data.get("reason", "User cancelled the transfer."),
        )
        return Response(FileTransferSerializer(updated).data)


class TransferCompleteView(GenericAPIView):
    serializer_class = TransferCompleteInputSerializer

    @extend_schema(request=TransferCompleteInputSerializer, responses={200: FileTransferSerializer})
    def post(self, request: Request, transfer_id: UUID) -> Response:
        caller_device = resolve_caller_device(request)
        transfer = get_object_or_404(
            FileTransfer.objects.prefetch_related("files"), id=transfer_id, owner=request.user
        )
        ser = TransferCompleteInputSerializer(data=request.data)
        ser.is_valid(raise_exception=True)

        updated = services.complete_transfer(
            transfer=transfer,
            receiver_device=caller_device,
            verified_files=ser.validated_data["files"],
        )
        return Response(FileTransferSerializer(updated).data)
