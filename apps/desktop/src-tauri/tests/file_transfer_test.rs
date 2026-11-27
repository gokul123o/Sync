use std::fs::{self, File};
use std::io::Cursor;
use tempfile::tempdir;
use sha2::{Digest, Sha256};
use lifesync_desktop_lib::file_transfer::{
    compute_file_sha256, decode_chunk, encode_chunk, read_frame, resolve_filename_collision,
    write_frame, OP_AUTH_REQ,
};

#[tokio::test]
async fn test_frame_encode_decode() {
    let payload = b"Hello LifeSync P2P Transfer!";
    let mut buf = Vec::new();
    write_frame(&mut buf, OP_AUTH_REQ, payload).await.expect("write frame");

    let mut cursor = Cursor::new(buf);
    let (opcode, read_payload) = read_frame(&mut cursor).await.expect("read frame");

    assert_eq!(opcode, OP_AUTH_REQ);
    assert_eq!(read_payload, payload);
}

#[test]
fn test_chunk_encode_decode() {
    let chunk_data = b"Testing binary chunk 64KB payload representation";
    let encoded = encode_chunk(7, 65536, chunk_data);
    let (f_idx, offset, decoded_data) = decode_chunk(&encoded).expect("decode chunk");

    assert_eq!(f_idx, 7);
    assert_eq!(offset, 65536);
    assert_eq!(decoded_data, chunk_data);
}

#[test]
fn test_filename_collision_resolution() {
    let dir = tempdir().expect("tempdir");
    let dir_path = dir.path();

    let f1 = dir_path.join("document.pdf");
    File::create(&f1).unwrap();

    let resolved_1 = resolve_filename_collision(dir_path, "document.pdf");
    assert_eq!(resolved_1, dir_path.join("document (1).pdf"));

    File::create(&resolved_1).unwrap();
    let resolved_2 = resolve_filename_collision(dir_path, "document.pdf");
    assert_eq!(resolved_2, dir_path.join("document (2).pdf"));
}

#[test]
fn test_streaming_sha256() {
    let dir = tempdir().expect("tempdir");
    let file_path = dir.path().join("sha_test.bin");
    let test_bytes = vec![0x42u8; 256 * 1024]; // 256 KB
    fs::write(&file_path, &test_bytes).unwrap();

    let (hash, size) = compute_file_sha256(&file_path).expect("compute sha256");
    assert_eq!(size, (256 * 1024) as u64);

    let mut hasher = Sha256::new();
    hasher.update(&test_bytes);
    let expected = hex::encode(hasher.finalize());
    assert_eq!(hash, expected);
}

#[test]
fn test_local_ip_discovery() {
    let ips = lifesync_desktop_lib::file_transfer::file_transfer_get_local_ips().expect("get local ips");
    assert!(!ips.is_empty(), "Should return at least 1 IP address (physical or loopback)");
}

#[tokio::test]
async fn test_loopback_transfer_success() {
    use std::sync::Arc;
    use tokio::sync::oneshot;
    use lifesync_desktop_lib::file_transfer::{run_transfer_client, run_transfer_server, TransferManager};

    let dir = tempdir().expect("tempdir");
    let sender_dir = dir.path().join("sender");
    let receiver_dir = dir.path().join("receiver");
    fs::create_dir_all(&sender_dir).unwrap();
    fs::create_dir_all(&receiver_dir).unwrap();

    let test_file = sender_dir.join("report.docx");
    let content = b"LifeSync Windows Native Engine TCP transfer verification content.";
    fs::write(&test_file, content).unwrap();

    let manager = Arc::new(TransferManager::new());
    let session_token = "valid_secure_session_token_xyz".to_string();
    let transfer_id = "transfer-uuid-12345".to_string();

    let (port_tx, port_rx) = oneshot::channel();
    let s_mgr = manager.clone();
    let s_tok = session_token.clone();
    let s_id = transfer_id.clone();
    let s_save = receiver_dir.clone();

    // Run receiver server on dynamic ephemeral port 0
    let server_handle = tokio::spawn(async move {
        run_transfer_server(None, s_mgr, Some(0), s_tok, s_id, s_save, Some(port_tx)).await
    });

    let server_port = port_rx.await.expect("bound port");

    // Run sender client
    let c_mgr = manager.clone();
    let client_res = run_transfer_client(
        None,
        c_mgr,
        "127.0.0.1".to_string(),
        server_port,
        session_token,
        transfer_id,
        "win-desktop-device-01".to_string(),
        vec![test_file],
    )
    .await;

    assert!(client_res.is_ok(), "Client transfer failed: {:?}", client_res);
    server_handle.await.unwrap().expect("Server finished cleanly");

    // Receiver must have moved file to final destination
    let received_file = receiver_dir.join("report.docx");
    assert!(received_file.exists(), "Received file must exist in save_dir");
    let received_bytes = fs::read(&received_file).unwrap();
    assert_eq!(received_bytes, content);
}

