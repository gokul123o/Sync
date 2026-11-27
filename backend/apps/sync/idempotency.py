"""Idempotency helpers. All functions must run inside transaction.atomic() AFTER lock_state()."""

import hashlib
import json
from collections.abc import Callable
from typing import Any

from django.db import IntegrityError, transaction

from apps.common.exceptions import ApiError

from .changelog import lock_state
from .models import IdempotencyRecord


class IdempotencyKeyReused(ApiError):
    def __init__(self) -> None:
        super().__init__(
            "idempotency_key_reuse",
            "This idempotency key was already used for a different request.",
            status_code=422,
        )


def fingerprint(payload: Any) -> str:
    raw = json.dumps(payload, sort_keys=True, separators=(",", ":"), default=str)
    return hashlib.sha256(raw.encode()).hexdigest()


def reserve(
    user: Any, scope: str, key: str, fp: str
) -> tuple[IdempotencyRecord | None, IdempotencyRecord | None]:
    """Return (replay, reservation).

    replay: stored record of an identical earlier request -> return its result, do nothing.
    reservation: new row owned by this transaction -> apply the mutation, then `complete()`.
    Raises IdempotencyKeyReused if the key exists with a different fingerprint.
    """
    existing = IdempotencyRecord.objects.filter(user=user, scope=scope, key=key).first()
    if existing is None:
        try:
            with transaction.atomic():
                return None, IdempotencyRecord.objects.create(
                    user=user, scope=scope, key=key, request_fingerprint=fp
                )
        except IntegrityError:  # concurrent duplicate that slipped past the state lock
            existing = IdempotencyRecord.objects.get(user=user, scope=scope, key=key)
    if existing.request_fingerprint != fp:
        raise IdempotencyKeyReused()
    return existing, None


def complete(record: IdempotencyRecord, status: int, body: Any) -> None:
    record.response_status = status
    record.response_body = body
    record.save(update_fields=["response_status", "response_body"])


def run_idempotent(
    user: Any, scope: str, key: str, payload: Any, fn: Callable[[], tuple[int, Any]]
) -> tuple[int, Any, bool]:
    """Run `fn` at most once per (user, scope, key). Returns (status, body, replayed).

    The state lock serialises concurrent duplicates; the reservation row commits atomically
    with the mutation, so a failed attempt leaves no record and can be retried.
    """
    fp = fingerprint(payload)
    with transaction.atomic():
        lock_state(user)
        replay, reservation = reserve(user, scope, key, fp)
        if replay is not None:
            return replay.response_status, replay.response_body, True
        assert reservation is not None
        status, body = fn()
        complete(reservation, status, body)
    return status, body, False
