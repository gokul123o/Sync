import json

import pytest
from asgiref.sync import sync_to_async
from channels.routing import URLRouter
from channels.testing import WebsocketCommunicator

from apps.accounts.models import User
from apps.devices import services as device_services
from apps.reminders.services import create_reminder, delete_reminder
from apps.sync.middleware import JWTAuthMiddleware
from apps.sync.routing import websocket_urlpatterns
from tests.conftest import STRONG_PASSWORD, create_data

pytestmark = [pytest.mark.django_db(transaction=True)]

APP = JWTAuthMiddleware(URLRouter(websocket_urlpatterns))


def _data():
    from rest_framework.fields import DateTimeField

    return {
        "title": "Top secret title",
        "description": "Top secret body",
        "due_at": DateTimeField().to_internal_value(create_data()["due_at"]),
        "timezone": "UTC",
    }


@sync_to_async
def _make_user(email, device=True):
    from apps.accounts.services import issue_tokens

    user = User.objects.create_user(email, STRONG_PASSWORD)
    dev = device_services.register_device(user, name="Phone", platform="android") if device else None
    return user, dev, issue_tokens(user, dev)["access"]


def _communicator(token=None, *, header=True, subprotocols=None):
    headers = [(b"authorization", f"Bearer {token}".encode())] if token and header else []
    return WebsocketCommunicator(APP, "/ws/sync/", headers=headers, subprotocols=subprotocols)


async def test_unauthenticated_connection_rejected():
    comm = _communicator()
    connected, code = await comm.connect()
    assert not connected


async def test_garbage_token_rejected():
    comm = _communicator("not.a.jwt")
    connected, _ = await comm.connect()
    assert not connected


async def test_token_in_query_string_is_not_accepted():
    _, _, token = await _make_user("q@example.com")
    comm = WebsocketCommunicator(APP, f"/ws/sync/?token={token}")
    connected, _ = await comm.connect()
    assert not connected


async def test_authenticated_header_connect_gets_hello_and_pong():
    _, _, token = await _make_user("h@example.com")
    comm = _communicator(token)
    connected, _ = await comm.connect()
    assert connected
    assert await comm.receive_json_from() == {"type": "hello", "cursor": 0}
    await comm.send_json_to({"type": "ping"})
    assert await comm.receive_json_from() == {"type": "pong"}
    await comm.disconnect()


async def test_subprotocol_token_connect():
    _, _, token = await _make_user("sp@example.com")
    comm = _communicator(token, header=False, subprotocols=["bearer", token])
    connected, subprotocol = await comm.connect()
    assert connected and subprotocol == "bearer"
    await comm.disconnect()


async def test_receives_changes_available_with_no_content():
    user, dev, token = await _make_user("n@example.com")
    comm = _communicator(token)
    await comm.connect()
    await comm.receive_json_from()  # hello
    await sync_to_async(create_reminder)(user, _data(), device=dev)
    msg = await comm.receive_json_from()
    assert msg == {"type": "changes_available", "cursor": 1}
    assert "secret" not in json.dumps(msg)
    await sync_to_async(delete_reminder)(user, (await sync_to_async(lambda: user.reminders.get().pk)()))
    assert (await comm.receive_json_from())["cursor"] == 2
    await comm.disconnect()


async def test_user_cannot_receive_other_users_events():
    alice, _, alice_token = await _make_user("a@example.com")
    _, _, bob_token = await _make_user("b@example.com")
    bob_ws = _communicator(bob_token)
    alice_ws = _communicator(alice_token)
    await bob_ws.connect()
    await alice_ws.connect()
    await bob_ws.receive_json_from()
    await alice_ws.receive_json_from()
    await sync_to_async(create_reminder)(alice, _data())
    assert (await alice_ws.receive_json_from())["type"] == "changes_available"
    assert await bob_ws.receive_nothing(timeout=0.3)
    await bob_ws.disconnect()
    await alice_ws.disconnect()