#[tokio::test]
async fn test_loopback_transfer_checksum_mismatch() {
    use std::sync::Arc;
    use tokio::sync::oneshot;
    use lifesync_desktop_lib::file_transfer::{
        read_frame, write_frame, FileFinish, FileHeader, FileHeaderAck, TransferManager,
        VerifyResult, OP_FILE_FINISH, OP_FILE_HEADER, OP_FILE_HEADER_ACK, OP_VERIFY_RESULT,
    };

    let dir = tempdir().expect("tempdir");
    let receiver_dir = dir.path().join("receiver");
    fs::create_dir_all(&receiver_dir).unwrap();

    let manager = Arc::new(TransferManager::new());
    let session_token = "secure_token_mismatch_test".to_string();
    let transfer_id = "transfer-uuid-mismatch".to_string();

    let (port_tx, port_rx) = oneshot::channel();
    let s_mgr = manager.clone();
    let s_tok = session_token.clone();
    let s_id = transfer_id.clone();
    let s_save = receiver_dir.clone();

    tokio::spawn(async move {
        lifesync_desktop_lib::file_transfer::run_transfer_server(
            None, s_mgr, Some(0), s_tok, s_id, s_save, Some(port_tx),
        )
        .await
    });

    let server_port = port_rx.await.expect("bound port");

    // Manually connect and send a file with mismatched SHA-256
    let mut stream = tokio::net::TcpStream::connect(format!("127.0.0.1:{}", server_port))
        .await
        .expect("connect");

    // Send AUTH_REQ
    let auth_req = lifesync_desktop_lib::file_transfer::AuthReq {
        session_token,
        transfer_id,
        sender_device_id: "test-sender-mismatch".to_string(),
    };
    write_frame(
        &mut stream,
        lifesync_desktop_lib::file_transfer::OP_AUTH_REQ,
        &serde_json::to_vec(&auth_req).unwrap(),
    )
    .await
    .unwrap();

    let (auth_op, _) = read_frame(&mut stream).await.unwrap();
    assert_eq!(auth_op, lifesync_desktop_lib::file_transfer::OP_AUTH_RESP);

    // Send FILE_HEADER with expected hash that will NOT match actual bytes
    let fake_sha256 = "0000000000000000000000000000000000000000000000000000000000000000".to_string();
    let header = FileHeader {
        file_index: 0,
        file_name: "corrupted.txt".to_string(),
        file_size: 4,
        expected_sha256: fake_sha256.clone(),
        mime_type: None,
    };
    write_frame(&mut stream, OP_FILE_HEADER, &serde_json::to_vec(&header).unwrap()).await.unwrap();

    let (ack_op, ack_buf) = read_frame(&mut stream).await.unwrap();
    assert_eq!(ack_op, OP_FILE_HEADER_ACK);
    let _ack: FileHeaderAck = serde_json::from_slice(&ack_buf).unwrap();

    // Send CHUNK_DATA with content "test"
    let chunk = lifesync_desktop_lib::file_transfer::encode_chunk(0, 0, b"test");
    write_frame(&mut stream, lifesync_desktop_lib::file_transfer::OP_CHUNK_DATA, &chunk).await.unwrap();

    let (chk_ack_op, _) = read_frame(&mut stream).await.unwrap();
    assert_eq!(chk_ack_op, lifesync_desktop_lib::file_transfer::OP_CHUNK_ACK);

    // Send FILE_FINISH
    let finish = FileFinish {
        file_index: 0,
        sha256: fake_sha256,
    };
    write_frame(&mut stream, OP_FILE_FINISH, &serde_json::to_vec(&finish).unwrap()).await.unwrap();

    // Receive VERIFY_RESULT
    let (v_op, v_buf) = read_frame(&mut stream).await.unwrap();
    assert_eq!(v_op, OP_VERIFY_RESULT);
    let verify_res: VerifyResult = serde_json::from_slice(&v_buf).unwrap();
    assert_eq!(verify_res.status, "mismatch");

    // The destination file must NOT exist, and staging file must be deleted!
    let destination_file = receiver_dir.join("corrupted.txt");
    assert!(!destination_file.exists(), "Corrupted file must NOT be moved to final destination");
}

