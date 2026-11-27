from datetime import timedelta
from typing import Any
from zoneinfo import ZoneInfo, ZoneInfoNotFoundError

from django.shortcuts import get_object_or_404
from django.utils import timezone
from drf_spectacular.utils import extend_schema
from rest_framework import serializers, status
from rest_framework.generics import GenericAPIView
from rest_framework.request import Request
from rest_framework.response import Response

from apps.common.exceptions import ApiError
from apps.devices.services import device_from_request
from apps.preferences.models import UserPreferences

from . import occurrence_services as occ_services
from . import occurrences
from .models import OccurrenceOverride, Reminder
from .serializers import StrictDateTimeField
from .snooze import SnoozeSerializer, resolve_snooze
from .views import (
    IDEMPOTENCY_PARAM,
    IF_MATCH_PARAM,
    ReminderPagination,
    _body_without_control,
    _execute,
    _parse_base_revision,
)

MAX_WINDOW = timedelta(days=occurrences.MAX_WINDOW_DAYS)
VIEWS = ["window", "upcoming", "overdue", "completed", "today", "tomorrow", "next"]


class OccurrenceSerializer(serializers.Serializer):
    """Canonical occurrence representation (feed, detail, mutations, sync snapshot)."""

    occurrence_id = serializers.UUIDField()
    series_id = serializers.UUIDField(allow_null=True)
    reminder_id = serializers.UUIDField()
    recurring = serializers.BooleanField()
    original_start = serializers.CharField(help_text="Series-local start YYYY-MM-DDTHH:MM:SS (identity key)")
    timezone = serializers.CharField()
    all_day = serializers.BooleanField()
    scheduled_at = serializers.DateTimeField()
    original_scheduled_at = serializers.DateTimeField()
    effective_at = serializers.DateTimeField(help_text="snoozed_until if snoozed, else scheduled_at")
    snoozed_until = serializers.DateTimeField(allow_null=True)
    is_snoozed = serializers.BooleanField()
    is_overridden = serializers.BooleanField()
    status = serializers.ChoiceField(choices=["active", "completed", "skipped"])
    completed_at = serializers.DateTimeField(allow_null=True)
    overdue_at = serializers.DateTimeField(help_text="Instant after which an active occurrence is overdue")
    is_overdue = serializers.BooleanField()
    title = serializers.CharField()
    description = serializers.CharField(allow_blank=True)
    category = serializers.CharField(allow_blank=True)
    priority = serializers.IntegerField()
    override_revision = serializers.IntegerField(help_text="0 if the occurrence has no override row yet")
    series_revision = serializers.IntegerField()


class FeedQuerySerializer(serializers.Serializer):
    view = serializers.ChoiceField(choices=VIEWS, default="window")
    from_ = StrictDateTimeField(required=False)
    to = StrictDateTimeField(required=False)
    days = serializers.IntegerField(min_value=1, max_value=90, default=7)
    lookback_days = serializers.IntegerField(min_value=1, max_value=occurrences.MAX_WINDOW_DAYS, default=30)
    tz = serializers.CharField(required=False, max_length=64)
    status = serializers.ChoiceField(choices=["active", "completed", "skipped"], required=False)
    category = serializers.CharField(required=False, max_length=50)
    priority = serializers.IntegerField(required=False, min_value=0, max_value=3)

    def to_internal_value(self, data: Any) -> Any:
        data = data.copy()
        if "from" in data:
            data["from_"] = data.pop("from")[0] if hasattr(data, "getlist") else data.pop("from")
        return super().to_internal_value(data)


def _user_zone(request: Request, override: str | None) -> ZoneInfo:
    name = override or (
        UserPreferences.objects.filter(user=request.user).values_list("timezone", flat=True).first() or "UTC"
    )
    try:
        return ZoneInfo(name)
    except (ZoneInfoNotFoundError, ValueError, OSError):
        raise ApiError(
            "invalid_timezone", "Unknown IANA time-zone identifier.", details={"tz": name}
        ) from None


class OccurrenceFeedView(GenericAPIView):
    """Deterministic, bounded occurrence feed. Also serves upcoming/overdue/completed/today/tomorrow/next."""

    serializer_class = FeedQuerySerializer
    pagination_class = ReminderPagination

    @extend_schema(
        operation_id="occurrences_feed",
        parameters=[FeedQuerySerializer],
        responses=OccurrenceSerializer(many=True),
    )
    def get(self, request: Request, reminder_id: str | None = None) -> Response:
        q = FeedQuerySerializer(data=request.query_params)
        q.is_valid(raise_exception=True)
        f = q.validated_data
        user, now = request.user, timezone.now()
        tz = _user_zone(request, f.get("tz"))
        series_id = None
        if reminder_id is not None:
            series_id = get_object_or_404(Reminder.objects.for_owner(user).alive(), pk=reminder_id).pk
        view = f["view"]
        category = f.get("category")

        if view == "completed":
            items = occurrences.completed(user, category=category)
            if series_id is not None:
                items = [o for o in items if o["reminder_id"] == str(series_id)]
        else:
            if view == "window":
                if "from_" not in f or "to" not in f:
                    raise ApiError(
                        "validation_error",
                        "'from' and 'to' are required for view=window.",
                        details={"from": ["Required."]},
                    )
                ws, we = f["from_"], f["to"]
                if we <= ws or we - ws > MAX_WINDOW:
                    raise ApiError(
                        "invalid_window",
                        f"'to' must be after 'from' and at most {MAX_WINDOW.days} days later.",
                    )
            elif view in ("today", "tomorrow"):
                day = now.astimezone(tz).date() + timedelta(days=1 if view == "tomorrow" else 0)
                ws, we = occurrences.local_day_window(day, tz)
            elif view == "upcoming":
                ws, we = now, now + timedelta(days=f["days"])
            elif view == "next":
                ws, we = now, now + timedelta(days=1830)
            else:  # overdue
                ws, we = now - timedelta(days=f["lookback_days"]), now
            items = occurrences.feed(
                user,
                ws,
                we,
                now=now,
                series_id=series_id,
                category=category,
                one_time_unbounded_start=view == "overdue",
            )
            now_iso = occurrences._iso(now)
            if view == "overdue":
                items = [o for o in items if o["is_overdue"]]
            elif view in ("upcoming", "next"):
                end_iso = occurrences._iso(we)
                items = [
                    o
                    for o in items
                    if o["status"] == "active" and now_iso <= o["effective_at"] < end_iso  # type: ignore[operator]
                ]
                if view == "next":
                    items = items[:1]
        if "status" in f:
            items = [o for o in items if o["status"] == f["status"]]
        if "priority" in f:
            items = [o for o in items if o["priority"] == f["priority"]]
        page = self.paginate_queryset(items)
        return self.get_paginated_response(page)