async def test_client_cannot_choose_channel_via_messages_or_path():
    alice, _, _ = await _make_user("victim@example.com")
    _, _, mallory_token = await _make_user("mallory@example.com")
    ws = _communicator(mallory_token)
    await ws.connect()
    await ws.receive_json_from()
    # Inbound frames that try to join/subscribe are ignored.
    await ws.send_json_to({"type": "subscribe", "group": f"user.{str(alice.pk).replace('-', '')}"})
    await sync_to_async(create_reminder)(alice, _data())
    assert await ws.receive_nothing(timeout=0.3)
    await ws.disconnect()
    # Path parameters cannot select a user either: only /ws/sync/ is routed.
    other = WebsocketCommunicator(
        APP, f"/ws/sync/{alice.pk}/", headers=[(b"authorization", f"Bearer {mallory_token}".encode())]
    )
    with pytest.raises(ValueError):
        await other.connect()


async def test_revoked_device_token_rejected_and_live_socket_closed():
    user, dev, token = await _make_user("r@example.com")
    ws = _communicator(token)
    await ws.connect()
    await ws.receive_json_from()
    await sync_to_async(device_services.revoke_device)(dev)
    assert await ws.receive_json_from() == {"type": "device_revoked", "device_id": str(dev.pk)}
    out = await ws.receive_output()
    assert out["type"] == "websocket.close" and out["code"] == 4403
    again = _communicator(token)
    connected, _ = await again.connect()
    assert not connected


async def test_expired_token_closes_socket(monkeypatch):
    import time

    from apps.sync import middleware

    user, dev, token = await _make_user("e@example.com")
    original = middleware.authenticate_token

    async def short_lived(raw):
        auth = await original(raw)
        return (auth[0], auth[1], int(time.time()) + 1) if auth else None

    monkeypatch.setattr(middleware, "authenticate_token", short_lived)
    ws = _communicator(token)
    await ws.connect()
    await ws.receive_json_from()
    assert await ws.receive_json_from(timeout=3) == {"type": "auth_expired"}
    out = await ws.receive_output()
    assert out["code"] == 4401


async def test_reconnect_after_missed_events_recovers_via_pull():
    """Socket drops, changes happen, client reconnects: hello cursor shows lag; pull recovers all."""
    user, dev, token = await _make_user("rc@example.com")
    ws = _communicator(token)
    await ws.connect()
    await ws.receive_json_from()
    await ws.disconnect()  # offline: all events below are missed
    for i in range(3):
        await sync_to_async(create_reminder)(user, dict(_data(), title=f"missed {i}"), device=dev)
    ws2 = _communicator(token)
    await ws2.connect()
    hello = await ws2.receive_json_from()
    assert hello == {"type": "hello", "cursor": 3}  # server cursor tells client it is behind
    await ws2.disconnect()

    from apps.sync.pull import pull_changes

    page = await sync_to_async(pull_changes)(user, 0, 100)
    assert [c["entity"]["title"] for c in page["changes"]] == ["missed 0", "missed 1", "missed 2"]
    assert page["next_cursor"] == hello["cursor"] and not page["has_more"]


async def test_origin_policy_through_full_asgi_stack():
    """Native clients (no Origin) pass; browsers with a foreign Origin are rejected."""
    from apps.sync.middleware import NativeFriendlyOriginValidator

    app = NativeFriendlyOriginValidator(APP)
    _, _, token = await _make_user("o@example.com")
    auth = [(b"authorization", f"Bearer {token}".encode())]

    native = WebsocketCommunicator(app, "/ws/sync/", headers=auth)
    assert (await native.connect())[0]
    await native.disconnect()

    evil = WebsocketCommunicator(app, "/ws/sync/", headers=[*auth, (b"origin", b"https://evil.example")])
    assert not (await evil.connect())[0]

    good = WebsocketCommunicator(app, "/ws/sync/", headers=[*auth, (b"origin", b"http://localhost")])
    assert (await good.connect())[0]
    await good.disconnect()