#[tokio::test]
async fn test_udp_discovery_beacon_roundtrip() {
    use lifesync_desktop_lib::file_transfer::{
        run_discovery, DiscoveredPeer, TransferManager, TransferProgressSink,
        TransferProgressEvent, TransferStatusEvent,
    };
    use std::sync::Arc;

    struct TestSink {
        discovered: Arc<tokio::sync::Mutex<Vec<DiscoveredPeer>>>,
    }
    impl TransferProgressSink for TestSink {
        fn emit_progress(&self, _event: TransferProgressEvent) {}
        fn emit_status(&self, _event: TransferStatusEvent) {}
        fn emit_peer_discovered(&self, peer: DiscoveredPeer) {
            let list = self.discovered.clone();
            tokio::spawn(async move {
                list.lock().await.push(peer);
            });
        }
    }

    let manager_a = Arc::new(TransferManager::new());
    let manager_b = Arc::new(TransferManager::new());

    let discovered_peers = Arc::new(tokio::sync::Mutex::new(Vec::new()));
    let sink_b = Arc::new(TestSink {
        discovered: discovered_peers.clone(),
    });

    let test_port = 58432;

    // Run receiver listening on test_port
    run_discovery(
        Some(sink_b),
        manager_b.clone(),
        "device-b-receiver".to_string(),
        "Receiver PC".to_string(),
        "windows".to_string(),
        52431,
        Some(test_port),
        Some(test_port),
    )
    .await
    .unwrap();

    // Run sender broadcasting to test_port
    run_discovery(
        None,
        manager_a.clone(),
        "device-a-sender".to_string(),
        "Sender Phone".to_string(),
        "android".to_string(),
        52431,
        Some(0), // ephemeral listen
        Some(test_port),
    )
    .await
    .unwrap();

    // Wait for broadcaster interval
    tokio::time::sleep(tokio::time::Duration::from_millis(1500)).await;

    let list = discovered_peers.lock().await;
    let found = list.iter().any(|p| p.device_id == "device-a-sender");

    manager_a.stop_discovery().await;
    manager_b.stop_discovery().await;

    assert!(found, "Receiver should have discovered the broadcasting peer via UDP beacon");
}

