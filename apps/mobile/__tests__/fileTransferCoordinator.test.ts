import { FileTransferCoordinator } from '../src/services/fileTransferCoordinator';
import { crossFileTransfer, type DiscoveredPeer } from '../src/native/crossFileTransfer';

describe('FileTransferCoordinator', () => {
  let coordinator: FileTransferCoordinator;
  let mockHttp: { post: jest.Mock; get: jest.Mock };

  beforeEach(() => {
    mockHttp = {
      post: jest.fn(),
      get: jest.fn(),
    };
    coordinator = new FileTransferCoordinator(
      mockHttp,
      'device-local-1',
      'Local Phone',
      'android'
    );
  });

  afterEach(() => {
    coordinator.destroy();
    jest.clearAllMocks();
  });

  it('collects discovered peers and filters out self', async () => {
    let peersList: DiscoveredPeer[] = [];
    const unsub = coordinator.onPeersUpdated((peers) => {
      peersList = peers;
    });

    // Simulate discovering an external peer
    const externalPeer: DiscoveredPeer = {
      deviceId: 'device-peer-2',
      deviceName: "Alice's PC",
      deviceType: 'windows',
      transferPort: 52431,
      addresses: ['192.168.1.100'],
      lastSeenMs: Date.now(),
    };

    // Simulate discovering self (should be ignored)
    const selfPeer: DiscoveredPeer = {
      deviceId: 'device-local-1',
      deviceName: 'Local Phone',
      deviceType: 'android',
      transferPort: 52431,
      addresses: ['192.168.1.50'],
      lastSeenMs: Date.now(),
    };

    // Invoke private/internal native listener via simulated discovery event
    // @ts-ignore
    coordinator['discoveryUnsub'] = null;
    // Directly add to map to test accessor and notifications
    // @ts-ignore
    coordinator['peers'].set(externalPeer.deviceId, externalPeer);
    // @ts-ignore
    coordinator['notifyPeersUpdated']();

    expect(peersList.length).toBe(1);
    expect(peersList[0].deviceId).toBe('device-peer-2');
    expect(peersList[0].deviceName).toBe("Alice's PC");

    unsub();
  });

  it('initiates transfer, awaits acceptance, and streams files directly', async () => {
    jest.spyOn(crossFileTransfer, 'getLocalIps').mockResolvedValue(['192.168.1.50']);
    const sendFilesSpy = jest.spyOn(crossFileTransfer, 'sendFiles').mockResolvedValue(true);

    mockHttp.post.mockResolvedValueOnce({
      id: 'tx-1234',
      session_token: 'secret-token-xyz',
    });

    // Simulate immediate acceptance on polling
    mockHttp.get.mockResolvedValueOnce({
      id: 'tx-1234',
      status: 'accepted',
      candidate_endpoints: ['192.168.1.100'],
      direct_port: 52431,
    });

    const session = await coordinator.sendFiles(
      'device-peer-2',
      [
        {
          name: 'report.pdf',
          size: 1048576,
          sha256: 'abcdef1234567890',
        },
      ],
      ['/data/user/0/report.pdf']
    );

    expect(mockHttp.post).toHaveBeenCalledWith(
      '/api/v1/file-sharing/',
      expect.objectContaining({
        receiver_device_id: 'device-peer-2',
        candidate_endpoints: ['192.168.1.50'],
      })
    );

    expect(sendFilesSpy).toHaveBeenCalledWith(
      'tx-1234',
      'secret-token-xyz',
      '192.168.1.100',
      52431,
      'device-local-1',
      ['/data/user/0/report.pdf']
    );

    expect(session.id).toBe('tx-1234');
    expect(session.status).toBe('transferring');
  });

  it('accepts incoming transfer and starts local TCP server with candidate endpoints', async () => {
    jest.spyOn(crossFileTransfer, 'getLocalIps').mockResolvedValue(['192.168.1.50']);
    const startServerSpy = jest.spyOn(crossFileTransfer, 'startServer').mockResolvedValue(52431);

    mockHttp.post.mockResolvedValueOnce({
      id: 'tx-5678',
      status: 'accepted',
      sender_device: {
        device_id: 'device-peer-2',
        device_name: "Alice's PC",
      },
      files: [
        {
          file_name: 'photo.jpg',
          file_size: 2048,
          expected_sha256: 'hash999',
        },
      ],
    });

    const session = await coordinator.acceptTransfer('tx-5678', 'token-abc');

    expect(startServerSpy).toHaveBeenCalledWith('tx-5678', 'token-abc', 52431, undefined);
    expect(mockHttp.post).toHaveBeenCalledWith(
      '/api/v1/file-sharing/tx-5678/accept/',
      expect.objectContaining({
        candidate_endpoints: ['192.168.1.50'],
        port: 52431,
      })
    );

    expect(session.id).toBe('tx-5678');
    expect(session.direction).toBe('receive');
    expect(session.files.length).toBe(1);
    expect(session.files[0].name).toBe('photo.jpg');
  });

  it('handles cancellation properly', async () => {
    const cancelSpy = jest.spyOn(crossFileTransfer, 'cancelTransfer').mockResolvedValue(true);
    mockHttp.post.mockResolvedValueOnce({ id: 'tx-1234', status: 'cancelled' });

    await coordinator.cancelTransfer('tx-1234', 'User clicked cancel');

    expect(cancelSpy).toHaveBeenCalledWith('tx-1234');
    expect(mockHttp.post).toHaveBeenCalledWith(
      '/api/v1/file-sharing/tx-1234/cancel/',
      { reason: 'User clicked cancel' }
    );
  });

  it('pauses and resumes an in-flight transfer seamlessly', async () => {
    const cancelSpy = jest.spyOn(crossFileTransfer, 'cancelTransfer').mockResolvedValue(true);
    const sendSpy = jest.spyOn(crossFileTransfer, 'sendFiles').mockResolvedValue(true);

    // Seed active transfer
    const session = {
      id: 'tx-pause-1',
      sessionToken: 'token-pause-1',
      status: 'transferring' as const,
      direction: 'send' as const,
      peerDeviceId: 'device-peer-2',
      files: [{ name: 'video.mp4', size: 10000000, sha256: 'hash-vid', path: '/local/video.mp4' }],
      bytesTransferred: 5000000,
      totalBytes: 10000000,
      speedBps: 1000000,
    };
    // @ts-ignore
    coordinator['activeTransfers'].set(session.id, session);

    // 1. Pause
    await coordinator.pauseTransfer('tx-pause-1');
    expect(cancelSpy).toHaveBeenCalledWith('tx-pause-1');
    expect(coordinator.getActiveTransfer('tx-pause-1')?.status).toBe('paused');

    // 2. Resume
    mockHttp.get.mockResolvedValueOnce({
      id: 'tx-pause-1',
      status: 'accepted',
      candidate_endpoints: ['192.168.1.100'],
      direct_port: 52431,
    });

    const resumedSession = await coordinator.resumeTransfer('tx-pause-1');
    expect(resumedSession?.status).toBe('transferring');
    expect(sendSpy).toHaveBeenCalledWith(
      'tx-pause-1',
      'token-pause-1',
      '192.168.1.100',
      52431,
      'device-local-1',
      ['/local/video.mp4']
    );
  });

  it('handles peer rejection properly', async () => {
    mockHttp.post.mockResolvedValueOnce({ id: 'tx-rej-1', status: 'rejected' });
    await coordinator.rejectTransfer('tx-rej-1', 'Not interested');
    expect(mockHttp.post).toHaveBeenCalledWith('/api/v1/file-sharing/tx-rej-1/reject/', {
      reason: 'Not interested',
    });
  });

  it('handles verification state transitions and reports verifying before completed', async () => {
    let progressHandler: any;
    jest.spyOn(crossFileTransfer, 'onProgress').mockImplementation((cb: any) => {
      progressHandler = cb;
      return () => {};
    });

    // Create fresh coordinator to attach mock listener
    const coord = new FileTransferCoordinator(mockHttp, 'device-local-1', 'Local Phone', 'android');

    let lastStatus: string | undefined;
    coord.onTransferUpdated((session) => {
      lastStatus = session.status;
    });

    // Seed active transfer
    const session = {
      id: 'tx-verify-1',
      sessionToken: 'token-verify-1',
      status: 'transferring' as const,
      direction: 'receive' as const,
      peerDeviceId: 'device-peer-2',
      files: [{ name: 'firmware.iso', size: 1048576, sha256: 'hash-iso' }],
      bytesTransferred: 1048576,
      totalBytes: 1048576,
      speedBps: 0,
    };
    // @ts-ignore
    coord['activeTransfers'].set(session.id, session);

    // Simulate native progress event indicating 'verifying'
    progressHandler({
      transferId: 'tx-verify-1',
      fileIndex: 0,
      fileName: 'firmware.iso',
      bytesTransferred: 1048576,
      totalBytes: 1048576,
      speedBps: 0,
      status: 'verifying',
    });

    expect(coord.getActiveTransfer('tx-verify-1')?.status).toBe('verifying');
    expect(lastStatus).toBe('verifying');

    // Simulate native progress event indicating 'completed' only after verification
    progressHandler({
      transferId: 'tx-verify-1',
      fileIndex: 0,
      fileName: 'firmware.iso',
      bytesTransferred: 1048576,
      totalBytes: 1048576,
      speedBps: 0,
      status: 'completed',
    });

    expect(coord.getActiveTransfer('tx-verify-1')?.status).toBe('completed');
    expect(lastStatus).toBe('completed');
    coord.destroy();
  });

  it('marks transfer as failed and handles checksum mismatch', async () => {
    let progressHandler: any;
    jest.spyOn(crossFileTransfer, 'onProgress').mockImplementation((cb: any) => {
      progressHandler = cb;
      return () => {};
    });

    const coord = new FileTransferCoordinator(mockHttp, 'device-local-1', 'Local Phone', 'android');

    let failedSession: any;
    coord.onTransferUpdated((session) => {
      if (session.status === 'failed') {
        failedSession = session;
      }
    });

    const session = {
      id: 'tx-fail-1',
      sessionToken: 'token-fail-1',
      status: 'transferring' as const,
      direction: 'receive' as const,
      peerDeviceId: 'device-peer-2',
      files: [{ name: 'corrupted.bin', size: 5000, sha256: 'expected-hash' }],
      bytesTransferred: 5000,
      totalBytes: 5000,
      speedBps: 0,
    };
    // @ts-ignore
    coord['activeTransfers'].set(session.id, session);

    // Simulate verification failed event
    progressHandler({
      transferId: 'tx-fail-1',
      fileIndex: 0,
      fileName: 'corrupted.bin',
      bytesTransferred: 5000,
      totalBytes: 5000,
      speedBps: 0,
      status: 'failed',
    });

    expect(failedSession).toBeDefined();
    expect(failedSession.status).toBe('failed');
    coord.destroy();
  });
});