class SeriesOccurrenceFeedView(OccurrenceFeedView):
    @extend_schema(
        operation_id="series_occurrences_feed",
        parameters=[FeedQuerySerializer],
        responses=OccurrenceSerializer(many=True),
    )
    def get(self, request: Request, reminder_id: str | None = None) -> Response:
        return super().get(request, reminder_id)


class _OccurrenceBase(GenericAPIView):
    serializer_class = OccurrenceSerializer

    def _series(self, request: Request, reminder_id: str) -> Reminder:
        return get_object_or_404(Reminder.objects.for_owner(request.user).alive(), pk=reminder_id)

    def _snapshot(self, series: Reminder, local: Any) -> dict[str, Any]:
        occurrences.assert_is_occurrence(series, local)
        ov = OccurrenceOverride.objects.filter(pk=occurrences.occurrence_id(series.pk, local)).first()
        return (
            occurrences.snapshot_override(ov, series) if ov else occurrences.virtual_snapshot(series, local)
        )

    def _mutate(
        self,
        request: Request,
        reminder_id: str,
        key: str,
        values: dict[str, Any],
        base: int | None,
        payload: Any,
    ) -> Response:
        series = self._series(request, reminder_id)
        local = occurrences.parse_key(key)
        occurrences.assert_is_occurrence(series, local)  # 404 for foreign/non-occurrence before any write
        device = device_from_request(request)

        def run() -> tuple[int, Any]:
            result = occ_services.update_occurrence(
                request.user, series.pk, local, values, base_revision=base, device=device
            )
            return status.HTTP_200_OK, result.snapshot()

        return _execute(request, run, 200, {"values": payload, "base": base, "key": key})


class OccurrenceDetailView(_OccurrenceBase):
    @extend_schema(operation_id="occurrence_retrieve", responses=OccurrenceSerializer)
    def get(self, request: Request, reminder_id: str, key: str) -> Response:
        series = self._series(request, reminder_id)
        return Response(self._snapshot(series, occurrences.parse_key(key)))

    @extend_schema(
        request=occ_services.OccurrenceDataSerializer, parameters=[IF_MATCH_PARAM, IDEMPOTENCY_PARAM]
    )
    def patch(self, request: Request, reminder_id: str, key: str) -> Response:
        """Edit only this occurrence. Use If-Match: <override_revision> (0 if no override exists)."""
        base = _parse_base_revision(request, required=True, allow_zero=True)
        body = _body_without_control(request)
        values = occ_services.validate_occurrence_data(body)
        return self._mutate(request, reminder_id, key, values, base, body)

    @extend_schema(parameters=[IF_MATCH_PARAM, IDEMPOTENCY_PARAM])
    def delete(self, request: Request, reminder_id: str, key: str) -> Response:
        """Reset this occurrence to the series defaults (un-skip, un-complete, drop edits/snooze)."""
        base = _parse_base_revision(request, required=False, allow_zero=True)
        return self._mutate(request, reminder_id, key, dict(occ_services.DEFAULTS), base, "reset")


class _ActionView(_OccurrenceBase):
    values: dict[str, Any] = {}

    @extend_schema(request=None, parameters=[IF_MATCH_PARAM, IDEMPOTENCY_PARAM])
    def post(self, request: Request, reminder_id: str, key: str) -> Response:
        base = _parse_base_revision(request, required=False, allow_zero=True)
        return self._mutate(request, reminder_id, key, dict(self.values), base, self.values)


class OccurrenceCompleteView(_ActionView):
    values = {"status": "completed"}


class OccurrenceSkipView(_ActionView):
    values = {"status": "skipped"}


class OccurrenceReopenView(_ActionView):
    """Back to active (from completed or skipped). Keeps per-occurrence edits."""

    values = {"status": "active"}


class OccurrenceSnoozeView(_OccurrenceBase):
    serializer_class = SnoozeSerializer

    @extend_schema(request=SnoozeSerializer, parameters=[IF_MATCH_PARAM, IDEMPOTENCY_PARAM])
    def post(self, request: Request, reminder_id: str, key: str) -> Response:
        base = _parse_base_revision(request, required=False, allow_zero=True)
        series = self._series(request, reminder_id)
        body = _body_without_control(request)
        ser = SnoozeSerializer(data=body)
        ser.is_valid(raise_exception=True)
        target = resolve_snooze(ser.validated_data, series.timezone, timezone.now())
        return self._mutate(request, reminder_id, key, {"snoozed_until": target}, base, body)
