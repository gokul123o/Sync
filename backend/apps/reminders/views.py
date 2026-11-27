from typing import Any

from django.shortcuts import get_object_or_404
from django.utils import timezone
from drf_spectacular.utils import OpenApiParameter, extend_schema
from rest_framework import serializers, status
from rest_framework.fields import empty
from rest_framework.generics import GenericAPIView
from rest_framework.pagination import LimitOffsetPagination
from rest_framework.request import Request
from rest_framework.response import Response

from apps.common.exceptions import ApiError
from apps.devices.services import device_from_request
from apps.sync.idempotency import run_idempotent

from . import services
from .kinds import Kind
from .models import Reminder
from .serializers import ReminderSerializer
from .snooze import RescheduleSerializer, SnoozeSerializer, resolve_snooze


class ReminderPagination(LimitOffsetPagination):
    default_limit = 50
    max_limit = 200


class OptionalBooleanField(serializers.BooleanField):
    """A missing query parameter means "no filter" (plain BooleanField turns absent HTML input into False)."""

    default_empty_html = empty


class ListQuerySerializer(serializers.Serializer):
    completed = OptionalBooleanField(required=False)
    due_after = serializers.DateTimeField(required=False)
    due_before = serializers.DateTimeField(required=False)
    category = serializers.CharField(required=False, max_length=50)
    priority = serializers.IntegerField(required=False, min_value=0, max_value=3)
    status = serializers.ChoiceField(choices=["active", "completed"], required=False)
    recurring = OptionalBooleanField(required=False)
    kind = serializers.ChoiceField(choices=Kind.choices, required=False)
    enabled = OptionalBooleanField(required=False)
    ordering = serializers.ChoiceField(
        choices=["due_at", "-due_at", "created_at", "-created_at", "priority", "-priority"], required=False
    )


def _parse_base_revision(request: Request, *, required: bool, allow_zero: bool = False) -> int | None:
    raw: Any = request.headers.get("If-Match")
    if raw is None and isinstance(request.data, dict):
        raw = request.data.get("base_revision")
    if raw is None:
        if required:
            raise ApiError(
                "precondition_required",
                "Send the revision you edited from in If-Match or base_revision.",
                status_code=428,
            )
        return None
    try:
        value = int(str(raw).strip().strip('"'))
    except ValueError:
        raise ApiError(
            "invalid_base_revision", "base_revision must be an integer.", status_code=400
        ) from None
    if value < (0 if allow_zero else 1):
        raise ApiError("invalid_base_revision", "base_revision is below the minimum.", status_code=400)
    return value


def _body_without_control(request: Request) -> dict[str, Any]:
    data = request.data
    if not isinstance(data, dict):
        raise ApiError("validation_error", "Expected a JSON object.", status_code=400)
    return {k: v for k, v in data.items() if k != "base_revision"}


def _execute(request: Request, fn: Any, success_status: int, payload: Any) -> Response:
    """Run a mutation, honouring an optional Idempotency-Key header."""
    key = request.headers.get("Idempotency-Key")
    if key is None:
        code, body = fn()
        return Response(body, status=code)
    if not 8 <= len(key) <= 255:
        raise ApiError("invalid_idempotency_key", "Idempotency-Key must be 8-255 characters.")
    fingerprint_payload = {"m": request.method, "p": request.path, "b": payload}
    code, body, replayed = run_idempotent(request.user, "rest", key, fingerprint_payload, fn)
    response = Response(body, status=code)
    if replayed:
        response["Idempotent-Replay"] = "true"
    return response


def _owned_alive(request: Request, reminder_id: Any) -> Reminder:
    return get_object_or_404(Reminder.objects.for_owner(request.user).alive(), pk=reminder_id)


IDEMPOTENCY_PARAM = OpenApiParameter("Idempotency-Key", str, OpenApiParameter.HEADER, required=False)
IF_MATCH_PARAM = OpenApiParameter("If-Match", str, OpenApiParameter.HEADER, required=False)


