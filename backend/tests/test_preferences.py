import pytest

pytestmark = pytest.mark.django_db


def test_preferences_defaults_update_and_isolation(alice, bob):
    assert alice.client.get("/api/v1/preferences/").json()["timezone"] == "UTC"
    r = alice.client.patch("/api/v1/preferences/", {"timezone": "Asia/Kolkata", "week_starts_on": 6})
    assert r.status_code == 200 and r.json()["timezone"] == "Asia/Kolkata"
    assert bob.client.get("/api/v1/preferences/").json()["timezone"] == "UTC"


def test_preferences_validation(alice):
    assert alice.client.patch("/api/v1/preferences/", {"timezone": "Mars/Base"}).status_code == 400
    assert alice.client.patch("/api/v1/preferences/", {"week_starts_on": 9}).status_code == 400
