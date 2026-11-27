import logging
from typing import Any

from asgiref.sync import async_to_sync
from channels.layers import get_channel_layer
from django.conf import settings
from django.db import connection
from django.db.migrations.executor import MigrationExecutor
from django.http import JsonResponse
from drf_spectacular.utils import extend_schema, inline_serializer
from rest_framework import serializers
from rest_framework.permissions import IsAdminUser
from rest_framework.request import Request
from rest_framework.response import Response
from rest_framework.views import APIView

logger = logging.getLogger(__name__)


def live(request: Any) -> JsonResponse:
    """Process is up. No dependencies touched."""
    return JsonResponse({"status": "ok"})


def _check_db() -> bool:
    try:
        with connection.cursor() as cur:
            cur.execute("SELECT 1")
        return True
    except Exception:  # noqa: BLE001
        logger.exception("health_db_failed")
        return False


def _check_channel_layer() -> bool:
    layer = get_channel_layer()
    if layer is None:
        return False
    try:
        async_to_sync(layer.group_add)("health.probe", "health.probe.channel")
        async_to_sync(layer.group_discard)("health.probe", "health.probe.channel")
        return True
    except Exception:  # noqa: BLE001
        logger.exception("health_channel_layer_failed")
        return False


def ready(request: Any) -> JsonResponse:
    """Dependencies reachable. 503 lets orchestrators withhold traffic."""
    checks = {"database": _check_db(), "channel_layer": _check_channel_layer()}
    ok = all(checks.values())
    return JsonResponse(
        {"status": "ok" if ok else "unavailable", "checks": checks}, status=200 if ok else 503
    )


class DiagnosticsView(APIView):
    """Staff-only operational detail. No user content."""

    permission_classes = [IsAdminUser]

    @extend_schema(
        responses=inline_serializer("Diagnostics", {"pending_migrations": serializers.IntegerField()})
    )
    def get(self, request: Request) -> Response:
        executor = MigrationExecutor(connection)
        pending = len(executor.migration_plan(executor.loader.graph.leaf_nodes()))
        layer = settings.CHANNEL_LAYERS["default"]["BACKEND"]
        return Response(
            {
                "database_vendor": connection.vendor,
                "pending_migrations": pending,
                "channel_layer": layer,
                "debug": settings.DEBUG,
                "sync": {
                    "tombstone_retention_days": settings.SYNC_TOMBSTONE_RETENTION_DAYS,
                    "device_stale_days": settings.SYNC_DEVICE_STALE_DAYS,
                },
            }
        )
