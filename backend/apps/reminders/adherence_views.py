from typing import Any

from drf_spectacular.utils import extend_schema
from rest_framework import serializers
from rest_framework.generics import GenericAPIView
from rest_framework.pagination import LimitOffsetPagination
from rest_framework.request import Request
from rest_framework.response import Response

from .adherence import AdherenceSerializer, effective_status
from .models import AdherenceEvent, AdherenceStatus


class AdherencePagination(LimitOffsetPagination):
    default_limit = 50
    max_limit = 200


class HistoryQuerySerializer(serializers.Serializer):
    medication_id = serializers.UUIDField(required=False)
    status = serializers.ChoiceField(choices=AdherenceStatus.choices, required=False)
    from_ = serializers.DateTimeField(required=False)
    to = serializers.DateTimeField(required=False)

    def to_internal_value(self, data: Any) -> dict[str, Any]:
        data = {("from_" if k == "from" else k): v for k, v in data.items()}
        return super().to_internal_value(data)


class AdherenceListView(GenericAPIView):
    """Read-only history, newest dose first. Events are created only through sync push (entity_type
    `adherence`), so there is exactly one write path with one idempotency story."""

    serializer_class = AdherenceSerializer
    pagination_class = AdherencePagination

    @extend_schema(parameters=[HistoryQuerySerializer], responses=AdherenceSerializer(many=True))
    def get(self, request: Request) -> Response:
        q = HistoryQuerySerializer(data=request.query_params)
        q.is_valid(raise_exception=True)
        f = q.validated_data
        qs = AdherenceEvent.objects.filter(owner=request.user)
        if "medication_id" in f:
            qs = qs.filter(medication_id=f["medication_id"])
        if "status" in f:
            qs = qs.filter(status=f["status"])
        if "from_" in f:
            qs = qs.filter(scheduled_at__gte=f["from_"])
        if "to" in f:
            qs = qs.filter(scheduled_at__lt=f["to"])
        qs = qs.order_by("-scheduled_at", "-occurred_at", "id")
        page = self.paginate_queryset(qs)
        return self.get_paginated_response(AdherenceSerializer(page, many=True).data)


class AdherenceDosesView(GenericAPIView):
    """One row per dose with its effective status (latest Taken/Skipped, else Missed, else Snoozed)."""

    serializer_class = AdherenceSerializer
    pagination_class = AdherencePagination

    @extend_schema(parameters=[HistoryQuerySerializer], responses={200: dict})
    def get(self, request: Request) -> Response:
        q = HistoryQuerySerializer(data=request.query_params)
        q.is_valid(raise_exception=True)
        f = q.validated_data
        qs = AdherenceEvent.objects.filter(owner=request.user)
        if "medication_id" in f:
            qs = qs.filter(medication_id=f["medication_id"])
        if "from_" in f:
            qs = qs.filter(scheduled_at__gte=f["from_"])
        if "to" in f:
            qs = qs.filter(scheduled_at__lt=f["to"])
        # Paginate over doses (distinct occurrences), then load only those doses' events.
        dose_keys = list(qs.order_by("-scheduled_at").values_list("occurrence_id", flat=True).distinct())
        page_ids = self.paginate_queryset(dose_keys)
        events = list(AdherenceEvent.objects.filter(owner=request.user, occurrence_id__in=page_ids))
        by_dose: dict[Any, list[AdherenceEvent]] = {}
        for e in events:
            by_dose.setdefault(e.occurrence_id, []).append(e)
        rows = []
        for occ in page_ids:
            evs = by_dose.get(occ, [])
            first = evs[0]
            rows.append(
                {
                    "occurrence_id": str(occ),
                    "medication_id": str(first.medication_id),
                    "medication_name": first.medication_name,
                    "scheduled_at": first.scheduled_at.isoformat().replace("+00:00", "Z"),
                    "status": effective_status(evs),
                    "events": AdherenceSerializer(
                        sorted(evs, key=lambda e: (e.occurred_at, e.created_at)), many=True
                    ).data,
                }
            )
        return self.get_paginated_response(rows)
