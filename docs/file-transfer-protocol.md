# LifeSync File Transfer Protocol Specifications (LSFT v1 & LSFD v1)

## 1. LSFT v1: Framing Specification

All direct TCP communication between sender and receiver uses the **LifeSync File Transfer (LSFT)** binary framed protocol on port `52431` (or negotiated dynamic port).

### 1.1 Frame Header (9 Bytes)
Every message frame begins with a fixed 9-byte binary header:

```
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|       'L'     |       'S'     |       'F'     |       'T'     |  Magic (4B)
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|    Version    |                 Payload Length                |  Ver (1B) + Len (4B)
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|     ...       |                   Frame Opcode                |  Opcode (1B)
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                       Payload Bytes (N bytes)                 |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
```

| Field | Size | Type | Description |
| :--- | :--- | :--- | :--- |
| **Magic** | 4 Bytes | ASCII | Fixed signature: `0x4C, 0x53, 0x46, 0x54` (`"LSFT"`) |
| **Version** | 1 Byte | uint8 | Protocol version: `0x01` |
| **Payload Length** | 4 Bytes | uint32 (Big-Endian) | Size in bytes of the following payload (0 up to 64 MB) |
| **Opcode** | 1 Byte | uint8 | Message frame type opcode (`0x01` through `0x09`) |

---

### 1.2 Opcodes Reference

| Opcode | Hex | Name | Direction | Payload Format |
| :--- | :--- | :--- | :--- | :--- |
| 1 | `0x01` | `AUTH_REQ` | Sender $\rightarrow$ Receiver | JSON: `{ "session_token": str, "transfer_id": str, "sender_device_id": str }` |
| 2 | `0x02` | `AUTH_RESP` | Receiver $\rightarrow$ Sender | JSON: `{ "status": "ok" \| "denied", "reason": str? }` |
| 3 | `0x03` | `FILE_HEADER` | Sender $\rightarrow$ Receiver | JSON: `{ "file_index": u32, "file_name": str, "file_size": u64, "expected_sha256": str, "mime_type": str? }` |
| 4 | `0x04` | `FILE_HEADER_ACK`| Receiver $\rightarrow$ Sender | JSON: `{ "file_index": u32, "status": "accept" \| "reject", "resume_offset": u64 }` |
| 5 | `0x05` | `CHUNK_DATA` | Sender $\rightarrow$ Receiver | Binary Chunk: `FileIndex (4B) + Offset (8B) + RawData (N bytes)` |
| 6 | `0x06` | `CHUNK_ACK` | Receiver $\rightarrow$ Sender | Binary Chunk Ack: `FileIndex (4B) + Offset (8B) + BytesWritten (4B)` |
| 7 | `0x07` | `FILE_FINISH` | Sender $\rightarrow$ Receiver | JSON: `{ "file_index": u32, "sha256": str }` |
| 8 | `0x08` | `VERIFY_RESULT`| Receiver $\rightarrow$ Sender | JSON: `{ "file_index": u32, "status": "verified" \| "mismatch" }` |
| 9 | `0x09` | `CANCEL` | Either Direction | JSON: `{ "reason": str }` |

---

### 1.3 Binary Chunk Specification (`OP_CHUNK_DATA` = `0x05`)

Chunk payloads carry a binary prefix preceding raw file bytes:

```
 0                   1                   2                   3
 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1 2 3 4 5 6 7 8 9 0 1
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                      File Index (4 Bytes)                     |  uint32 BE
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                                                               |
+                      Byte Offset (8 Bytes)                    +  uint64 BE
|                                                               |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
|                    Raw Chunk Bytes (up to 64 KB)              |
|                               ...                             |
+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+-+
```

- **Default chunk size**: 65,536 bytes (64 KB).
- **64-bit offsets and sizes**: Fully supports files exceeding 2 GB and 4 GB limits.

---

### 1.4 Offset-Resumed Streaming Semantics
1. When receiving `FILE_HEADER`, the receiver checks disk for `<cleanName>.<shortId>.lsdownload`.
2. If staging file exists with partial bytes $B$, receiver sends `FILE_HEADER_ACK { resume_offset: B }`.
3. Sender seeks or skips directly to byte offset $B$ and begins transmission from byte $B$.
4. Receiver appends incoming chunks starting from offset $B$.
5. On receiving all file bytes ($B = \text{fileSize}$), receiver flushes buffers and computes full-file SHA-256 over all bytes $[0, \text{fileSize})$.

---

## 2. LSFD v1: Peer Discovery Specification

Discovery over local Wi-Fi operates via UDP broadcast beacons on port `52432`.

### 2.1 Broadcast Settings
- **Port**: `52432` (UDP)
- **Target**: `255.255.255.255:52432`
- **Interval**: 2.5 seconds
- **Peer Stale Expiration**: 10.0 seconds without beacon

### 2.2 Beacon JSON Payload
```json
{
  "magic": "LSFD",
  "version": 1,
  "device_id": "9257cf7d-403a-4804-ac1e-ebac99efa796",
  "device_name": "Living Room PC",
  "device_type": "windows",
  "transfer_port": 52431
}
```

### 2.3 Peer Discovered Event
When a node receives a valid beacon from a foreign `device_id`, it records the peer's source IP addresses and emits a discovery event to the coordinator and UI.
