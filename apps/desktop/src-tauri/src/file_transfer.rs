use std::collections::HashMap;
use std::fs::{self, File};
use std::io::{Read, SeekFrom};
use std::net::SocketAddr;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use std::time::Instant;

use hex;
use local_ip_address::list_afinet_netifas;
use rfd::FileDialog;
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use tauri::{AppHandle, Emitter, Manager};
use tokio::fs::{File as TokioFile, OpenOptions as TokioOpenOptions};
use tokio::io::{AsyncReadExt, AsyncSeekExt, AsyncWriteExt};
use tokio::net::{TcpListener, TcpStream};
use tokio::sync::{broadcast, oneshot, RwLock};

pub const DEFAULT_PORT: u16 = 52431;
pub const CHUNK_SIZE: usize = 64 * 1024; // 64 KB streaming chunk
pub const MAGIC: &[u8; 4] = b"LSFT";
pub const MAX_PAYLOAD_SIZE: usize = 16 * 1024 * 1024; // 16 MB max frame protection

// Protocol Frame Opcodes (matching Phase 1 design)
pub const OP_AUTH_REQ: u8 = 0x01;
pub const OP_AUTH_RESP: u8 = 0x02;
pub const OP_FILE_HEADER: u8 = 0x03;
pub const OP_FILE_HEADER_ACK: u8 = 0x04;
pub const OP_CHUNK_DATA: u8 = 0x05;
pub const OP_CHUNK_ACK: u8 = 0x06;
pub const OP_FILE_FINISH: u8 = 0x07;
pub const OP_VERIFY_RESULT: u8 = 0x08;
pub const OP_CANCEL: u8 = 0x09;

