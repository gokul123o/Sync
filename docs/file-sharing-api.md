# LifeSync File Sharing API & Coordination Protocol

Direct device-to-device file transfer is coordinated via Django REST Framework and Django Channels.
**The backend never receives, routes, or stores raw file bytes.**

---

## 1. Authentication & Device Scoping

All endpoints require JWT Bearer authentication (`DeviceAwareJWTAuthentication`).
Every request must identify an active, non-revoked device via the `device_id` claim in the JWT, or an explicit `X-Device-Id` header matching a registered device owned by the authenticated user.

---

## 2. Endpoints Reference

### 2.1 Initiate Transfer Session
* **Method**: `POST`
* **Path**: `/api/v1/files/transfers/`
* **Permission**: Authenticated user on active sender device
* **Request Payload**:
```json
{
  "receiver_device_id": "e6a95359-1711-4d07-ba7e-d9c170500d0e",
  "candidate_endpoints": ["192.168.1.100", "10.0.0.5"],
  "files": [
    {
      "name": "project_report.pdf",
      "size": 1548576,
      "expected_sha256": "4a5b6c...",
      "mime_type": "application/pdf"
    }
  ],
  "idempotency_key": "opt-uuid-key"
}
```
* **Success Response (201 Created)**:
```json
{
  "id": "0d343cc7-be39-4fcb-a4ff-61f86c46e4c1",
  "sender_device_id": "9257cf7d-403a-4804-ac1e-ebac99efa796",
  "sender_device_name": "Alice's Phone",
  "receiver_device_id": "e6a95359-1711-4d07-ba7e-d9c170500d0e",
  "receiver_device_name": "Alice's Laptop",
  "status": "awaiting_acceptance",
  "total_bytes": 1548576,
  "file_count": 1,
  "session_token": "k8X2q_wLzN1...",
  "candidate_endpoints": {
    "sender": ["192.168.1.100", "10.0.0.5"],
    "receiver": [],
    "port": 52431
  },
  "failure_reason": "",
  "expires_at": "2026-11-04T16:40:00Z",
  "created_at": "2026-11-04T16:30:00Z",
  "updated_at": "2026-11-04T16:30:00Z",
  "completed_at": null,
  "files": [
    {
      "id": "c3d4e5f6-a7b8-4c9d-0e1f-2a3b4c5d6e7f",
      "original_filename": "project_report.pdf",
      "sanitized_filename": "project_report.pdf",
      "mime_type": "application/pdf",
      "file_size": 1548576,
      "expected_sha256": "4a5b6c...",
      "actual_sha256": "",
      "status": "pending",
      "created_at": "2026-11-04T16:30:00Z"
    }
  ]
}
```
* **Signaling Side-Effect**: Pushes `file_transfer_invite` to `device.<receiver_device_id>` over WebSocket.

---

### 2.2 List Transfer History
* **Method**: `GET`
* **Path**: `/api/v1/files/transfers/`
* **Response (200 OK)**: Array of `FileTransferSerializer` items, sorted newest first, scoped strictly to the authenticated user.

---

### 2.3 Retrieve Transfer Detail
* **Method**: `GET`
* **Path**: `/api/v1/files/transfers/{transfer_id}/`
* **Response (200 OK)**: Full transfer details, file list, candidate endpoints, and current status.

---

### 2.4 Accept Transfer (Receiver)
* **Method**: `POST`
* **Path**: `/api/v1/files/transfers/{transfer_id}/accept/`
* **Permission**: Must be the designated `receiver_device`.
* **Request Payload**:
```json
{
  "candidate_endpoints": ["192.168.1.105"],
  "port": 52431
}
```
* **Success Response (200 OK)**: Transfer status transitions to `accepted`.
* **Signaling Side-Effect**: Pushes `file_transfer_accepted` with receiver IPs and port to `device.<sender_device_id>` over WebSocket.

---

### 2.5 Reject Transfer (Receiver)
* **Method**: `POST`
* **Path**: `/api/v1/files/transfers/{transfer_id}/reject/`
* **Permission**: Must be the designated `receiver_device`.
* **Request Payload**:
```json
{
  "reason": "Storage space low"
}
```
* **Success Response (200 OK)**: Transfer status transitions to `rejected`.
* **Signaling Side-Effect**: Pushes `file_transfer_rejected` to `device.<sender_device_id>` over WebSocket.

---

### 2.6 Cancel Transfer (Sender or Receiver)
* **Method**: `POST`
* **Path**: `/api/v1/files/transfers/{transfer_id}/cancel/`
* **Permission**: Must be either the `sender_device` or `receiver_device`.
* **Request Payload**:
```json
{
  "reason": "Cancelled by user"
}
```
* **Success Response (200 OK)**: Transfer status transitions to `cancelled`.
* **Signaling Side-Effect**: Pushes `file_transfer_cancelled` to the peer device over WebSocket.

---

### 2.7 Complete Transfer with SHA-256 Verification Evidence
* **Method**: `POST`
* **Path**: `/api/v1/files/transfers/{transfer_id}/complete/`
* **Permission**: Must be the designated `receiver_device`.
* **Request Payload**:
```json
{
  "files": [
    {
      "file_id": "c3d4e5f6-a7b8-4c9d-0e1f-2a3b4c5d6e7f",
      "actual_sha256": "4a5b6c..."
    }
  ]
}
```
* **Validation**:
  * Receiver compares `actual_sha256` against `expected_sha256`.
  * If ANY file mismatches:
    * Updates transfer status to `verification_failed`.
    * Returns `422 Unprocessable Content` with code `checksum_mismatch`.
  * If all files match:
    * Updates transfer status to `completed` and records `completed_at`.
    * Returns `200 OK`.
* **Signaling Side-Effect**: Pushes `file_transfer_completed` to `device.<sender_device_id>` over WebSocket.

---

## 3. Real-Time WebSocket Events Format

Delivered over Daphne Channels (`/ws/sync/`) to `device.<device_id>` group:

* **`file_transfer_invite`**:
  `{"type": "file_transfer_invite", "transfer": <TransferSummary>}`
* **`file_transfer_accepted`**:
  `{"type": "file_transfer_accepted", "transfer": <TransferSummary>}`
* **`file_transfer_rejected`**:
  `{"type": "file_transfer_rejected", "transfer": <TransferSummary>}`
* **`file_transfer_cancelled`**:
  `{"type": "file_transfer_cancelled", "transfer": <TransferSummary>}`
* **`file_transfer_completed`**:
  `{"type": "file_transfer_completed", "transfer": <TransferSummary>}`