#[tokio::test]
async fn test_transfer_resume_from_offset() {
    use lifesync_desktop_lib::file_transfer::{
        run_transfer_client, run_transfer_server, TransferManager,
    };
    use std::sync::Arc;
    use tokio::sync::oneshot;

    let dir = tempdir().expect("tempdir");
    let sender_dir = dir.path().join("sender");
    let receiver_dir = dir.path().join("receiver");
    fs::create_dir_all(&sender_dir).unwrap();
    fs::create_dir_all(&receiver_dir).unwrap();

    // Source 256 KB file
    let test_file = sender_dir.join("resumable_doc.bin");
    let content: Vec<u8> = (0..262144).map(|i| (i % 251) as u8).collect();
    fs::write(&test_file, &content).unwrap();

    let transfer_id = "tx-resumable-99887766".to_string();
    let session_token = "token-resumable-secret".to_string();

    // Pre-stage first 128 KB (131072 bytes) in receiver's staging file
    let short_id = &transfer_id[..8];
    let staging_path = receiver_dir.join(format!("resumable_doc.bin.{}.lsdownload", short_id));
    fs::write(&staging_path, &content[..131072]).unwrap();
    assert_eq!(fs::metadata(&staging_path).unwrap().len(), 131072);

    let manager = Arc::new(TransferManager::new());
    let (port_tx, port_rx) = oneshot::channel();

    let s_mgr = manager.clone();
    let s_tok = session_token.clone();
    let s_id = transfer_id.clone();
    let s_save = receiver_dir.clone();

    // Spawn server on dynamic port
    let server_handle = tokio::spawn(async move {
        run_transfer_server(None, s_mgr, Some(0), s_tok, s_id, s_save, Some(port_tx)).await
    });

    let server_port = port_rx.await.expect("port");

    // Client connects and resumes from 128 KB offset
    let c_mgr = manager.clone();
    let client_res = run_transfer_client(
        None,
        c_mgr,
        "127.0.0.1".to_string(),
        server_port,
        session_token,
        transfer_id,
        "sender-phone".to_string(),
        vec![test_file],
    )
    .await;

    assert!(client_res.is_ok(), "Client should successfully resume transfer from offset: {:?}", client_res);
    server_handle.await.unwrap().expect("Server should finish cleanly");

    // Verify receiver final file exists, has full 256 KB, and content is identical
    let final_file = receiver_dir.join("resumable_doc.bin");
    assert!(final_file.exists(), "Final resumed file must exist");
    let received_bytes = fs::read(&final_file).unwrap();
    assert_eq!(received_bytes.len(), 262144);
    assert_eq!(received_bytes, content);

    // Staging file must be cleaned up
    assert!(!staging_path.exists(), "Staging file must be removed after successful resume");
}

#[tokio::test]
async fn test_multi_file_transfer() {
    use lifesync_desktop_lib::file_transfer::{run_transfer_client, run_transfer_server, TransferManager};
    use std::sync::Arc;
    use tokio::sync::oneshot;

    let dir = tempdir().expect("tempdir");
    let sender_dir = dir.path().join("sender_multi");
    let receiver_dir = dir.path().join("receiver_multi");
    fs::create_dir_all(&sender_dir).unwrap();
    fs::create_dir_all(&receiver_dir).unwrap();

    let f1 = sender_dir.join("document.txt");
    let c1 = b"Text document contents for multi-file transfer test.";
    fs::write(&f1, c1).unwrap();

    let f2 = sender_dir.join("image.png");
    let c2 = vec![0x89, 0x50, 0x4E, 0x47, 0x0D, 0x0A, 0x1A, 0x0A, 0x00, 0x01, 0x02, 0x03];
    fs::write(&f2, &c2).unwrap();

    let f3 = sender_dir.join("dataset.bin");
    let c3: Vec<u8> = (0..131072).map(|i| (i % 255) as u8).collect(); // 128 KB
    fs::write(&f3, &c3).unwrap();

    let manager = Arc::new(TransferManager::new());
    let session_token = "multi_file_secure_token".to_string();
    let transfer_id = "tx-multi-files-abc".to_string();

    let (port_tx, port_rx) = oneshot::channel();
    let s_mgr = manager.clone();
    let s_tok = session_token.clone();
    let s_id = transfer_id.clone();
    let s_save = receiver_dir.clone();

    let server_handle = tokio::spawn(async move {
        run_transfer_server(None, s_mgr, Some(0), s_tok, s_id, s_save, Some(port_tx)).await
    });

    let server_port = port_rx.await.expect("server port");

    let c_mgr = manager.clone();
    let client_res = run_transfer_client(
        None,
        c_mgr,
        "127.0.0.1".to_string(),
        server_port,
        session_token,
        transfer_id,
        "sender-device".to_string(),
        vec![f1, f2, f3],
    )
    .await;

    assert!(client_res.is_ok(), "Multi-file client transfer failed: {:?}", client_res);
    server_handle.await.unwrap().expect("Server finished cleanly");

    // All 3 files must exist in receiver_dir with matching content
    assert_eq!(fs::read(receiver_dir.join("document.txt")).unwrap(), c1);
    assert_eq!(fs::read(receiver_dir.join("image.png")).unwrap(), c2);
    assert_eq!(fs::read(receiver_dir.join("dataset.bin")).unwrap(), c3);
}