// ============================================================================
// Data Models
// ============================================================================

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct AuthReq {
    pub session_token: String,
    pub transfer_id: String,
    pub sender_device_id: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct AuthResp {
    pub status: String, // "ok" | "denied"
    pub reason: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct FileHeader {
    pub file_index: u32,
    pub file_name: String,
    pub file_size: u64,
    pub expected_sha256: String,
    pub mime_type: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct FileHeaderAck {
    pub file_index: u32,
    pub status: String, // "accept" | "reject"
    pub resume_offset: u64,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct ChunkAck {
    pub file_index: u32,
    pub offset: u64,
    pub bytes_received: u32,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct FileFinish {
    pub file_index: u32,
    pub sha256: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct VerifyResult {
    pub file_index: u32,
    pub status: String, // "verified" | "mismatch"
    pub error: Option<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct CancelMsg {
    pub reason: String,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct PickedFileInfo {
    pub path: String,
    pub name: String,
    pub size: u64,
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct TransferProgressEvent {
    pub transfer_id: String,
    pub file_index: u32,
    pub file_name: String,
    pub bytes_transferred: u64,
    pub total_bytes: u64,
    pub speed_bps: u64,
    pub status: String, // "transferring" | "verifying" | "completed" | "failed" | "cancelled"
}

#[derive(Serialize, Deserialize, Debug, Clone)]
pub struct TransferStatusEvent {
    pub transfer_id: String,
    pub status: String, // "listening" | "connected" | "verifying" | "completed" | "failed" | "cancelled"
    pub error: Option<String>,
}

pub const DISCOVERY_PORT: u16 = 52432;
pub const DISCOVERY_MAGIC: &str = "LSFD";

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct DiscoveryBeacon {
    pub magic: String,
    pub version: u8,
    pub device_id: String,
    pub device_name: String,
    pub device_type: String,
    pub transfer_port: u16,
    pub addresses: Vec<String>,
}

#[derive(Serialize, Deserialize, Debug, Clone, PartialEq)]
pub struct DiscoveredPeer {
    pub device_id: String,
    pub device_name: String,
    pub device_type: String,
    pub transfer_port: u16,
    pub addresses: Vec<String>,
    pub last_seen_ms: u64,
}

pub trait TransferProgressSink: Send + Sync + 'static {
    fn emit_progress(&self, event: TransferProgressEvent);
    fn emit_status(&self, event: TransferStatusEvent);
    fn emit_peer_discovered(&self, peer: DiscoveredPeer);
}

pub struct AppProgressSink(pub AppHandle);
impl TransferProgressSink for AppProgressSink {
    fn emit_progress(&self, event: TransferProgressEvent) {
        let _ = self.0.emit("file_transfer_progress", event);
    }
    fn emit_status(&self, event: TransferStatusEvent) {
        let _ = self.0.emit("file_transfer_status", event);
    }
    fn emit_peer_discovered(&self, peer: DiscoveredPeer) {
        let _ = self.0.emit("file_transfer_peer_discovered", peer);
    }
}

pub struct NoopProgressSink;
impl TransferProgressSink for NoopProgressSink {
    fn emit_progress(&self, _event: TransferProgressEvent) {}
    fn emit_status(&self, _event: TransferStatusEvent) {}
    fn emit_peer_discovered(&self, _peer: DiscoveredPeer) {}
}

// ============================================================================
// Framing Utilities
// ============================================================================

pub async fn write_frame<W: AsyncWriteExt + Unpin>(
    writer: &mut W,
    opcode: u8,
    payload: &[u8],
) -> Result<(), String> {
    let mut header = [0u8; 9];
    header[0..4].copy_from_slice(MAGIC);
    header[4] = opcode;
    let len = payload.len() as u32;
    header[5..9].copy_from_slice(&len.to_be_bytes());

    writer.write_all(&header).await.map_err(|e| format!("Failed to write header: {}", e))?;
    if !payload.is_empty() {
        writer.write_all(payload).await.map_err(|e| format!("Failed to write payload: {}", e))?;
    }
    writer.flush().await.map_err(|e| format!("Failed to flush frame: {}", e))?;
    Ok(())
}

pub async fn read_frame<R: AsyncReadExt + Unpin>(reader: &mut R) -> Result<(u8, Vec<u8>), String> {
    let mut header = [0u8; 9];
    reader.read_exact(&mut header).await.map_err(|e| format!("Failed to read frame header: {}", e))?;

    if &header[0..4] != MAGIC {
        return Err("Invalid protocol magic header: expected LSFT".to_string());
    }

    let opcode = header[4];
    let payload_len = u32::from_be_bytes([header[5], header[6], header[7], header[8]]) as usize;

    if payload_len > MAX_PAYLOAD_SIZE {
        return Err(format!("Frame payload exceeds max limit ({} bytes)", payload_len));
    }

    let mut payload = vec![0u8; payload_len];
    if payload_len > 0 {
        reader.read_exact(&mut payload).await.map_err(|e| format!("Failed to read frame payload: {}", e))?;
    }

    Ok((opcode, payload))
}

pub fn encode_chunk(file_index: u32, offset: u64, data: &[u8]) -> Vec<u8> {
    let mut buf = Vec::with_capacity(12 + data.len());
    buf.extend_from_slice(&file_index.to_be_bytes());
    buf.extend_from_slice(&offset.to_be_bytes());
    buf.extend_from_slice(data);
    buf
}

pub fn decode_chunk(payload: &[u8]) -> Result<(u32, u64, &[u8]), String> {
    if payload.len() < 12 {
        return Err("Chunk payload too short (need >= 12 bytes)".to_string());
    }
    let file_index = u32::from_be_bytes([payload[0], payload[1], payload[2], payload[3]]);
    let offset = u64::from_be_bytes([
        payload[4], payload[5], payload[6], payload[7], payload[8], payload[9], payload[10], payload[11],
    ]);
    let data = &payload[12..];
    Ok((file_index, offset, data))
}

// ============================================================================
// File Integrity & Staging Utilities
// ============================================================================

/// Computes SHA-256 hash of a file streaming in 64 KB chunks (bounded memory < 20 MB).
pub fn compute_file_sha256(path: &Path) -> Result<(String, u64), String> {
    let mut file = File::open(path).map_err(|e| format!("Failed to open file for SHA-256: {}", e))?;
    let mut hasher = Sha256::new();
    let mut buffer = [0u8; CHUNK_SIZE];
    let mut total_bytes: u64 = 0;

    loop {
        let bytes_read = file.read(&mut buffer).map_err(|e| format!("Failed to read during SHA-256: {}", e))?;
        if bytes_read == 0 {
            break;
        }
        hasher.update(&buffer[..bytes_read]);
        total_bytes += bytes_read as u64;
    }

    let result = hasher.finalize();
    Ok((hex::encode(result), total_bytes))
}

/// Disambiguates collision in save directory (e.g. `report.pdf` -> `report (1).pdf`).
pub fn resolve_filename_collision(dir: &Path, file_name: &str) -> PathBuf {
    let normalized = file_name.replace('\\', "/");
    let clean = Path::new(&normalized)
        .file_name()
        .and_then(|n| n.to_str())
        .unwrap_or("received_file");
    let initial_path = dir.join(clean);
    if !initial_path.exists() {
        return initial_path;
    }

    let path_obj = Path::new(clean);
    let stem = path_obj.file_stem().and_then(|s| s.to_str()).unwrap_or(clean);
    let extension = path_obj.extension().and_then(|e| e.to_str());

    let mut counter = 1;
    loop {
        let candidate_name = match extension {
            Some(ext) => format!("{} ({}).{}", stem, counter, ext),
            None => format!("{} ({})", stem, counter),
        };
        let candidate_path = dir.join(candidate_name);
        if !candidate_path.exists() {
            return candidate_path;
        }
        counter += 1;
    }
}

// ============================================================================
// Active Transfer State Manager
// ============================================================================

pub struct TransferManager {
    // Maps transfer_id -> cancel sender
    cancel_senders: RwLock<HashMap<String, broadcast::Sender<()>>>,
    discovery_cancel: RwLock<Option<broadcast::Sender<()>>>,
}

impl TransferManager {
    pub fn new() -> Self {
        Self {
            cancel_senders: RwLock::new(HashMap::new()),
            discovery_cancel: RwLock::new(None),
        }
    }

    pub async fn register_transfer(&self, transfer_id: &str) -> broadcast::Receiver<()> {
        let mut map = self.cancel_senders.write().await;
        if let Some(tx) = map.get(transfer_id) {
            tx.subscribe()
        } else {
            let (tx, rx) = broadcast::channel(16);
            map.insert(transfer_id.to_string(), tx);
            rx
        }
    }

    pub async fn unregister_transfer(&self, transfer_id: &str) {
        let mut map = self.cancel_senders.write().await;
        map.remove(transfer_id);
    }

    pub async fn cancel_transfer(&self, transfer_id: &str) -> bool {
        let map = self.cancel_senders.read().await;
        if let Some(tx) = map.get(transfer_id) {
            let _ = tx.send(());
            true
        } else {
            false
        }
    }

    pub async fn set_discovery_cancel(&self, sender: broadcast::Sender<()>) {
        let mut dc = self.discovery_cancel.write().await;
        if let Some(prev) = dc.take() {
            let _ = prev.send(());
        }
        *dc = Some(sender);
    }

    pub async fn stop_discovery(&self) -> bool {
        let mut dc = self.discovery_cancel.write().await;
        if let Some(prev) = dc.take() {
            let _ = prev.send(());
            true
        } else {
            false
        }
    }
}

pub struct TransferState(pub Arc<TransferManager>);

// ============================================================================
// Server Implementation (Receiving Device)
// ============================================================================

pub async fn run_transfer_server(
    sink: Option<Arc<dyn TransferProgressSink>>,
    manager: Arc<TransferManager>,
    port: Option<u16>,
    expected_session_token: String,
    transfer_id: String,
    save_dir: PathBuf,
    bound_port_tx: Option<tokio::sync::oneshot::Sender<u16>>,
) -> Result<(), String> {
    let mut cancel_rx = manager.register_transfer(&transfer_id).await;

    let target_port = port.unwrap_or(DEFAULT_PORT);
    let listener = match TcpListener::bind(format!("0.0.0.0:{}", target_port)).await {
        Ok(l) => l,
        Err(_) => {
            // If DEFAULT_PORT is busy, fallback to dynamic ephemeral port 0
            TcpListener::bind("0.0.0.0:0")
                .await
                .map_err(|e| format!("Failed to bind TCP server on port {}: {}", target_port, e))?
        }
    };

    let actual_port = listener
        .local_addr()
        .map_err(|e| format!("Failed to get local addr: {}", e))?
        .port();

    if let Some(tx) = bound_port_tx {
        let _ = tx.send(actual_port);
    }

    if let Some(ref s) = sink {
        s.emit_status(TransferStatusEvent {
            transfer_id: transfer_id.clone(),
            status: "listening".to_string(),
            error: None,
        });
    }

    let is_generic = expected_session_token.is_empty() || expected_session_token == "*";

    // Wait for incoming connection or cancellation
    loop {
        tokio::select! {
            res = cancel_rx.recv() => {
                if res.is_ok() {
                    manager.unregister_transfer(&transfer_id).await;
                    if let Some(ref s) = sink {
                        s.emit_status(TransferStatusEvent {
                            transfer_id: transfer_id.clone(),
                            status: "cancelled".to_string(),
                            error: Some("Transfer server cancelled by user".to_string()),
                        });
                    }
                    return Ok(());
                }
            }
            accept_res = listener.accept() => {
                match accept_res {
                    Ok((mut socket, peer_addr)) => {
                        let res = handle_incoming_transfer(
                            sink.clone(),
                            manager.clone(),
                            &mut socket,
                            peer_addr,
                            &expected_session_token,
                            &transfer_id,
                            &save_dir,
                            &mut cancel_rx,
                        )
                        .await;
                        if !is_generic {
                            manager.unregister_transfer(&transfer_id).await;
                            return res;
                        }
                    }
                    Err(e) => {
                        if !is_generic {
                            manager.unregister_transfer(&transfer_id).await;
                            return Err(format!("Accept failed: {}", e));
                        }
                    }
                }
            }
        }
    }
}

async fn handle_incoming_transfer(
    sink: Option<Arc<dyn TransferProgressSink>>,
    _manager: Arc<TransferManager>,
    socket: &mut TcpStream,
    _peer_addr: SocketAddr,
    expected_session_token: &str,
    transfer_id: &str,
    save_dir: &Path,
    cancel_rx: &mut broadcast::Receiver<()>,
) -> Result<(), String> {
    // 1. Handshake: Read AUTH_REQ
    let (opcode, payload) = read_frame(socket).await?;
    if opcode != OP_AUTH_REQ {
        let resp = AuthResp {
            status: "denied".to_string(),
            reason: Some(format!("Expected AUTH_REQ (0x01), got 0x{:02x}", opcode)),
        };
        let _ = write_frame(socket, OP_AUTH_RESP, &serde_json::to_vec(&resp).unwrap()).await;
        return Err("Invalid handshake opcode".to_string());
    }

    let auth_req: AuthReq = serde_json::from_slice(&payload)
        .map_err(|e| format!("Failed to parse AUTH_REQ JSON: {}", e))?;

    let token_matches = expected_session_token.is_empty()
        || expected_session_token == "*"
        || auth_req.session_token == expected_session_token;

    let id_matches = transfer_id.is_empty()
        || transfer_id == "*"
        || auth_req.transfer_id == transfer_id;

    if !token_matches || !id_matches {
        let resp = AuthResp {
            status: "denied".to_string(),
            reason: Some("Invalid session token or transfer ID mismatch".to_string()),
        };
        let _ = write_frame(socket, OP_AUTH_RESP, &serde_json::to_vec(&resp).unwrap()).await;
        return Err("Authentication failed: token or transfer mismatch".to_string());
    }

    let actual_transfer_id = if transfer_id.is_empty() || transfer_id == "*" {
        auth_req.transfer_id.clone()
    } else {
        transfer_id.to_string()
    };

    if let Some(ref s) = sink {
        s.emit_status(TransferStatusEvent {
            transfer_id: actual_transfer_id.clone(),
            status: "connected".to_string(),
            error: None,
        });
    }

    // Auth OK
    let resp = AuthResp {
        status: "ok".to_string(),
        reason: None,
    };
    write_frame(socket, OP_AUTH_RESP, &serde_json::to_vec(&resp).unwrap()).await?;

    // Ensure save directory exists
    fs::create_dir_all(save_dir).map_err(|e| format!("Failed to create save dir: {}", e))?;

    // Loop through files sent in this session
    loop {
        tokio::select! {
            res = cancel_rx.recv() => {
                if res.is_ok() {
                    let cancel_msg = CancelMsg { reason: "Transfer cancelled by receiver".to_string() };
                    let _ = write_frame(socket, OP_CANCEL, &serde_json::to_vec(&cancel_msg).unwrap()).await;
                    return Err("Transfer cancelled by receiver".to_string());
                }
            }
            frame_res = read_frame(socket) => {
                let (opcode, payload) = match frame_res {
                    Ok(f) => f,
                    Err(e) => {
                        // Check if connection closed cleanly after all files
                        if e.contains("Failed to read frame header") {
                            break;
                        }
                        return Err(e);
                    }
                };

                match opcode {
                    OP_FILE_HEADER => {
                        let header: FileHeader = serde_json::from_slice(&payload)
                            .map_err(|e| format!("Failed to parse FILE_HEADER: {}", e))?;

                        // Sanitize filename and create staging file
                        let normalized_name = header.file_name.replace('\\', "/");
                        let clean_name = Path::new(&normalized_name)
                            .file_name()
                            .and_then(|n| n.to_str())
                            .unwrap_or("received_file");

                        let transfer_short = if actual_transfer_id.len() >= 8 { &actual_transfer_id[..8] } else { &actual_transfer_id };
                        let staging_filename = format!("{}.{}.lsdownload", clean_name, transfer_short);
                        let staging_path = save_dir.join(&staging_filename);

                        // Resume offset check
                        let resume_offset = if staging_path.exists() {
                            fs::metadata(&staging_path).map(|m| m.len()).unwrap_or(0)
                        } else {
                            0
                        };

                        // Send FILE_HEADER_ACK
                        let ack = FileHeaderAck {
                            file_index: header.file_index,
                            status: "accept".to_string(),
                            resume_offset,
                        };
                        write_frame(socket, OP_FILE_HEADER_ACK, &serde_json::to_vec(&ack).unwrap()).await?;

                        // Open staging file in append/write mode
                        let mut staging_file = TokioOpenOptions::new()
                            .create(true)
                            .write(true)
                            .open(&staging_path)
                            .await
                            .map_err(|e| format!("Failed to open staging file: {}", e))?;

                        staging_file.seek(SeekFrom::Start(resume_offset))
                            .await
                            .map_err(|e| format!("Failed to seek staging file: {}", e))?;

                        let mut bytes_received = resume_offset;
                        let mut last_progress_emit = Instant::now();
                        let mut last_emit_bytes = bytes_received;

                        // Receive chunks for this file
                        loop {
                            tokio::select! {
                                res = cancel_rx.recv() => {
                                    if res.is_ok() {
                                        let cancel_msg = CancelMsg { reason: "Transfer cancelled by receiver".to_string() };
                                        let _ = write_frame(socket, OP_CANCEL, &serde_json::to_vec(&cancel_msg).unwrap()).await;
                                        return Err("Transfer cancelled by receiver".to_string());
                                    }
                                }
                                chunk_frame_res = read_frame(socket) => {
                                    let (ch_op, ch_payload) = chunk_frame_res?;
                                    if ch_op == OP_CANCEL {
                                        return Err("Sender cancelled transfer".to_string());
                                    } else if ch_op == OP_CHUNK_DATA {
                                        let (_f_idx, offset, data) = decode_chunk(&ch_payload)?;
                                        staging_file.seek(SeekFrom::Start(offset))
                                            .await
                                            .map_err(|e| format!("Failed to seek: {}", e))?;
                                        staging_file.write_all(data)
                                            .await
                                            .map_err(|e| format!("Failed to write chunk: {}", e))?;

                                        bytes_received = offset + data.len() as u64;

                                        // Emit progress event every 200ms
                                        let now = Instant::now();
                                        let elapsed = now.duration_since(last_progress_emit).as_secs_f64();
                                        if elapsed >= 0.2 || bytes_received >= header.file_size {
                                            let speed = if elapsed > 0.0 {
                                                ((bytes_received.saturating_sub(last_emit_bytes)) as f64 / elapsed) as u64
                                            } else {
                                                0
                                            };
                                            last_progress_emit = now;
                                            last_emit_bytes = bytes_received;

                                            if let Some(ref s) = sink {
                                                s.emit_progress(TransferProgressEvent {
                                                    transfer_id: actual_transfer_id.clone(),
                                                    file_index: header.file_index,
                                                    file_name: clean_name.to_string(),
                                                    bytes_transferred: bytes_received,
                                                    total_bytes: header.file_size,
                                                    speed_bps: speed,
                                                    status: "transferring".to_string(),
                                                });
                                            }
                                        }

                                        // Send CHUNK_ACK
                                        let ch_ack = ChunkAck {
                                            file_index: header.file_index,
                                            offset,
                                            bytes_received: data.len() as u32,
                                        };
                                        write_frame(socket, OP_CHUNK_ACK, &serde_json::to_vec(&ch_ack).unwrap()).await?;
                                    } else if ch_op == OP_FILE_FINISH {
                                        // Flush and sync file to disk before hashing
                                        staging_file.flush().await.map_err(|e| format!("Flush failed: {}", e))?;
                                        drop(staging_file);

                                        // Mandatory Requirement: Display "Verifying", NOT "Completed"
                                        if let Some(ref s) = sink {
                                            s.emit_progress(TransferProgressEvent {
                                                transfer_id: actual_transfer_id.clone(),
                                                file_index: header.file_index,
                                                file_name: clean_name.to_string(),
                                                bytes_transferred: bytes_received,
                                                total_bytes: header.file_size,
                                                speed_bps: 0,
                                                status: "verifying".to_string(),
                                            });
                                        }

                                        // Compute SHA-256 over staging file
                                        let (actual_sha256, staged_size) = compute_file_sha256(&staging_path)?;

                                        if staged_size == header.file_size && actual_sha256.eq_ignore_ascii_case(&header.expected_sha256) {
                                            // Atomically move to final destination
                                            let final_destination = resolve_filename_collision(save_dir, clean_name);
                                            fs::rename(&staging_path, &final_destination)
                                                .map_err(|e| format!("Failed to move verified file to destination: {}", e))?;

                                            let verify_res = VerifyResult {
                                                file_index: header.file_index,
                                                status: "verified".to_string(),
                                                error: None,
                                            };
                                            write_frame(socket, OP_VERIFY_RESULT, &serde_json::to_vec(&verify_res).unwrap()).await?;

                                            if let Some(ref s) = sink {
                                                s.emit_progress(TransferProgressEvent {
                                                    transfer_id: actual_transfer_id.clone(),
                                                    file_index: header.file_index,
                                                    file_name: clean_name.to_string(),
                                                    bytes_transferred: header.file_size,
                                                    total_bytes: header.file_size,
                                                    speed_bps: 0,
                                                    status: "completed".to_string(),
                                                });
                                            }
                                        } else {
                                            // Verification failed: delete staging file
                                            let _ = fs::remove_file(&staging_path);

                                            let verify_res = VerifyResult {
                                                file_index: header.file_index,
                                                status: "mismatch".to_string(),
                                                error: Some(format!(
                                                    "SHA-256 mismatch (expected: {}, actual: {})",
                                                    header.expected_sha256, actual_sha256
                                                )),
                                            };
                                            write_frame(socket, OP_VERIFY_RESULT, &serde_json::to_vec(&verify_res).unwrap()).await?;

                                            if let Some(ref s) = sink {
                                                s.emit_progress(TransferProgressEvent {
                                                    transfer_id: actual_transfer_id.clone(),
                                                    file_index: header.file_index,
                                                    file_name: clean_name.to_string(),
                                                    bytes_transferred: bytes_received,
                                                    total_bytes: header.file_size,
                                                    speed_bps: 0,
                                                    status: "failed".to_string(),
                                                });
                                            }
                                            return Err("Integrity verification failed for received file".to_string());
                                        }

                                        break; // Done with this file, continue outer loop for next file
                                    }
                                }
                            }
                        }
                    }
                    OP_CANCEL => {
                        return Err("Transfer cancelled by sender".to_string());
                    }
                    _ => {
                        return Err(format!("Unexpected opcode 0x{:02x} during transfer", opcode));
                    }
                }
            }
        }
    }

    if let Some(ref s) = sink {
        s.emit_status(TransferStatusEvent {
            transfer_id: actual_transfer_id,
            status: "completed".to_string(),
            error: None,
        });
    }

    Ok(())
}

// ============================================================================
// Client Implementation (Sending Device)
// ============================================================================

pub async fn run_transfer_client(
    sink: Option<Arc<dyn TransferProgressSink>>,
    manager: Arc<TransferManager>,
    peer_ip: String,
    peer_port: u16,
    session_token: String,
    transfer_id: String,
    sender_device_id: String,
    file_paths: Vec<PathBuf>,
) -> Result<(), String> {
    let mut cancel_rx = manager.register_transfer(&transfer_id).await;

    if let Some(ref s) = sink {
        s.emit_status(TransferStatusEvent {
            transfer_id: transfer_id.clone(),
            status: "connecting".to_string(),
            error: None,
        });
    }

    let target_addr = format!("{}:{}", peer_ip, peer_port);
    let mut socket = tokio::select! {
        res = cancel_rx.recv() => {
            if res.is_ok() {
                manager.unregister_transfer(&transfer_id).await;
                return Err("Transfer cancelled before connection".to_string());
            } else {
                tokio::time::timeout(std::time::Duration::from_secs(8), TcpStream::connect(&target_addr))
                    .await
                    .map_err(|_| format!("Connection to peer at {} timed out. Ensure the target device has LifeSync open in File Sharing.", target_addr))?
                    .map_err(|e| format!("Failed to connect to peer at {}: {}. Ensure both devices are on the same Wi-Fi.", target_addr, e))?
            }
        }
        stream_res = tokio::time::timeout(std::time::Duration::from_secs(8), TcpStream::connect(&target_addr)) => {
            stream_res
                .map_err(|_| format!("Connection to peer at {} timed out. Ensure the target device has LifeSync open in File Sharing.", target_addr))?
                .map_err(|e| format!("Failed to connect to peer at {}: {}. Ensure both devices are on the same Wi-Fi.", target_addr, e))?
        }
    };

    if let Some(ref s) = sink {
        s.emit_status(TransferStatusEvent {
            transfer_id: transfer_id.clone(),
            status: "authenticating".to_string(),
            error: None,
        });
    }

    // 1. Handshake AUTH_REQ
    let auth_req = AuthReq {
        session_token,
        transfer_id: transfer_id.clone(),
        sender_device_id,
    };
    write_frame(&mut socket, OP_AUTH_REQ, &serde_json::to_vec(&auth_req).unwrap()).await?;

    let (resp_op, resp_payload) = read_frame(&mut socket).await?;
    if resp_op != OP_AUTH_RESP {
        manager.unregister_transfer(&transfer_id).await;
        return Err(format!("Expected AUTH_RESP, got 0x{:02x}", resp_op));
    }

    let auth_resp: AuthResp = serde_json::from_slice(&resp_payload)
        .map_err(|e| format!("Failed to parse AUTH_RESP: {}", e))?;

    if auth_resp.status != "ok" {
        manager.unregister_transfer(&transfer_id).await;
        return Err(format!(
            "Peer denied authentication: {}",
            auth_resp.reason.unwrap_or_default()
        ));
    }

    // 2. Iterate through files
    for (file_index, path) in file_paths.iter().enumerate() {
        let file_name = path
            .file_name()
            .and_then(|n| n.to_str())
            .unwrap_or("file")
            .to_string();

        if let Some(ref s) = sink {
            s.emit_progress(TransferProgressEvent {
                transfer_id: transfer_id.clone(),
                file_index: file_index as u32,
                file_name: file_name.clone(),
                bytes_transferred: 0,
                total_bytes: 0,
                speed_bps: 0,
                status: "verifying".to_string(), // hashing sender file first
            });
        }

        // Stream SHA-256 upfront to get expected hash and accurate 64-bit size
        let (expected_sha256, file_size) = compute_file_sha256(path)?;

        // Send FILE_HEADER
        let header = FileHeader {
            file_index: file_index as u32,
            file_name: file_name.clone(),
            file_size,
            expected_sha256: expected_sha256.clone(),
            mime_type: None,
        };
        write_frame(&mut socket, OP_FILE_HEADER, &serde_json::to_vec(&header).unwrap()).await?;

        // Await FILE_HEADER_ACK
        let (ack_op, ack_payload) = read_frame(&mut socket).await?;
        if ack_op == OP_CANCEL {
            manager.unregister_transfer(&transfer_id).await;
            return Err("Receiver cancelled transfer".to_string());
        }
        if ack_op != OP_FILE_HEADER_ACK {
            manager.unregister_transfer(&transfer_id).await;
            return Err(format!("Expected FILE_HEADER_ACK, got 0x{:02x}", ack_op));
        }

        let header_ack: FileHeaderAck = serde_json::from_slice(&ack_payload)
            .map_err(|e| format!("Failed to parse FILE_HEADER_ACK: {}", e))?;

        if header_ack.status != "accept" {
            manager.unregister_transfer(&transfer_id).await;
            return Err("Receiver rejected file transfer".to_string());
        }

        let resume_offset = header_ack.resume_offset.min(file_size);

        // Open local file and seek to resume_offset
        let mut file = TokioFile::open(path).await.map_err(|e| format!("Failed to open file for sending: {}", e))?;
        file.seek(SeekFrom::Start(resume_offset))
            .await
            .map_err(|e| format!("Failed to seek local file: {}", e))?;

        let mut current_offset = resume_offset;
        let mut last_progress_emit = Instant::now();
        let mut last_emit_bytes = current_offset;
        let mut buffer = vec![0u8; CHUNK_SIZE];

        while current_offset < file_size {
            tokio::select! {
                res = cancel_rx.recv() => {
                    if res.is_ok() {
                        let cancel_msg = CancelMsg { reason: "Transfer cancelled by sender".to_string() };
                        let _ = write_frame(&mut socket, OP_CANCEL, &serde_json::to_vec(&cancel_msg).unwrap()).await;
                        manager.unregister_transfer(&transfer_id).await;
                        return Err("Transfer cancelled by sender".to_string());
                    }
                }
                read_res = file.read(&mut buffer) => {
                    let n = read_res.map_err(|e| format!("Failed to read file chunk: {}", e))?;
                    if n == 0 {
                        break;
                    }

                    let chunk_payload = encode_chunk(file_index as u32, current_offset, &buffer[..n]);
                    write_frame(&mut socket, OP_CHUNK_DATA, &chunk_payload).await?;

                    // Await CHUNK_ACK
                    let (ack_op, ack_buf) = read_frame(&mut socket).await?;
                    if ack_op == OP_CANCEL {
                        manager.unregister_transfer(&transfer_id).await;
                        return Err("Receiver cancelled transfer".to_string());
                    } else if ack_op != OP_CHUNK_ACK {
                        manager.unregister_transfer(&transfer_id).await;
                        return Err(format!("Expected CHUNK_ACK, got 0x{:02x}", ack_op));
                    }

                    let _chunk_ack: ChunkAck = serde_json::from_slice(&ack_buf)
                        .map_err(|e| format!("Failed to parse CHUNK_ACK: {}", e))?;

                    current_offset += n as u64;

                    // Progress reporting
                    let now = Instant::now();
                    let elapsed = now.duration_since(last_progress_emit).as_secs_f64();
                    if elapsed >= 0.2 || current_offset >= file_size {
                        let speed = if elapsed > 0.0 {
                            ((current_offset.saturating_sub(last_emit_bytes)) as f64 / elapsed) as u64
                        } else {
                            0
                        };
                        last_progress_emit = now;
                        last_emit_bytes = current_offset;

                        if let Some(ref s) = sink {
                            s.emit_progress(TransferProgressEvent {
                                transfer_id: transfer_id.clone(),
                                file_index: file_index as u32,
                                file_name: file_name.clone(),
                                bytes_transferred: current_offset,
                                total_bytes: file_size,
                                speed_bps: speed,
                                status: "transferring".to_string(),
                            });
                        }
                    }
                }
            }
        }

        // Send FILE_FINISH
        let finish = FileFinish {
            file_index: file_index as u32,
            sha256: expected_sha256.clone(),
        };
        write_frame(&mut socket, OP_FILE_FINISH, &serde_json::to_vec(&finish).unwrap()).await?;

        // Mandatory Requirement: Display "Verifying", NOT "Completed"
        if let Some(ref s) = sink {
            s.emit_progress(TransferProgressEvent {
                transfer_id: transfer_id.clone(),
                file_index: file_index as u32,
                file_name: file_name.clone(),
                bytes_transferred: file_size,
                total_bytes: file_size,
                speed_bps: 0,
                status: "verifying".to_string(),
            });
        }

        // Await VERIFY_RESULT
        let (v_op, v_payload) = read_frame(&mut socket).await?;
        if v_op != OP_VERIFY_RESULT {
            manager.unregister_transfer(&transfer_id).await;
            return Err(format!("Expected VERIFY_RESULT, got 0x{:02x}", v_op));
        }

        let verify_result: VerifyResult = serde_json::from_slice(&v_payload)
            .map_err(|e| format!("Failed to parse VERIFY_RESULT: {}", e))?;

        if verify_result.status != "verified" {
            if let Some(ref s) = sink {
                s.emit_progress(TransferProgressEvent {
                    transfer_id: transfer_id.clone(),
                    file_index: file_index as u32,
                    file_name: file_name.clone(),
                    bytes_transferred: file_size,
                    total_bytes: file_size,
                    speed_bps: 0,
                    status: "failed".to_string(),
                });
            }
            manager.unregister_transfer(&transfer_id).await;
            return Err(format!(
                "File verification failed at receiver: {}",
                verify_result.error.unwrap_or_default()
            ));
        }

        if let Some(ref s) = sink {
            s.emit_progress(TransferProgressEvent {
                transfer_id: transfer_id.clone(),
                file_index: file_index as u32,
                file_name: file_name.clone(),
                bytes_transferred: file_size,
                total_bytes: file_size,
                speed_bps: 0,
                status: "completed".to_string(),
            });
        }
    }

    if let Some(ref s) = sink {
        s.emit_status(TransferStatusEvent {
            transfer_id: transfer_id.clone(),
            status: "completed".to_string(),
            error: None,
        });
    }

    manager.unregister_transfer(&transfer_id).await;
    Ok(())
}

// ============================================================================
// Tauri Commands
// ============================================================================

#[tauri::command]
pub fn file_transfer_get_local_ips() -> Result<Vec<String>, String> {
    let interfaces = list_afinet_netifas().map_err(|e| format!("Failed to list network interfaces: {}", e))?;
    let mut ips = Vec::new();
    for (_name, ip) in interfaces {
        if ip.is_ipv4() && !ip.is_loopback() {
            let ip_str = ip.to_string();
            if !ips.contains(&ip_str) {
                ips.push(ip_str);
            }
        }
    }
    // Also include loopback 127.0.0.1 for local testing if no physical IPs found
    if ips.is_empty() {
        ips.push("127.0.0.1".to_string());
    }
    Ok(ips)
}

#[tauri::command]
pub async fn file_transfer_start_server(
    app: AppHandle,
    state: tauri::State<'_, TransferState>,
    port: Option<u16>,
    session_token: String,
    transfer_id: String,
    save_dir: String,
) -> Result<u16, String> {
    let (tx, rx) = oneshot::channel();
    let manager = state.0.clone();
    let app_handle = app.clone();
    let save_dir_buf = if save_dir.trim().is_empty() {
        app.path()
            .download_dir()
            .unwrap_or_else(|_| PathBuf::from("."))
            .join("LifeSync")
    } else {
        PathBuf::from(save_dir)
    };
    let _ = fs::create_dir_all(&save_dir_buf);
    let sink = Arc::new(AppProgressSink(app.clone()));

    tokio::spawn(async move {
        if let Err(e) = run_transfer_server(
            Some(sink),
            manager,
            port,
            session_token,
            transfer_id.clone(),
            save_dir_buf,
            Some(tx),
        )
        .await
        {
            let _ = app_handle.emit(
                "file_transfer_status",
                TransferStatusEvent {
                    transfer_id,
                    status: "failed".to_string(),
                    error: Some(e),
                },
            );
        }
    });

    rx.await.map_err(|_| "Failed to receive bound server port".to_string())
}

#[tauri::command]
pub async fn file_transfer_stop_server(
    state: tauri::State<'_, TransferState>,
    transfer_id: String,
) -> Result<(), String> {
    state.0.cancel_transfer(&transfer_id).await;
    Ok(())
}

#[tauri::command]
pub async fn file_transfer_send_files(
    app: AppHandle,
    state: tauri::State<'_, TransferState>,
    peer_ip: String,
    peer_port: u16,
    session_token: String,
    transfer_id: String,
    sender_device_id: String,
    file_paths: Vec<String>,
) -> Result<(), String> {
    let manager = state.0.clone();
    let app_handle = app.clone();
    let paths: Vec<PathBuf> = file_paths.into_iter().map(PathBuf::from).collect();
    let sink = Arc::new(AppProgressSink(app.clone()));

    tokio::spawn(async move {
        if let Err(e) = run_transfer_client(
            Some(sink),
            manager,
            peer_ip,
            peer_port,
            session_token,
            transfer_id.clone(),
            sender_device_id,
            paths,
        )
        .await
        {
            let _ = app_handle.emit(
                "file_transfer_status",
                TransferStatusEvent {
                    transfer_id,
                    status: "failed".to_string(),
                    error: Some(e),
                },
            );
        }
    });

    Ok(())
}

#[tauri::command]
pub async fn file_transfer_cancel(
    state: tauri::State<'_, TransferState>,
    transfer_id: String,
) -> Result<(), String> {
    state.0.cancel_transfer(&transfer_id).await;
    Ok(())
}

#[tauri::command]
pub async fn file_transfer_pick_files() -> Result<Vec<PickedFileInfo>, String> {
    let files = FileDialog::new().pick_files();
    let mut result = Vec::new();
    if let Some(paths) = files {
        for path in paths {
            let metadata = fs::metadata(&path).map_err(|e| format!("Failed to read metadata: {}", e))?;
            let name = path
                .file_name()
                .and_then(|n| n.to_str())
                .unwrap_or("file")
                .to_string();
            let path_str = path.to_string_lossy().to_string();
            result.push(PickedFileInfo {
                path: path_str,
                name,
                size: metadata.len(),
            });
        }
    }
    Ok(result)
}

#[tauri::command]
pub async fn file_transfer_pick_save_dir() -> Result<Option<String>, String> {
    let folder = FileDialog::new().pick_folder();
    Ok(folder.map(|p| p.to_string_lossy().to_string()))
}

// ============================================================================
// UDP Discovery Implementation
// ============================================================================

pub async fn run_discovery(
    sink: Option<Arc<dyn TransferProgressSink>>,
    manager: Arc<TransferManager>,
    device_id: String,
    device_name: String,
    device_type: String,
    transfer_port: u16,
    listen_port: Option<u16>,
    target_port: Option<u16>,
) -> Result<(), String> {
    let port = listen_port.unwrap_or(DISCOVERY_PORT);
    let broadcast_target_port = target_port.unwrap_or(DISCOVERY_PORT);
    let socket = match tokio::net::UdpSocket::bind(format!("0.0.0.0:{}", port)).await {
        Ok(s) => s,
        Err(_) => {
            // Fallback to ephemeral port for sending broadcasts if fixed port is busy
            tokio::net::UdpSocket::bind("0.0.0.0:0")
                .await
                .map_err(|e| format!("Failed to bind discovery socket: {}", e))?
        }
    };
    let _ = socket.set_broadcast(true);
    let socket = Arc::new(socket);

    let (cancel_tx, mut cancel_rx) = broadcast::channel(4);
    manager.set_discovery_cancel(cancel_tx).await;

    let send_socket = socket.clone();
    let dev_id = device_id.clone();
    let dev_name = device_name.clone();
    let dev_type = device_type.clone();
    let mut cancel_rx_send = cancel_rx.resubscribe();

    // 1. Periodic Broadcaster
    tokio::spawn(async move {
        let mut interval = tokio::time::interval(std::time::Duration::from_millis(500));
        loop {
            tokio::select! {
                _ = cancel_rx_send.recv() => {
                    break;
                }
                _ = interval.tick() => {
                    let local_ips = match file_transfer_get_local_ips() {
                        Ok(ips) => ips,
                        Err(_) => vec!["127.0.0.1".to_string()],
                    };
                    let beacon = DiscoveryBeacon {
                        magic: DISCOVERY_MAGIC.to_string(),
                        version: 1,
                        device_id: dev_id.clone(),
                        device_name: dev_name.clone(),
                        device_type: dev_type.clone(),
                        transfer_port,
                        addresses: local_ips,
                    };
                    if let Ok(bytes) = serde_json::to_vec(&beacon) {
                        let _ = send_socket.send_to(&bytes, format!("255.255.255.255:{}", broadcast_target_port)).await;
                        let _ = send_socket.send_to(&bytes, format!("127.0.0.1:{}", broadcast_target_port)).await;
                    }
                }
            }
        }
    });

    // 2. Incoming Packet Receiver
    tokio::spawn(async move {
        let mut buf = [0u8; 4096];
        loop {
            tokio::select! {
                _ = cancel_rx.recv() => {
                    break;
                }
                res = socket.recv_from(&mut buf) => {
                    match res {
                        Ok((len, src_addr)) => {
                            if let Ok(beacon) = serde_json::from_slice::<DiscoveryBeacon>(&buf[..len]) {
                                if beacon.magic == DISCOVERY_MAGIC && beacon.device_id != device_id {
                                    let mut addresses = beacon.addresses;
                                    let src_ip = src_addr.ip().to_string();
                                    if !addresses.contains(&src_ip) {
                                        addresses.insert(0, src_ip);
                                    }
                                    let now_ms = std::time::SystemTime::now()
                                        .duration_since(std::time::UNIX_EPOCH)
                                        .map(|d| d.as_millis() as u64)
                                        .unwrap_or(0);

                                    let peer = DiscoveredPeer {
                                        device_id: beacon.device_id,
                                        device_name: beacon.device_name,
                                        device_type: beacon.device_type,
                                        transfer_port: beacon.transfer_port,
                                        addresses,
                                        last_seen_ms: now_ms,
                                    };

                                    if let Some(ref s) = sink {
                                        s.emit_peer_discovered(peer);
                                    }
                                }
                            }
                        }
                        Err(_) => {
                            break;
                        }
                    }
                }
            }
        }
    });

    Ok(())
}

#[tauri::command]
pub async fn file_transfer_start_discovery(
    app: AppHandle,
    state: tauri::State<'_, TransferState>,
    device_id: String,
    device_name: String,
    device_type: String,
    transfer_port: Option<u16>,
) -> Result<(), String> {
    let sink = Arc::new(AppProgressSink(app));
    let t_port = transfer_port.unwrap_or(DEFAULT_PORT);
    run_discovery(
        Some(sink),
        state.0.clone(),
        device_id,
        device_name,
        device_type,
        t_port,
        None,
        None,
    )
    .await
}

#[tauri::command]
pub async fn file_transfer_stop_discovery(
    state: tauri::State<'_, TransferState>,
) -> Result<bool, String> {
    Ok(state.0.stop_discovery().await)
}

// ============================================================================
// Unit and Integration Tests
// ============================================================================

#[cfg(test)]
mod tests {
    use super::*;
    use std::io::Cursor;
    use tempfile::tempdir;

    #[tokio::test]
    async fn test_frame_encode_decode() {
        let payload = b"Hello LifeSync!";
        let mut buf = Vec::new();
        write_frame(&mut buf, OP_AUTH_REQ, payload).await.expect("write frame");

        let mut cursor = Cursor::new(buf);
        let (opcode, read_payload) = read_frame(&mut cursor).await.expect("read frame");

        assert_eq!(opcode, OP_AUTH_REQ);
        assert_eq!(read_payload, payload);
    }

    #[test]
    fn test_chunk_encode_decode() {
        let chunk_data = b"Testing binary chunk payload";
        let encoded = encode_chunk(3, 1024, chunk_data);
        let (f_idx, offset, decoded_data) = decode_chunk(&encoded).expect("decode chunk");

        assert_eq!(f_idx, 3);
        assert_eq!(offset, 1024);
        assert_eq!(decoded_data, chunk_data);
    }

    #[test]
    fn test_filename_collision_resolution() {
        let dir = tempdir().expect("tempdir");
        let dir_path = dir.path();

        let f1 = dir_path.join("document.txt");
        File::create(&f1).unwrap();

        let resolved_1 = resolve_filename_collision(dir_path, "document.txt");
        assert_eq!(resolved_1, dir_path.join("document (1).txt"));

        File::create(&resolved_1).unwrap();
        let resolved_2 = resolve_filename_collision(dir_path, "document.txt");
        assert_eq!(resolved_2, dir_path.join("document (2).txt"));
    }

    #[test]
    fn test_streaming_sha256() {
        let dir = tempdir().expect("tempdir");
        let file_path = dir.path().join("test_file.bin");
        let data = b"LifeSync secure direct file transfer streaming SHA-256 test";
        fs::write(&file_path, data).unwrap();

        let (hash, size) = compute_file_sha256(&file_path).expect("hash");
        assert_eq!(size, data.len() as u64);

        let mut hasher = Sha256::new();
        hasher.update(data);
        let expected = hex::encode(hasher.finalize());
        assert_eq!(hash, expected);
    }

    #[tokio::test]
    async fn test_loopback_transfer_success() {
        let dir = tempdir().expect("tempdir");
        let sender_dir = dir.path().join("sender");
        let receiver_dir = dir.path().join("receiver");
        fs::create_dir_all(&sender_dir).unwrap();
        fs::create_dir_all(&receiver_dir).unwrap();

        let test_file = sender_dir.join("sample.txt");
        let content = b"This is a test file for loopback direct file transfer verification.";
        fs::write(&test_file, content).unwrap();

        let manager = Arc::new(TransferManager::new());
        let session_token = "secure_test_token_123456789".to_string();
        let transfer_id = "test-transfer-id-001".to_string();

        let (port_tx, port_rx) = oneshot::channel();
        let s_mgr = manager.clone();
        let s_tok = session_token.clone();
        let s_id = transfer_id.clone();
        let s_save = receiver_dir.clone();

        // Spawn server on dynamic port (0)
        let server_handle = tokio::spawn(async move {
            run_transfer_server(None, s_mgr, Some(0), s_tok, s_id, s_save, Some(port_tx)).await
        });

        let server_port = port_rx.await.expect("port");

        // Run client
        let c_mgr = manager.clone();
        let client_res = run_transfer_client(
            None,
            c_mgr,
            "127.0.0.1".to_string(),
            server_port,
            session_token,
            transfer_id,
            "sender-dev-1".to_string(),
            vec![test_file],
        )
        .await;

        assert!(client_res.is_ok(), "Client transfer should succeed: {:?}", client_res);
        server_handle.await.unwrap().expect("Server should finish cleanly");

        // Verify receiver file
        let received_path = receiver_dir.join("sample.txt");
        assert!(received_path.exists(), "Received file must exist");
        let received_content = fs::read(received_path).unwrap();
        assert_eq!(received_content, content);
    }
}
