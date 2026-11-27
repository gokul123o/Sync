# LifeSync Direct File Sharing & Transfer Architecture

## 1. Overview & Core Philosophy

LifeSync File Transfer is a high-performance, private, zero-cloud peer-to-peer file transfer system integrated into the LifeSync Android and Windows applications.

### Core Architecture Principle
**The file payload travels strictly and directly over local peer-to-peer Wi-Fi connections between devices.**
The Django backend and Daphne WebSocket server never receive, route, buffer, or store file bytes.

```
+-------------------------------------------------------------------------------+
|                             Django REST & Channels                           |
|       - Device Registration & Revocation                                      |
|       - Transfer Invitations & Acceptance Signaling                           |
|       - Short-lived Session Authorization Tokens (10-minute TTL)              |
+---------------------------------------+---------------------------------------+
                                        | (Signaling & Auth Only)
                      +-----------------+-----------------+
                      |                                   |
                      v                                   v
          +-----------------------+           +-----------------------+
          |      Sender Node      |           |     Receiver Node     |
          |  (Android or Windows) |           |  (Windows or Android) |
          +-----------+-----------+           +-----------+-----------+
                      |                                   ^
                      |       Direct Local Wi-Fi (P2P)    |
                      |  TCP Port 52431 (LSFT v1 stream)  |
                      +-----------------------------------+
                      |  UDP Port 52432 (LSFD v1 beacon)  |
                      +-----------------------------------+
```

---

## 2. Component Architecture

### 2.1 Backend Signaling & Coordination Layer (`backend/apps/file_sharing/`)
- **Django REST Framework Views**: Manage transfer session lifecycle (`create`, `accept`, `reject`, `cancel`, `complete`, `list`).
- **Device Isolation**: Transfers can only occur between verified, active devices belonging to the authenticated user.
- **Short-Lived Session Tokens**: Cryptographically random 32-byte tokens generated on session initiation and shared exclusively between sender and receiver.
- **Django Channels WebSocket**: Real-time invitation alerts pushed directly to `device.<device_id>` channels.

### 2.2 Windows Native Engine (`apps/desktop/src-tauri/src/file_transfer.rs`)
- **Tokio Asynchronous TCP Core**:
  - `run_transfer_server`: Spawns asynchronous TCP listener (default port `52431` or ephemeral port fallback).
  - `run_transfer_client`: Asynchronous TCP client with automatic exponential backoff reconnection (1s, 2s, 3s).
- **UDP Discovery Service**:
  - Broadcasts `LSFD` v1 beacons to `255.255.255.255:52432` every 2.5 seconds.
  - Listens on `0.0.0.0:52432` with `SO_BROADCAST` to discover nearby active peers.
- **Memory Boundedness**:
  - Streams in 64 KB chunks via buffered I/O.
  - Strict bounded memory footprint (< 20 MB RAM) even for multi-gigabyte files (> 2 GB).
- **Tauri IPC Bridge**:
  - Commands: `file_transfer_start_discovery`, `file_transfer_stop_discovery`, `file_transfer_start_server`, `file_transfer_send_files`, `file_transfer_cancel`, `file_transfer_pick_files`, `file_transfer_pick_save_dir`.
  - Events: `file_transfer_progress`, `file_transfer_status`, `file_transfer_peer_discovered`.

### 2.3 Android Native Module (`apps/mobile/modules/file-transfer/`)
- **Kotlin Native Networking**:
  - `FileTransferServer.kt`: Native `ServerSocket` supporting multi-threaded chunk reception, SHA-256 verification, and atomic file replacement.
  - `FileTransferClient.kt`: Native `Socket` client supporting Android `ContentResolver` streaming for content URIs (`content://`) as well as filesystem paths (`file://`).
- **Android Foreground Service (`FileTransferForegroundService.kt`)**:
  - Registered with `android:foregroundServiceType="dataSync"`.
  - Displays ongoing transfer notification with progress percentage, file name, and transfer speed.
  - Keeps networking alive when app is backgrounded.
- **Peer Discovery Service (`PeerDiscoveryService.kt`)**:
  - Manages `WifiManager.MulticastLock` to receive UDP broadcast packets on restricted Android Wi-Fi stacks.

### 2.4 Cross-Platform Coordinator (`apps/mobile/src/services/fileTransferCoordinator.ts`)
- Implements unified state machine across Android and Windows.
- Manages peer discovery list with 10-second heartbeat expiration.
- Coordinates HTTP session creation, acceptance polling, and local TCP stream handoff.
- Handles pause, resume from offset, cancellation, and retry.

---

## 3. Security Architecture & Threat Mitigations

| Threat | Mitigation Strategy |
| :--- | :--- |
| **Path Traversal Attacks** | Senders cannot dictate destination paths. Filenames containing `../`, `..\\`, or full system paths are normalized and stripped to their base name (`Path::new(&name).file_name()`), safely confined to the designated download folder. |
| **Filename Collisions** | If a file already exists in the save folder, it is automatically disambiguated as `filename (1).ext`, `filename (2).ext` without overwriting existing user data. |
| **Unauthorized Connections** | Every TCP connection requires immediate `OP_AUTH_REQ` with the secret `session_token`. Unauthenticated or invalid tokens trigger `OP_AUTH_RESP { status: "denied" }` and immediate socket severance. |
| **Spoofed / Cross-User Access** | Backend strictly verifies that both `sender_device` and `receiver_device` are owned by the authenticated user and currently active. |
| **Corrupted Data / Tampering** | Receiver stages incoming bytes in a `.lsdownload` temporary file. The file is never moved to its final destination until the entire file is received, flushed to disk, and verified against the sender's expected SHA-256 hash. |
| **Staging File Safety** | If checksum mismatch occurs, the staging file is deleted immediately and transfer is marked `failed`. |

---

## 4. Transfer State Machine

```
   [Sender: Pick Files]
            |
            v
   [POST /files/transfers/] ----------> [Receiver: Incoming Invite]
            |                                         |
     (polling / WS)                     +-------------+-------------+
            |                           |                           |
            |                     [Accept]                      [Reject]
            |                           |                           |
            v                           v                           v
     [Connecting] -------------> [Server Started]            [Status: Rejected]
            |
            v
     [Authenticating] (LSFT OP_AUTH_REQ / RESP)
            |
            v
     [File Header Exchange] (LSFT OP_FILE_HEADER / ACK with resume_offset)
            |
            v
     [Transferring] (64 KB chunks, speed & ETA updates)
            |
            +------------ [Network Drop] ----> [Reconnecting] (auto-retry up to 3x)
            |
            +------------ [User Pause] ------> [Paused] (keeps .lsdownload)
            |
            v
     [Verifying] (100% bytes received -> Flushing disk -> Calculating SHA-256)
            |
            +-- (Hash Mismatch) --------> [Verification Failed] (cleans up temp file)
            |
            +-- (Hash Match)
            v
     [Completed] (Atomic rename from .lsdownload to target path)
```