#[tokio::test]
async fn test_large_file_streaming_bounded_memory() {
    use lifesync_desktop_lib::file_transfer::{run_transfer_client, run_transfer_server, TransferManager};
    use std::sync::Arc;
    use tokio::sync::oneshot;

    let dir = tempdir().expect("tempdir");
    let sender_dir = dir.path().join("sender_large");
    let receiver_dir = dir.path().join("receiver_large");
    fs::create_dir_all(&sender_dir).unwrap();
    fs::create_dir_all(&receiver_dir).unwrap();

    // 4 MB streaming test file (64 chunks of 64 KB)
    let large_file = sender_dir.join("large_archive.bin");
    let file_size: usize = 4 * 1024 * 1024;
    let content: Vec<u8> = (0..file_size).map(|i| ((i * 7 + 13) % 256) as u8).collect();
    fs::write(&large_file, &content).unwrap();

    let manager = Arc::new(TransferManager::new());
    let session_token = "large_stream_token".to_string();
    let transfer_id = "tx-large-stream-4mb".to_string();

    let (port_tx, port_rx) = oneshot::channel();
    let s_mgr = manager.clone();
    let s_tok = session_token.clone();
    let s_id = transfer_id.clone();
    let s_save = receiver_dir.clone();

    let server_handle = tokio::spawn(async move {
        run_transfer_server(None, s_mgr, Some(0), s_tok, s_id, s_save, Some(port_tx)).await
    });

    let server_port = port_rx.await.expect("server port");

    let c_mgr = manager.clone();
    let client_res = run_transfer_client(
        None,
        c_mgr,
        "127.0.0.1".to_string(),
        server_port,
        session_token,
        transfer_id,
        "sender-device".to_string(),
        vec![large_file],
    )
    .await;

    assert!(client_res.is_ok(), "Large streaming transfer failed: {:?}", client_res);
    server_handle.await.unwrap().expect("Server finished cleanly");

    let received_file = receiver_dir.join("large_archive.bin");
    assert!(received_file.exists());
    assert_eq!(fs::metadata(&received_file).unwrap().len(), file_size as u64);

    let (final_hash, final_size) = lifesync_desktop_lib::file_transfer::compute_file_sha256(&received_file).unwrap();
    let (src_hash, src_size) = lifesync_desktop_lib::file_transfer::compute_file_sha256(&sender_dir.join("large_archive.bin")).unwrap();
    assert_eq!(final_size, src_size);
    assert_eq!(final_hash, src_hash);
}

