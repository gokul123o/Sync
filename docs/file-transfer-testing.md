# LifeSync File Transfer Testing & Hardening Guide

This document outlines automated test suites, manual verification checklists, and environment configuration for testing direct peer-to-peer file transfers between Windows and Android devices.

---

## 1. Automated Test Suites

### 1.1 Windows Native Engine (Rust)
Tests binary framing, chunk serialization, filename collision, loopback TCP transfer, SHA-256 verification, checksum mismatch rejection, UDP discovery beacons, offset resumption, multi-file transfers, path traversal attack prevention, unauthorized token rejection, and abrupt disconnect recovery.

```powershell
# From repository root:
cargo test --test file_transfer_test --manifest-path apps/desktop/src-tauri/Cargo.toml
```

### 1.2 Desktop Frontend & Platform Adapter (Vitest)
Tests Tauri IPC bridge, discovery events, progress event forwarding, and save directory picking.

```powershell
npm test --prefix apps/desktop
```

### 1.3 Mobile Coordinator & Bridges (Jest)
Tests `FileTransferCoordinator`, invitation negotiation, pause/resume, peer discovery filtering, and state machine transitions.

```powershell
npm test --prefix apps/mobile
```

### 1.4 Backend Signaling & Models (Pytest)
Tests transfer session creation, device ownership verification, token generation, acceptance/rejection workflows, and completion validation.

```powershell
# Set test environment:
$env:DJANGO_DEBUG = "true"; $env:DATABASE_URL = "sqlite:///backend/dev.sqlite3"
.\.venv\Scripts\pytest.exe backend/tests/test_file_sharing.py -q
```

---

## 2. Testing on Physical Android & Windows Devices

### 2.1 Network & Firewall Prerequisites

#### Windows Firewall Setup
Allow LifeSync to receive inbound connections on TCP port `52431` and UDP port `52432`:

```powershell
# Run in elevated PowerShell on Windows:
New-NetFirewallRule -DisplayName "LifeSync File Transfer TCP" -Direction Inbound -LocalPort 52431 -Protocol TCP -Action Allow
New-NetFirewallRule -DisplayName "LifeSync File Discovery UDP" -Direction Inbound -LocalPort 52432 -Protocol UDP -Action Allow
```

#### Android Wi-Fi Stack
Ensure the Android test device is on the **same Wi-Fi SSID** as the Windows PC, and verify that the router does not have **Client Isolation** (AP Isolation) enabled.

---

## 3. Manual Verification Checklist

| Scenario | Steps to Execute | Expected Behavior |
| :--- | :--- | :--- |
| **Discovery** | Open File Transfer on both Android and Windows on the same Wi-Fi. | Nearby Devices list populates each device within 3 seconds with correct device type icon (`phone` / `desktop`). |
| **Windows $\rightarrow$ Android Transfer** | On Windows, select Android device, pick file(s), click "Send Transfer Request". | Android receives prompt "Incoming File Transfer Request". Tapping Accept streams file; Android notification displays transfer progress. |
| **Android $\rightarrow$ Windows Transfer** | On Android, select Windows device, select photo/document, send. | Windows prompts Accept; streams file to selected save directory. |
| **Large File (> 2 GB)** | Transfer an ISO, video, or archive file (> 2 GB). | Memory remains flat (< 20 MB RAM); transfers steadily without OOM crashes. |
| **Verifying Indicator** | Observe UI as progress reaches 100%. | Status explicitly displays **"Verifying..."** (yellow pill) while disk SHA-256 hash runs, before switching to **"Completed"** (green pill). |
| **Interrupted & Resumed Transfer** | Disconnect Wi-Fi at 50% progress, reconnect, tap "Resume". | Transfer reconnects, skips already-received 50%, and resumes streaming remaining bytes to `.lsdownload` file. |
| **Integrity & Checksum Mismatch** | Simulate bit flip or mismatched hash. | Receiver detects hash mismatch, deletes `.lsdownload` file, flags status as `failed` with error `Checksum verification failed`. Destination file is not created. |
| **Path Traversal Containment** | Send file with name `../../evil.bat`. | File is sanitized to `evil.bat` inside download directory; no parent directory escape occurs. |
