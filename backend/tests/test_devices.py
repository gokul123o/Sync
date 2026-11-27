import pytest
from rest_framework.test import APIClient

from tests.conftest import STRONG_PASSWORD

pytestmark = pytest.mark.django_db


def test_register_and_list_devices(alice):
    r = alice.client.post("/api/v1/devices/", {"name": "Tablet", "platform": "android"})
    assert r.status_code == 201
    listing = alice.client.get("/api/v1/devices/").json()
    assert {d["name"] for d in listing} == {"Phone", "Tablet"}
    assert "fingerprint" not in r.json()


def test_invalid_device_payload(alice):
    assert alice.client.post("/api/v1/devices/", {"name": "", "platform": "android"}).status_code == 400
    assert alice.client.post("/api/v1/devices/", {"name": "x", "platform": "toaster"}).status_code == 400


def test_devices_isolated_between_users(alice, bob):
    assert {d["id"] for d in bob.client.get("/api/v1/devices/").json()} == {bob.device_id}
    assert bob.client.get(f"/api/v1/devices/{alice.device_id}/").status_code == 404
    assert bob.client.delete(f"/api/v1/devices/{alice.device_id}/").status_code == 404
    assert alice.client.get("/api/v1/devices/").json()[0]["revoked_at"] is None


def test_revoke_device_kills_its_tokens_only(alice, alice_laptop):
    r = alice.client.delete(f"/api/v1/devices/{alice_laptop.device_id}/")
    assert r.status_code == 204
    assert alice_laptop.client.get("/api/v1/auth/me/").status_code == 401
    assert (
        APIClient().post("/api/v1/auth/token/refresh/", {"refresh": alice_laptop.refresh}).status_code == 401
    )
    assert alice.client.get("/api/v1/auth/me/").status_code == 200  # other device unaffected
    listing = alice.client.get("/api/v1/devices/").json()
    revoked = next(d for d in listing if d["id"] == alice_laptop.device_id)
    assert revoked["revoked_at"] and revoked["is_active"] is False


def test_revoked_device_cannot_sync_or_relogin(alice, alice_laptop):
    alice.client.delete(f"/api/v1/devices/{alice_laptop.device_id}/")
    r = alice.client.get("/api/v1/sync/pull/", {"device_id": alice_laptop.device_id})
    assert r.status_code == 403 and r.json()["error"]["code"] == "device_revoked"
    r = APIClient().post(
        "/api/v1/auth/login/",
        {"email": alice.email, "password": STRONG_PASSWORD, "device_id": alice_laptop.device_id},
    )
    assert r.status_code == 403


def test_device_limit(alice, settings):
    settings.MAX_ACTIVE_DEVICES_PER_USER = 2
    assert alice.client.post("/api/v1/devices/", {"name": "B", "platform": "other"}).status_code == 201
    r = alice.client.post("/api/v1/devices/", {"name": "C", "platform": "other"})
    assert r.status_code == 409 and r.json()["error"]["code"] == "device_limit_reached"


def test_cannot_login_with_someone_elses_device(alice, bob):
    r = APIClient().post(
        "/api/v1/auth/login/", {"email": bob.email, "password": STRONG_PASSWORD, "device_id": alice.device_id}
    )
    assert r.status_code == 404