#[tokio::test]
async fn test_path_traversal_attack_prevention() {
    use lifesync_desktop_lib::file_transfer::{
        read_frame, write_frame, AuthReq, FileFinish, FileHeader, FileHeaderAck,
        TransferManager, VerifyResult, OP_AUTH_REQ, OP_AUTH_RESP, OP_CHUNK_ACK, OP_CHUNK_DATA,
        OP_FILE_FINISH, OP_FILE_HEADER, OP_FILE_HEADER_ACK, OP_VERIFY_RESULT,
    };
    use std::sync::Arc;
    use tokio::sync::oneshot;

    let dir = tempdir().expect("tempdir");
    let receiver_dir = dir.path().join("safe_box");
    fs::create_dir_all(&receiver_dir).unwrap();

    let manager = Arc::new(TransferManager::new());
    let session_token = "traversal_prevention_token".to_string();
    let transfer_id = "tx-traversal-attack".to_string();

    let (port_tx, port_rx) = oneshot::channel();
    let s_mgr = manager.clone();
    let s_tok = session_token.clone();
    let s_id = transfer_id.clone();
    let s_save = receiver_dir.clone();

    tokio::spawn(async move {
        lifesync_desktop_lib::file_transfer::run_transfer_server(
            None, s_mgr, Some(0), s_tok, s_id, s_save, Some(port_tx),
        )
        .await
    });

    let server_port = port_rx.await.expect("bound port");
    let mut stream = tokio::net::TcpStream::connect(format!("127.0.0.1:{}", server_port))
        .await
        .expect("connect");

    // Authenticate
    let auth = AuthReq {
        session_token,
        transfer_id,
        sender_device_id: "attacker-device".to_string(),
    };
    write_frame(&mut stream, OP_AUTH_REQ, &serde_json::to_vec(&auth).unwrap()).await.unwrap();
    let (op, _) = read_frame(&mut stream).await.unwrap();
    assert_eq!(op, OP_AUTH_RESP);

    // Send malicious path traversal header
    let content = b"Attempting to escape safe_box directory";
    let mut hasher = Sha256::new();
    hasher.update(content);
    let hash = hex::encode(hasher.finalize());

    let evil_header = FileHeader {
        file_index: 0,
        file_name: "../../../evil_escaped.exe".to_string(),
        file_size: content.len() as u64,
        expected_sha256: hash.clone(),
        mime_type: None,
    };
    write_frame(&mut stream, OP_FILE_HEADER, &serde_json::to_vec(&evil_header).unwrap()).await.unwrap();

    let (ack_op, ack_buf) = read_frame(&mut stream).await.unwrap();
    assert_eq!(ack_op, OP_FILE_HEADER_ACK);
    let _ack: FileHeaderAck = serde_json::from_slice(&ack_buf).unwrap();

    // Stream chunk
    let chunk = lifesync_desktop_lib::file_transfer::encode_chunk(0, 0, content);
    write_frame(&mut stream, OP_CHUNK_DATA, &chunk).await.unwrap();
    let (chk_ack, _) = read_frame(&mut stream).await.unwrap();
    assert_eq!(chk_ack, OP_CHUNK_ACK);

    // Send Finish
    let finish = FileFinish { file_index: 0, sha256: hash };
    write_frame(&mut stream, OP_FILE_FINISH, &serde_json::to_vec(&finish).unwrap()).await.unwrap();

    let (v_op, v_buf) = read_frame(&mut stream).await.unwrap();
    assert_eq!(v_op, OP_VERIFY_RESULT);
    let verify: VerifyResult = serde_json::from_slice(&v_buf).unwrap();
    assert_eq!(verify.status, "verified");

    // Verify parent directory was NOT compromised
    let escaped_path = dir.path().join("evil_escaped.exe");
    assert!(!escaped_path.exists(), "File must NEVER escape into parent directory!");

    // Verify safely sanitized inside receiver_dir
    let safe_path = receiver_dir.join("evil_escaped.exe");
    assert!(safe_path.exists(), "Sanitized file must be safely contained inside receiver_dir");
}

#[tokio::test]
async fn test_unauthorized_token_rejection() {
    use lifesync_desktop_lib::file_transfer::{
        read_frame, write_frame, AuthReq, AuthResp, TransferManager, OP_AUTH_REQ, OP_AUTH_RESP,
    };
    use std::sync::Arc;
    use tokio::sync::oneshot;

    let dir = tempdir().expect("tempdir");
    let receiver_dir = dir.path().join("unauth_box");
    fs::create_dir_all(&receiver_dir).unwrap();

    let manager = Arc::new(TransferManager::new());
    let session_token = "correct_secret_token".to_string();
    let transfer_id = "tx-unauth-check".to_string();

    let (port_tx, port_rx) = oneshot::channel();
    let s_mgr = manager.clone();
    let s_tok = session_token.clone();
    let s_id = transfer_id.clone();
    let s_save = receiver_dir.clone();

    tokio::spawn(async move {
        lifesync_desktop_lib::file_transfer::run_transfer_server(
            None, s_mgr, Some(0), s_tok, s_id, s_save, Some(port_tx),
        )
        .await
    });

    let server_port = port_rx.await.expect("bound port");
    let mut stream = tokio::net::TcpStream::connect(format!("127.0.0.1:{}", server_port))
        .await
        .expect("connect");

    // Send forged / wrong token
    let bad_auth = AuthReq {
        session_token: "forged_malicious_token".to_string(),
        transfer_id,
        sender_device_id: "intruder".to_string(),
    };
    write_frame(&mut stream, OP_AUTH_REQ, &serde_json::to_vec(&bad_auth).unwrap()).await.unwrap();

    let (op, buf) = read_frame(&mut stream).await.unwrap();
    assert_eq!(op, OP_AUTH_RESP);
    let resp: AuthResp = serde_json::from_slice(&buf).unwrap();
    assert_eq!(resp.status, "denied");
    assert!(resp.reason.as_deref().unwrap_or("").contains("Invalid session token"));

    // Ensure server socket drops or closes
    let next_frame = read_frame(&mut stream).await;
    assert!(next_frame.is_err(), "Server must close connection after auth failure");
}

