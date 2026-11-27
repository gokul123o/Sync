import pytest
from rest_framework.test import APIClient

pytestmark = pytest.mark.django_db


def test_live_and_ready():
    c = APIClient()
    assert c.get("/health/live/").json() == {"status": "ok"}
    r = c.get("/health/ready/")
    assert r.status_code == 200
    assert r.json()["checks"] == {"database": True, "channel_layer": True}


def test_ready_reports_unavailable(monkeypatch):
    from apps.health import views

    monkeypatch.setattr(views, "_check_db", lambda: False)
    assert APIClient().get("/health/ready/").status_code == 503


def test_diagnostics_staff_only(alice):
    from apps.accounts.models import User

    assert alice.client.get("/api/v1/diagnostics/").status_code == 403
    User.objects.filter(pk=alice.user_id).update(is_staff=True)
    r = alice.client.get("/api/v1/diagnostics/")
    assert r.status_code == 200 and r.json()["pending_migrations"] == 0


def test_openapi_schema_generates():
    assert APIClient().get("/api/schema/").status_code == 200
