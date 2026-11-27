import hashlib
from unittest.mock import patch

import pytest

from apps.file_sharing.models import FileTransfer, TransferStatus

pytestmark = pytest.mark.django_db(transaction=True)

SAMPLE_HASH_1 = hashlib.sha256(b"LifeSync Test Payload File 1").hexdigest()
SAMPLE_HASH_2 = hashlib.sha256(b"LifeSync Test Payload File 2").hexdigest()
WRONG_HASH = hashlib.sha256(b"Corrupted bytes").hexdigest()


def test_create_transfer_session_success(alice, alice_laptop):
    with patch("apps.file_sharing.notify.notify_transfer_invite") as mock_invite:
        payload = {
            "receiver_device_id": alice_laptop.device_id,
            "candidate_endpoints": ["192.168.1.100", "10.0.0.5"],
            "files": [
                {
                    "name": "photo.jpg",
                    "size": 102400,
                    "expected_sha256": SAMPLE_HASH_1,
                    "mime_type": "image/jpeg",
                },
                {
                    "name": "archive.zip",
                    "size": 204800,
                    "expected_sha256": SAMPLE_HASH_2,
                    "mime_type": "application/zip",
                },
            ],
            "idempotency_key": "transfer-op-1",
        }
        res = alice.client.post("/api/v1/files/transfers/", payload, format="json")
        assert res.status_code == 201, res.json()
        data = res.json()

        assert data["sender_device_id"] == alice.device_id
        assert data["receiver_device_id"] == alice_laptop.device_id
        assert data["status"] == TransferStatus.AWAITING_ACCEPTANCE
        assert data["total_bytes"] == 307200
        assert data["file_count"] == 2
        assert len(data["session_token"]) >= 32
        assert len(data["files"]) == 2
        assert data["candidate_endpoints"]["sender"] == ["192.168.1.100", "10.0.0.5"]

        # Channels notification triggered
        mock_invite.assert_called_once()
        args = mock_invite.call_args[0]
        assert str(args[0]) == alice_laptop.device_id
        assert args[1]["id"] == data["id"]


def test_create_transfer_same_device_forbidden(alice):
    payload = {
        "receiver_device_id": alice.device_id,
        "files": [{"name": "file.txt", "size": 10, "expected_sha256": SAMPLE_HASH_1}],
    }
    res = alice.client.post("/api/v1/files/transfers/", payload, format="json")
    assert res.status_code == 400
    assert res.json()["error"]["code"] == "invalid_recipient"


def test_cannot_send_to_another_users_device(alice, bob):
    payload = {
        "receiver_device_id": bob.device_id,
        "files": [{"name": "file.txt", "size": 10, "expected_sha256": SAMPLE_HASH_1}],
    }
    res = alice.client.post("/api/v1/files/transfers/", payload, format="json")
    assert res.status_code == 404
    assert res.json()["error"]["code"] == "device_not_found"


def test_revoked_device_cannot_initiate_transfer(alice, alice_laptop):
    alice.client.delete(f"/api/v1/devices/{alice.device_id}/")
    payload = {
        "receiver_device_id": alice_laptop.device_id,
        "files": [{"name": "file.txt", "size": 10, "expected_sha256": SAMPLE_HASH_1}],
    }
    res = alice.client.post("/api/v1/files/transfers/", payload, format="json")
    assert res.status_code in (401, 403)


def test_accept_transfer_workflow(alice, alice_laptop):
    create_payload = {
        "receiver_device_id": alice_laptop.device_id,
        "candidate_endpoints": ["192.168.1.100"],
        "files": [{"name": "doc.pdf", "size": 5000, "expected_sha256": SAMPLE_HASH_1}],
    }
    created = alice.client.post("/api/v1/files/transfers/", create_payload, format="json").json()
    transfer_id = created["id"]

    with patch("apps.file_sharing.notify.notify_transfer_accepted") as mock_accepted:
        accept_payload = {
            "candidate_endpoints": ["192.168.1.200"],
            "port": 52431,
        }
        res = alice_laptop.client.post(
            f"/api/v1/files/transfers/{transfer_id}/accept/", accept_payload, format="json"
        )
        assert res.status_code == 200
        data = res.json()
        assert data["status"] == TransferStatus.ACCEPTED
        assert data["candidate_endpoints"]["receiver"] == ["192.168.1.200"]
        assert data["candidate_endpoints"]["port"] == 52431

        mock_accepted.assert_called_once()
        assert str(mock_accepted.call_args[0][0]) == alice.device_id


def test_only_receiver_can_accept(alice, alice_laptop):
    create_payload = {
        "receiver_device_id": alice_laptop.device_id,
        "files": [{"name": "doc.pdf", "size": 5000, "expected_sha256": SAMPLE_HASH_1}],
    }
    transfer_id = alice.client.post("/api/v1/files/transfers/", create_payload, format="json").json()["id"]

    # Sender cannot accept their own transfer
    res = alice.client.post(f"/api/v1/files/transfers/{transfer_id}/accept/", {}, format="json")
    assert res.status_code == 403
    assert res.json()["error"]["code"] == "forbidden"