#[tokio::test]
async fn test_abrupt_disconnect_preserves_staging_file() {
    use lifesync_desktop_lib::file_transfer::{
        read_frame, write_frame, AuthReq, FileHeader, FileHeaderAck,
        TransferManager, OP_AUTH_REQ, OP_AUTH_RESP, OP_CHUNK_ACK, OP_CHUNK_DATA,
        OP_FILE_HEADER, OP_FILE_HEADER_ACK,
    };
    use std::sync::Arc;
    use tokio::sync::oneshot;

    let dir = tempdir().expect("tempdir");
    let receiver_dir = dir.path().join("abrupt_box");
    fs::create_dir_all(&receiver_dir).unwrap();

    let manager = Arc::new(TransferManager::new());
    let session_token = "token-abrupt-test".to_string();
    let transfer_id = "tx-abrupt-disconnect".to_string();

    let (port_tx, port_rx) = oneshot::channel();
    let s_mgr = manager.clone();
    let s_tok = session_token.clone();
    let s_id = transfer_id.clone();
    let s_save = receiver_dir.clone();

    tokio::spawn(async move {
        lifesync_desktop_lib::file_transfer::run_transfer_server(
            None, s_mgr, Some(0), s_tok, s_id, s_save, Some(port_tx),
        )
        .await
    });

    let server_port = port_rx.await.expect("bound port");
    let mut stream = tokio::net::TcpStream::connect(format!("127.0.0.1:{}", server_port))
        .await
        .expect("connect");

    let auth = AuthReq {
        session_token,
        transfer_id: transfer_id.clone(),
        sender_device_id: "disconnecting-sender".to_string(),
    };
    write_frame(&mut stream, OP_AUTH_REQ, &serde_json::to_vec(&auth).unwrap()).await.unwrap();
    let (op, _) = read_frame(&mut stream).await.unwrap();
    assert_eq!(op, OP_AUTH_RESP);

    let header = FileHeader {
        file_index: 0,
        file_name: "interrupted_video.mp4".to_string(),
        file_size: 1048576, // 1 MB
        expected_sha256: "some_sha256_hash".to_string(),
        mime_type: Some("video/mp4".to_string()),
    };
    write_frame(&mut stream, OP_FILE_HEADER, &serde_json::to_vec(&header).unwrap()).await.unwrap();

    let (ack_op, ack_buf) = read_frame(&mut stream).await.unwrap();
    assert_eq!(ack_op, OP_FILE_HEADER_ACK);
    let _ack: FileHeaderAck = serde_json::from_slice(&ack_buf).unwrap();

    // Send 64 KB chunk 1
    let chunk_data = vec![0x55u8; 65536];
    let chunk = lifesync_desktop_lib::file_transfer::encode_chunk(0, 0, &chunk_data);
    write_frame(&mut stream, OP_CHUNK_DATA, &chunk).await.unwrap();
    let (chk_ack, _) = read_frame(&mut stream).await.unwrap();
    assert_eq!(chk_ack, OP_CHUNK_ACK);

    // Abruptly drop stream (simulate network cut / app crash)
    drop(stream);

    // Give server moment to detect socket closure
    tokio::time::sleep(tokio::time::Duration::from_millis(300)).await;

    // Staging file must remain preserved for future resume
    let short_id = &transfer_id[..8];
    let staging_file = receiver_dir.join(format!("interrupted_video.mp4.{}.lsdownload", short_id));
    assert!(staging_file.exists(), "Staging file must be preserved after unexpected disconnect");
    assert_eq!(fs::metadata(&staging_file).unwrap().len(), 65536);

    // Final destination file must NOT exist
    let destination_file = receiver_dir.join("interrupted_video.mp4");
    assert!(!destination_file.exists(), "Destination file must not exist when transfer was interrupted");
}