class ReminderListCreateView(GenericAPIView):
    serializer_class = ReminderSerializer
    pagination_class = ReminderPagination

    def get_queryset(self):  # type: ignore[no-untyped-def]
        return Reminder.objects.for_owner(self.request.user).alive().order_by("due_at", "id")

    @extend_schema(parameters=[ListQuerySerializer], responses=ReminderSerializer(many=True))
    def get(self, request: Request) -> Response:
        q = ListQuerySerializer(data=request.query_params)
        q.is_valid(raise_exception=True)
        qs = self.get_queryset()
        f = q.validated_data
        if "completed" in f:
            qs = qs.filter(is_completed=f["completed"])
        if "due_after" in f:
            qs = qs.filter(due_at__gte=f["due_after"])
        if "due_before" in f:
            qs = qs.filter(due_at__lt=f["due_before"])
        if "category" in f:
            qs = qs.filter(category__iexact=f["category"])
        if "priority" in f:
            qs = qs.filter(priority=f["priority"])
        if "status" in f:
            qs = qs.filter(is_completed=f["status"] == "completed")
        if "recurring" in f:
            qs = qs.filter(recurrence__isnull=not f["recurring"])
        if "kind" in f:
            qs = qs.filter(kind=f["kind"])
        if "enabled" in f:
            qs = qs.filter(enabled=f["enabled"])
        if "ordering" in f:
            order = f["ordering"]
            qs = qs.order_by(order, "id")
        page = self.paginate_queryset(qs)
        return self.get_paginated_response(ReminderSerializer(page, many=True).data)

    @extend_schema(
        request=ReminderSerializer, responses={201: ReminderSerializer}, parameters=[IDEMPOTENCY_PARAM]
    )
    def post(self, request: Request) -> Response:
        ser = ReminderSerializer(data=request.data)
        ser.is_valid(raise_exception=True)
        device = device_from_request(request)

        def run() -> tuple[int, Any]:
            result = services.create_reminder(request.user, ser.validated_data, device=device)
            return status.HTTP_201_CREATED, services.snapshot(result.reminder)

        return _execute(request, run, 201, request.data)


class ReminderDetailView(GenericAPIView):
    serializer_class = ReminderSerializer

    @extend_schema(responses=ReminderSerializer)
    def get(self, request: Request, reminder_id: str) -> Response:
        return Response(ReminderSerializer(_owned_alive(request, reminder_id)).data)

    def _update(self, request: Request, reminder_id: str, *, partial: bool) -> Response:
        base = _parse_base_revision(request, required=True)
        instance = _owned_alive(request, reminder_id)
        body = _body_without_control(request)
        ser = ReminderSerializer(instance, data=body, partial=partial)
        ser.is_valid(raise_exception=True)
        device = device_from_request(request)

        def run() -> tuple[int, Any]:
            result = services.update_reminder(
                request.user, instance.pk, ser.validated_data, base_revision=base, device=device
            )
            return status.HTTP_200_OK, services.snapshot(result.reminder)

        return _execute(request, run, 200, {"body": body, "base": base})

    @extend_schema(
        request=ReminderSerializer,
        responses=ReminderSerializer,
        parameters=[IF_MATCH_PARAM, IDEMPOTENCY_PARAM],
    )
    def put(self, request: Request, reminder_id: str) -> Response:
        return self._update(request, reminder_id, partial=False)

    @extend_schema(
        request=ReminderSerializer,
        responses=ReminderSerializer,
        parameters=[IF_MATCH_PARAM, IDEMPOTENCY_PARAM],
    )
    def patch(self, request: Request, reminder_id: str) -> Response:
        return self._update(request, reminder_id, partial=True)

    @extend_schema(responses={204: None}, parameters=[IF_MATCH_PARAM, IDEMPOTENCY_PARAM])
    def delete(self, request: Request, reminder_id: str) -> Response:
        base = _parse_base_revision(request, required=False)
        get_object_or_404(Reminder.objects.for_owner(request.user), pk=reminder_id)
        device = device_from_request(request)

        def run() -> tuple[int, Any]:
            services.delete_reminder(request.user, reminder_id, base_revision=base, device=device)
            return status.HTTP_204_NO_CONTENT, None

        return _execute(request, run, 204, {"base": base})