def test_reject_transfer_workflow(alice, alice_laptop):
    create_payload = {
        "receiver_device_id": alice_laptop.device_id,
        "files": [{"name": "doc.pdf", "size": 5000, "expected_sha256": SAMPLE_HASH_1}],
    }
    transfer_id = alice.client.post("/api/v1/files/transfers/", create_payload, format="json").json()["id"]

    with patch("apps.file_sharing.notify.notify_transfer_rejected") as mock_rejected:
        res = alice_laptop.client.post(
            f"/api/v1/files/transfers/{transfer_id}/reject/", {"reason": "Not now"}, format="json"
        )
        assert res.status_code == 200
        data = res.json()
        assert data["status"] == TransferStatus.REJECTED
        assert data["failure_reason"] == "Not now"

        mock_rejected.assert_called_once()


def test_cancel_transfer_by_sender(alice, alice_laptop):
    create_payload = {
        "receiver_device_id": alice_laptop.device_id,
        "files": [{"name": "doc.pdf", "size": 5000, "expected_sha256": SAMPLE_HASH_1}],
    }
    transfer_id = alice.client.post("/api/v1/files/transfers/", create_payload, format="json").json()["id"]

    with patch("apps.file_sharing.notify.notify_transfer_cancelled") as mock_cancel:
        res = alice.client.post(
            f"/api/v1/files/transfers/{transfer_id}/cancel/", {"reason": "Cancelled by sender"}, format="json"
        )
        assert res.status_code == 200
        assert res.json()["status"] == TransferStatus.CANCELLED
        mock_cancel.assert_called_once()


def test_complete_transfer_with_sha256_verification(alice, alice_laptop):
    create_payload = {
        "receiver_device_id": alice_laptop.device_id,
        "files": [{"name": "report.pdf", "size": 12345, "expected_sha256": SAMPLE_HASH_1}],
    }
    created = alice.client.post("/api/v1/files/transfers/", create_payload, format="json").json()
    transfer_id = created["id"]
    file_id = created["files"][0]["id"]

    alice_laptop.client.post(f"/api/v1/files/transfers/{transfer_id}/accept/", {}, format="json")

    with patch("apps.file_sharing.notify.notify_transfer_completed") as mock_completed:
        complete_payload = {
            "files": [
                {
                    "file_id": file_id,
                    "actual_sha256": SAMPLE_HASH_1,
                }
            ]
        }
        res = alice_laptop.client.post(
            f"/api/v1/files/transfers/{transfer_id}/complete/", complete_payload, format="json"
        )
        assert res.status_code == 200
        data = res.json()
        assert data["status"] == TransferStatus.COMPLETED
        assert data["completed_at"] is not None
        assert data["files"][0]["status"] == "completed"
        assert data["files"][0]["actual_sha256"] == SAMPLE_HASH_1

        mock_completed.assert_called_once()


def test_checksum_mismatch_fails_verification(alice, alice_laptop):
    create_payload = {
        "receiver_device_id": alice_laptop.device_id,
        "files": [{"name": "corrupt.bin", "size": 999, "expected_sha256": SAMPLE_HASH_1}],
    }
    created = alice.client.post("/api/v1/files/transfers/", create_payload, format="json").json()
    transfer_id = created["id"]
    file_id = created["files"][0]["id"]

    alice_laptop.client.post(f"/api/v1/files/transfers/{transfer_id}/accept/", {}, format="json")

    complete_payload = {
        "files": [
            {
                "file_id": file_id,
                "actual_sha256": WRONG_HASH,  # Checksum mismatch!
            }
        ]
    }
    res = alice_laptop.client.post(
        f"/api/v1/files/transfers/{transfer_id}/complete/", complete_payload, format="json"
    )
    assert res.status_code == 422
    assert res.json()["error"]["code"] == "checksum_mismatch"

    # Verify DB state is verification_failed
    db_record = FileTransfer.objects.get(id=transfer_id)
    assert db_record.status == TransferStatus.VERIFICATION_FAILED
    assert "SHA-256 mismatch" in db_record.failure_reason
    assert db_record.files.first().status == "verification_failed"


def test_transfer_history_isolated_between_users(alice, alice_laptop, bob):
    create_payload = {
        "receiver_device_id": alice_laptop.device_id,
        "files": [{"name": "doc.pdf", "size": 100, "expected_sha256": SAMPLE_HASH_1}],
    }
    alice.client.post("/api/v1/files/transfers/", create_payload, format="json")

    alice_history = alice.client.get("/api/v1/files/transfers/").json()
    assert len(alice_history) >= 1

    bob_history = bob.client.get("/api/v1/files/transfers/").json()
    assert len(bob_history) == 0

    transfer_id = alice_history[0]["id"]
    assert bob.client.get(f"/api/v1/files/transfers/{transfer_id}/").status_code == 404
