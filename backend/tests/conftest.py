import itertools
import os
import uuid
from dataclasses import dataclass
from datetime import UTC, datetime
from typing import Any

import pytest
from django.core.cache import cache
from rest_framework.test import APIClient

STRONG_PASSWORD = "correct-horse-battery-staple-91"
DUE = "2030-01-15T09:00:00+05:30"
_counter = itertools.count(1)


@pytest.fixture(autouse=True)
def _clear_cache():
    cache.clear()
    yield
    cache.clear()


def pytest_collection_modifyitems(config, items):
    if os.environ.get("TEST_DATABASE_URL", "").startswith(("postgres", "postgresql")):
        return
    skip = pytest.mark.skip(reason="needs PostgreSQL: set TEST_DATABASE_URL")
    for item in items:
        if "pg" in item.keywords:
            item.add_marker(skip)


@dataclass
class Actor:
    """One logged-in client: a user on one registered device."""

    client: APIClient
    user_id: str
    device_id: str
    email: str
    access: str
    refresh: str

    def push(self, ops: list[dict[str, Any]], expect: int = 200) -> dict[str, Any]:
        r = self.client.post("/api/v1/sync/push/", {"device_id": self.device_id, "operations": ops})
        assert r.status_code == expect, r.content
        return r.json()

    def pull(self, cursor: int = 0, limit: int = 100, expect: int = 200) -> dict[str, Any]:
        r = self.client.get(
            "/api/v1/sync/pull/", {"cursor": cursor, "limit": limit, "device_id": self.device_id}
        )
        assert r.status_code == expect, r.content
        return r.json()

    def pull_all(self, cursor: int = 0, limit: int = 100) -> tuple[list[dict[str, Any]], int]:
        changes: list[dict[str, Any]] = []
        while True:
            page = self.pull(cursor, limit)
            changes += page["changes"]
            cursor = page["next_cursor"]
            if not page["has_more"]:
                return changes, cursor


def make_op(
    type_: str, entity_id: Any, data: dict | None = None, base: int | None = None, **over: Any
) -> dict:
    op: dict[str, Any] = {
        "op_id": str(uuid.uuid4()),
        "idempotency_key": str(uuid.uuid4()),
        "entity_type": "reminder",
        "entity_id": str(entity_id),
        "type": type_,
    }
    if base is not None:
        op["base_revision"] = base
    if data is not None:
        op["data"] = data
    op.update(over)
    return op


def create_data(title: str = "Pay rent", **over: Any) -> dict[str, Any]:
    return {"title": title, "due_at": DUE, "timezone": "Asia/Kolkata", **over}


def _actor(client: APIClient, body: dict, email: str, user_id: str | None = None) -> Actor:
    client.credentials(HTTP_AUTHORIZATION=f"Bearer {body['access']}")
    return Actor(
        client, user_id or body["user"]["id"], body["device"]["id"], email, body["access"], body["refresh"]
    )


@pytest.fixture
def register():
    """register(email=None, device_name="Phone", platform="android") -> Actor for a new user."""

    def _register(email: str | None = None, device_name: str = "Phone", platform: str = "android") -> Actor:
        email = email or f"user{next(_counter)}@example.com"
        client = APIClient()
        r = client.post(
            "/api/v1/auth/register/",
            {"email": email, "password": STRONG_PASSWORD, "device_name": device_name, "platform": platform},
        )
        assert r.status_code == 201, r.content
        return _actor(client, r.json(), email)

    return _register


@pytest.fixture
def add_device():
    """add_device(actor, name="Laptop", platform="windows") -> Actor: same user, new device."""

    def _add(actor: Actor, device_name: str = "Laptop", platform: str = "windows") -> Actor:
        client = APIClient()
        r = client.post(
            "/api/v1/auth/login/",
            {
                "email": actor.email,
                "password": STRONG_PASSWORD,
                "device_name": device_name,
                "platform": platform,
            },
        )
        assert r.status_code == 200, r.content
        return _actor(client, r.json(), actor.email, actor.user_id)

    return _add


@pytest.fixture
def alice(register):
    return register("alice@example.com")


@pytest.fixture
def bob(register):
    return register("bob@example.com")


@pytest.fixture
def alice_laptop(alice, add_device):
    return add_device(alice)


NOW = datetime(2030, 1, 20, 12, 0, tzinfo=UTC)  # a Sunday; 17:30 in Asia/Kolkata


@pytest.fixture
def frozen_now(monkeypatch):
    """Freeze django.utils.timezone.now (used by services, views and auto timestamps)."""
    from django.utils import timezone

    current = {"now": NOW}
    monkeypatch.setattr(timezone, "now", lambda: current["now"])
    return current


def okey(day: int, hour: int = 9, month: int = 1) -> str:
    """URL-friendly occurrence key for a January 2030 local start."""
    return f"2030{month:02d}{day:02d}T{hour:02d}0000"


def make_series(actor, rrule="FREQ=DAILY", start="2030-01-18T09:00:00+05:30", tz="Asia/Kolkata", **extra):
    body = {
        "title": "Series",
        "due_at": start,
        "timezone": tz,
        "recurrence": {"rrule": rrule, **({"exdates": extra.pop("exdates")} if "exdates" in extra else {})},
        **extra,
    }
    r = actor.client.post("/api/v1/reminders/", body)
    assert r.status_code == 201, r.content
    return r.json()