class _CompletionView(GenericAPIView):
    serializer_class = ReminderSerializer
    target_state = True

    @extend_schema(request=None, responses=ReminderSerializer, parameters=[IF_MATCH_PARAM, IDEMPOTENCY_PARAM])
    def post(self, request: Request, reminder_id: str) -> Response:
        base = _parse_base_revision(request, required=False)
        instance = _owned_alive(request, reminder_id)
        device = device_from_request(request)

        def run() -> tuple[int, Any]:
            result = services.update_reminder(
                request.user,
                instance.pk,
                {"is_completed": self.target_state},
                base_revision=base,
                device=device,
            )
            return status.HTTP_200_OK, services.snapshot(result.reminder)

        return _execute(request, run, 200, {"base": base, "state": self.target_state})


class ReminderCompleteView(_CompletionView):
    target_state = True


class ReminderReopenView(_CompletionView):
    target_state = False


class ReminderSnoozeView(GenericAPIView):
    """Snooze a one-time reminder. Recurring series are snoozed per occurrence (see occurrence views)."""

    serializer_class = SnoozeSerializer

    @extend_schema(
        request=SnoozeSerializer, responses=ReminderSerializer, parameters=[IF_MATCH_PARAM, IDEMPOTENCY_PARAM]
    )
    def post(self, request: Request, reminder_id: str) -> Response:
        base = _parse_base_revision(request, required=False)
        instance = _owned_alive(request, reminder_id)
        if instance.recurrence:
            raise ApiError(
                "series_requires_occurrence",
                "Snooze one occurrence: POST /reminders/{id}/occurrences/{key}/snooze/.",
                status_code=400,
            )
        body = _body_without_control(request)
        ser = SnoozeSerializer(data=body)
        ser.is_valid(raise_exception=True)
        target = resolve_snooze(ser.validated_data, instance.timezone, timezone.now())
        device = device_from_request(request)

        def run() -> tuple[int, Any]:
            result = services.update_reminder(
                request.user, instance.pk, {"snoozed_until": target}, base_revision=base, device=device
            )
            return status.HTTP_200_OK, services.snapshot(result.reminder)

        return _execute(request, run, 200, {"body": body, "base": base})


class ReminderRescheduleView(GenericAPIView):
    """Move a reminder (or a whole series' start) to a new time; clears any snooze."""

    serializer_class = RescheduleSerializer

    @extend_schema(
        request=RescheduleSerializer,
        responses=ReminderSerializer,
        parameters=[IF_MATCH_PARAM, IDEMPOTENCY_PARAM],
    )
    def post(self, request: Request, reminder_id: str) -> Response:
        base = _parse_base_revision(request, required=True)
        instance = _owned_alive(request, reminder_id)
        body = _body_without_control(request)
        # Validate through the full reminder serializer so zone/all-day/recurrence rules all apply.
        RescheduleSerializer(data=body).is_valid(raise_exception=True)
        ser = ReminderSerializer(instance, data=body, partial=True)
        ser.is_valid(raise_exception=True)
        values = dict(ser.validated_data)
        values["snoozed_until"] = None
        device = device_from_request(request)

        def run() -> tuple[int, Any]:
            result = services.update_reminder(
                request.user, instance.pk, values, base_revision=base, device=device
            )
            return status.HTTP_200_OK, services.snapshot(result.reminder)

        return _execute(request, run, 200, {"body": body, "base": base})
