from typing import Any

from django.conf import settings
from django.utils import timezone
from drf_spectacular.utils import OpenApiParameter, extend_schema
from rest_framework import serializers
from rest_framework.generics import GenericAPIView
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.throttling import UserRateThrottle

from apps.common.exceptions import ApiError
from apps.devices import services as device_services

from . import pull, push
from .models import DeviceCursor


class SyncRateThrottle(UserRateThrottle):
    scope = "sync"


class PushSerializer(serializers.Serializer):
    device_id = serializers.UUIDField()
    operations = serializers.ListField(child=serializers.DictField(), allow_empty=False)


class AckSerializer(serializers.Serializer):
    device_id = serializers.UUIDField()
    cursor = serializers.IntegerField(min_value=0)


class PullQuerySerializer(serializers.Serializer):
    device_id = serializers.UUIDField(required=False)
    cursor = serializers.IntegerField(min_value=0, default=0)
    limit = serializers.IntegerField(min_value=1, default=100)


class StatusQuerySerializer(serializers.Serializer):
    device_id = serializers.UUIDField()


class SyncView(GenericAPIView):
    throttle_classes = [SyncRateThrottle]


class PushView(SyncView):
    serializer_class = PushSerializer

    @extend_schema(request=PushSerializer)
    def post(self, request: Request) -> Response:
        ser = PushSerializer(data=request.data)
        ser.is_valid(raise_exception=True)
        ops = ser.validated_data["operations"]
        if len(ops) > settings.SYNC_MAX_PUSH_OPERATIONS:
            raise ApiError(
                "batch_too_large",
                f"At most {settings.SYNC_MAX_PUSH_OPERATIONS} operations per push.",
                status_code=413,
            )
        device = device_services.get_active_device(request.user, ser.validated_data["device_id"])
        device_services.touch_device(device)
        results = [push.process_operation(request.user, device, raw, i) for i, raw in enumerate(ops)]
        state = pull.get_state(request.user)
        return Response({"results": results, "server_cursor": state.last_seq})


class PullView(SyncView):
    serializer_class = PullQuerySerializer

    @extend_schema(parameters=[PullQuerySerializer])
    def get(self, request: Request) -> Response:
        q = PullQuerySerializer(data=request.query_params)
        q.is_valid(raise_exception=True)
        data: dict[str, Any] = q.validated_data
        if "device_id" in data:
            device = device_services.get_active_device(request.user, data["device_id"])
            device_services.touch_device(device)
        limit = min(data["limit"], settings.SYNC_MAX_PULL_LIMIT)
        return Response(pull.pull_changes(request.user, data["cursor"], limit))


class AckView(SyncView):
    serializer_class = AckSerializer

    @extend_schema(request=AckSerializer)
    def post(self, request: Request) -> Response:
        ser = AckSerializer(data=request.data)
        ser.is_valid(raise_exception=True)
        device = device_services.get_active_device(request.user, ser.validated_data["device_id"])
        cursor = ser.validated_data["cursor"]
        state = pull.get_state(request.user)
        if cursor > state.last_seq:
            raise ApiError("invalid_cursor", "Cannot acknowledge a cursor ahead of the server.")
        row, _ = DeviceCursor.objects.get_or_create(device=device)
        # Monotonic: a delayed, lower ack must never move the cursor backwards.
        DeviceCursor.objects.filter(pk=row.pk, acked_seq__lt=cursor).update(
            acked_seq=cursor, updated_at=timezone.now()
        )
        device_services.touch_device(device)
        row.refresh_from_db()
        return Response({"acked_cursor": row.acked_seq})


class StatusView(SyncView):
    serializer_class = StatusQuerySerializer

    @extend_schema(parameters=[OpenApiParameter("device_id", str, required=True)])
    def get(self, request: Request) -> Response:
        q = StatusQuerySerializer(data=request.query_params)
        q.is_valid(raise_exception=True)
        device = device_services.get_active_device(request.user, q.validated_data["device_id"])
        state = pull.get_state(request.user)
        acked = DeviceCursor.objects.filter(device=device).values_list("acked_seq", flat=True).first() or 0
        return Response(
            {
                "server_cursor": state.last_seq,
                "device_acked_cursor": acked,
                "pending_changes": max(state.last_seq - acked, 0),
                "compacted_through": state.compacted_through,
                "tombstone_retention_days": settings.SYNC_TOMBSTONE_RETENTION_DAYS,
                "server_time": timezone.now().isoformat().replace("+00:00", "Z"),
            }
        )
