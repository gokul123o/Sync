import pytest
from django.core import mail
from rest_framework.test import APIClient
from rest_framework.throttling import SimpleRateThrottle

from tests.conftest import STRONG_PASSWORD

pytestmark = pytest.mark.django_db


def test_register_login_me(register):
    a = register("new@example.com")
    r = a.client.get("/api/v1/auth/me/")
    assert r.status_code == 200
    assert r.json()["email"] == "new@example.com"
    assert "password" not in r.json()


def test_register_rejects_weak_and_duplicate(register):
    c = APIClient()
    r = c.post("/api/v1/auth/register/", {"email": "x@example.com", "password": "12345678"})
    assert r.status_code == 400
    assert r.json()["error"]["code"] == "validation_error"
    assert "password" in r.json()["error"]["details"]
    register("dup@example.com")
    r = c.post("/api/v1/auth/register/", {"email": "DUP@example.com", "password": STRONG_PASSWORD})
    assert r.status_code == 400


def test_password_similar_to_email_rejected():
    r = APIClient().post(
        "/api/v1/auth/register/", {"email": "johnsmith@example.com", "password": "johnsmith123"}
    )
    assert r.status_code == 400


def test_login_bad_credentials_generic():
    r = APIClient().post(
        "/api/v1/auth/login/", {"email": "nobody@example.com", "password": "whatever-123456"}
    )
    assert r.status_code == 400
    assert r.json()["error"]["code"] == "validation_error"


def test_unauthenticated_requests_rejected():
    c = APIClient()
    for url in ["/api/v1/auth/me/", "/api/v1/reminders/", "/api/v1/devices/", "/api/v1/sync/pull/"]:
        assert c.get(url).status_code == 401, url


def test_refresh_rotation_and_reuse_detection(alice):
    c = APIClient()
    r = c.post("/api/v1/auth/token/refresh/", {"refresh": alice.refresh})
    assert r.status_code == 200
    new_refresh = r.json()["refresh"]
    assert new_refresh != alice.refresh
    # Old refresh token is blacklisted after rotation.
    assert c.post("/api/v1/auth/token/refresh/", {"refresh": alice.refresh}).status_code == 401
    assert c.post("/api/v1/auth/token/refresh/", {"refresh": new_refresh}).status_code == 200


def test_rotated_access_token_keeps_device_binding(alice):
    r = APIClient().post("/api/v1/auth/token/refresh/", {"refresh": alice.refresh})
    c = APIClient()
    c.credentials(HTTP_AUTHORIZATION=f"Bearer {r.json()['access']}")
    alice.client.delete(f"/api/v1/devices/{alice.device_id}/")
    assert c.get("/api/v1/auth/me/").status_code == 401


def test_logout_revokes_refresh(alice):
    r = alice.client.post("/api/v1/auth/logout/", {"refresh": alice.refresh})
    assert r.status_code == 204
    assert APIClient().post("/api/v1/auth/token/refresh/", {"refresh": alice.refresh}).status_code == 401


def test_logout_other_users_token_forbidden(alice, bob):
    r = alice.client.post("/api/v1/auth/logout/", {"refresh": bob.refresh})
    assert r.status_code == 403
    assert APIClient().post("/api/v1/auth/token/refresh/", {"refresh": bob.refresh}).status_code == 200


def test_garbage_token_rejected():
    c = APIClient()
    c.credentials(HTTP_AUTHORIZATION="Bearer not.a.token")
    assert c.get("/api/v1/auth/me/").status_code == 401


def test_password_reset_flow_and_session_revocation(alice):
    c = APIClient()
    assert c.post("/api/v1/auth/password/reset/", {"email": "ghost@example.com"}).status_code == 202
    assert len(mail.outbox) == 0  # no enumeration, no mail
    assert c.post("/api/v1/auth/password/reset/", {"email": alice.email}).status_code == 202
    assert len(mail.outbox) == 1
    link = [ln for ln in mail.outbox[0].body.splitlines() if "uid=" in ln][0]
    uid = link.split("uid=")[1].split("&")[0]
    token = link.split("token=")[1]
    new = "another-very-long-passphrase-77"
    url = "/api/v1/auth/password/reset/confirm/"
    assert c.post(url, {"uid": uid, "token": "bad", "new_password": new}).status_code == 400
    assert c.post(url, {"uid": uid, "token": token, "new_password": new}).status_code == 204
    assert c.post("/api/v1/auth/login/", {"email": alice.email, "password": new}).status_code == 200
    # Existing sessions died with the password change.
    assert c.post("/api/v1/auth/token/refresh/", {"refresh": alice.refresh}).status_code == 401
    # Token is single use.
    assert c.post(url, {"uid": uid, "token": token, "new_password": new + "x"}).status_code == 400


def test_change_password(alice):
    url = "/api/v1/auth/password/change/"
    new = "zzz-brand-new-passphrase-1"
    assert alice.client.post(url, {"current_password": "wrong", "new_password": new}).status_code == 400
    assert (
        alice.client.post(url, {"current_password": STRONG_PASSWORD, "new_password": new}).status_code == 204
    )


def test_auth_rate_limit(monkeypatch):
    monkeypatch.setitem(SimpleRateThrottle.THROTTLE_RATES, "auth", "3/min")
    c = APIClient()
    body = {"email": "a@example.com", "password": "x" * 12}
    codes = [c.post("/api/v1/auth/login/", body).status_code for _ in range(5)]
    assert codes[:3] == [400, 400, 400]
    assert codes[3] == 429
    assert c.post("/api/v1/auth/login/", body).json()["error"]["code"] == "throttled"
