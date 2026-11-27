import { crossFileTransfer, type DiscoveredPeer, type TransferProgressEvent, type TransferStatusEvent } from '../native/crossFileTransfer';

export interface FileItem {
  name: string;
  size: number;
  sha256: string;
  mimeType?: string;
  path?: string; // Local source path (for sender)
}

export interface TransferSession {
  id: string;
  sessionToken: string;
  status:
    | 'pending'
    | 'accepted'
    | 'rejected'
    | 'transferring'
    | 'paused'
    | 'reconnecting'
    | 'verifying'
    | 'completed'
    | 'failed'
    | 'cancelled';
  direction: 'send' | 'receive';
  peerDeviceId: string;
  peerDeviceName?: string;
  files: FileItem[];
  bytesTransferred: number;
  totalBytes: number;
  speedBps: number;
  error?: string | null;
}

export interface CoordinatorHttpDeps {
  post: <T = unknown>(path: string, body?: unknown, headers?: Record<string, string>) => Promise<T>;
  get: <T = unknown>(path: string, headers?: Record<string, string>) => Promise<T>;
}

export class FileTransferCoordinator {
  private peers = new Map<string, DiscoveredPeer>();
  private peerListeners: Array<(peers: DiscoveredPeer[]) => void> = [];
  private activeTransfers = new Map<string, TransferSession>();
  private transferListeners: Array<(transfer: TransferSession) => void> = [];
  private cleanupTimer: unknown = null;
  private progressUnsub: (() => void) | null = null;
  private statusUnsub: (() => void) | null = null;
  private discoveryUnsub: (() => void) | null = null;

  constructor(
    private readonly http: CoordinatorHttpDeps,
    private readonly localDeviceId: string,
    private readonly localDeviceName: string,
    private readonly localDeviceType: string
  ) {
    this.setupNativeListeners();
  }

  private setupNativeListeners(): void {
    this.progressUnsub = crossFileTransfer.onProgress((ev: TransferProgressEvent) => {
      const session = this.activeTransfers.get(ev.transferId);
      if (session) {
        session.bytesTransferred = ev.bytesTransferred;
        session.totalBytes = ev.totalBytes;
        session.speedBps = ev.speedBps;
        if (ev.status === 'verifying') {
          session.status = 'verifying';
        } else if (ev.status === 'completed') {
          session.status = 'completed';
        } else if (ev.status === 'failed') {
          session.status = 'failed';
        } else {
          session.status = 'transferring';
        }
        this.notifyTransferUpdated(session);
      }
    });

    this.statusUnsub = crossFileTransfer.onStatus((ev: TransferStatusEvent) => {
      const session = this.activeTransfers.get(ev.transferId);
      if (session) {
        if (ev.status === 'completed') {
          session.status = 'completed';
        } else if (ev.status === 'failed') {
          session.status = 'failed';
          session.error = ev.error ?? 'Transfer failed';
        } else if (ev.status === 'cancelled') {
          session.status = 'cancelled';
        }
        this.notifyTransferUpdated(session);
      }
    });

    this.discoveryUnsub = crossFileTransfer.onPeerDiscovered((peer: DiscoveredPeer) => {
      if (peer.deviceId === this.localDeviceId) return;
      this.peers.set(peer.deviceId, peer);
      this.notifyPeersUpdated();
    });
  }

  // ==========================================================================
  // Local Wi-Fi Discovery
  // ==========================================================================

  async startDiscovery(transferPort = 52431): Promise<void> {
    await crossFileTransfer.startDiscovery(
      this.localDeviceId,
      this.localDeviceName,
      this.localDeviceType,
      transferPort
    );

    // Stale peer pruning loop every 5 seconds
    if (!this.cleanupTimer) {
      this.cleanupTimer = setInterval(() => {
        const now = Date.now();
        let changed = false;
        for (const [id, peer] of this.peers.entries()) {
          if (now - peer.lastSeenMs > 10000) {
            this.peers.delete(id);
            changed = true;
          }
        }
        if (changed) {
          this.notifyPeersUpdated();
        }
      }, 5000);
    }
  }

  async stopDiscovery(): Promise<void> {
    if (this.cleanupTimer) {
      clearInterval(this.cleanupTimer as any);
      this.cleanupTimer = null;
    }
    await crossFileTransfer.stopDiscovery();
    this.peers.clear();
    this.notifyPeersUpdated();
  }

  getDiscoveredPeers(): DiscoveredPeer[] {
    return Array.from(this.peers.values());
  }

  onPeersUpdated(listener: (peers: DiscoveredPeer[]) => void): () => void {
    this.peerListeners.push(listener);
    listener(this.getDiscoveredPeers());
    return () => {
      this.peerListeners = this.peerListeners.filter((l) => l !== listener);
    };
  }

  private notifyPeersUpdated(): void {
    const list = this.getDiscoveredPeers();
    for (const listener of this.peerListeners) {
      try {
        listener(list);
      } catch {}
    }
  }

  // ==========================================================================
  // Transfer Lifecycle
  // ==========================================================================

  getActiveTransfer(transferId: string): TransferSession | undefined {
    return this.activeTransfers.get(transferId);
  }

  onTransferUpdated(listener: (transfer: TransferSession) => void): () => void {
    this.transferListeners.push(listener);
    return () => {
      this.transferListeners = this.transferListeners.filter((l) => l !== listener);
    };
  }

  private notifyTransferUpdated(session: TransferSession): void {
    for (const listener of this.transferListeners) {
      try {
        listener(session);
      } catch {}
    }
  }

  /** Initiates an outbound file transfer to a peer device. */
  async sendFiles(
    receiverDeviceId: string,
    files: FileItem[],
    filePaths: string[]
  ): Promise<TransferSession> {
    const localIps = await crossFileTransfer.getLocalIps();

    // 1. Create transfer on backend
    const createPayload = {
      receiver_device_id: receiverDeviceId,
      files: files.map((f) => ({
        name: f.name,
        size: f.size,
        sha256: f.sha256,
        mime_type: f.mimeType ?? null,
      })),
      candidate_endpoints: localIps,
    };

    const res = await this.http.post<any>('/api/v1/file-sharing/', createPayload);
    const transferId = res.id;
    const sessionToken = res.session_token;

    const totalBytes = files.reduce((acc, f) => acc + f.size, 0);
    const session: TransferSession = {
      id: transferId,
      sessionToken,
      status: 'pending',
      direction: 'send',
      peerDeviceId: receiverDeviceId,
      files,
      bytesTransferred: 0,
      totalBytes,
      speedBps: 0,
    };
    this.activeTransfers.set(transferId, session);
    this.notifyTransferUpdated(session);

    // 2. Wait for receiver to accept (via polling or signaling)
    const acceptedData = await this.waitForAcceptance(transferId);
    if (!acceptedData) {
      session.status = 'failed';
      session.error = 'Transfer rejected or timed out by peer';
      this.notifyTransferUpdated(session);
      return session;
    }

    session.status = 'transferring';
    this.notifyTransferUpdated(session);

    // 3. Connect directly to receiver's IP and stream files
    const receiverIps: string[] = acceptedData.candidate_endpoints || [];
    const receiverPort: number = acceptedData.direct_port || 52431;

    // Pick first accessible IP
    const targetIp = receiverIps[0] || '127.0.0.1';

    try {
      await crossFileTransfer.sendFiles(
        transferId,
        sessionToken,
        targetIp,
        receiverPort,
        this.localDeviceId,
        filePaths
      );
    } catch (e: any) {
      session.status = 'failed';
      session.error = e.message || 'Direct transmission error';
      this.notifyTransferUpdated(session);
    }

    return session;
  }

  /** Accepts an inbound transfer invitation and starts receiving files directly. */
  async acceptTransfer(
    transferId: string,
    sessionToken: string,
    saveDir?: string
  ): Promise<TransferSession> {
    const localIps = await crossFileTransfer.getLocalIps();

    // 1. Start local TCP server
    const boundPort = await crossFileTransfer.startServer(
      transferId,
      sessionToken,
      52431,
      saveDir
    );

    // 2. Accept on backend with candidate endpoints
    const acceptPayload = {
      candidate_endpoints: localIps,
      port: boundPort || 52431,
    };
    const res = await this.http.post<any>(
      `/api/v1/file-sharing/${transferId}/accept/`,
      acceptPayload
    );

    const files: FileItem[] = (res.files || []).map((f: any) => ({
      name: f.file_name,
      size: f.file_size,
      sha256: f.expected_sha256,
      mimeType: f.mime_type,
    }));

    const session: TransferSession = {
      id: transferId,
      sessionToken,
      status: 'transferring',
      direction: 'receive',
      peerDeviceId: res.sender_device?.device_id || '',
      peerDeviceName: res.sender_device?.device_name,
      files,
      bytesTransferred: 0,
      totalBytes: files.reduce((acc, f) => acc + f.size, 0),
      speedBps: 0,
    };
    this.activeTransfers.set(transferId, session);
    this.notifyTransferUpdated(session);

    return session;
  }

  async pauseTransfer(transferId: string): Promise<void> {
    await crossFileTransfer.cancelTransfer(transferId);
    const session = this.activeTransfers.get(transferId);
    if (session) {
      session.status = 'paused';
      this.notifyTransferUpdated(session);
    }
  }

  async resumeTransfer(transferId: string, filePaths?: string[]): Promise<TransferSession | null> {
    const session = this.activeTransfers.get(transferId);
    if (!session) return null;

    session.status = 'transferring';
    this.notifyTransferUpdated(session);

    if (session.direction === 'send') {
      try {
        const transfer = await this.http.get<any>(`/api/v1/file-sharing/${transferId}/`);
        const targetIp = (transfer.candidate_endpoints && transfer.candidate_endpoints[0]) || '127.0.0.1';
        const targetPort = transfer.direct_port || 52431;
        const paths = filePaths || session.files.map((f) => f.path || '');

        crossFileTransfer
          .sendFiles(
            transferId,
            session.sessionToken,
            targetIp,
            targetPort,
            this.localDeviceId,
            paths
          )
          .catch((e: any) => {
            session.status = 'failed';
            session.error = e.message || 'Resume failed';
            this.notifyTransferUpdated(session);
          });
      } catch (e: any) {
        session.status = 'failed';
        session.error = e.message || 'Failed to resume outbound transfer';
        this.notifyTransferUpdated(session);
      }
    } else {
      // Inbound resume
      try {
        await crossFileTransfer.startServer(transferId, session.sessionToken, 52431);
      } catch (e: any) {
        session.status = 'failed';
        session.error = e.message || 'Failed to resume inbound server';
        this.notifyTransferUpdated(session);
      }
    }

    return session;
  }

  async rejectTransfer(transferId: string, reason = 'Declined'): Promise<void> {
    try {
      await this.http.post(`/api/v1/file-sharing/${transferId}/reject/`, { reason });
    } catch {}
    const session = this.activeTransfers.get(transferId);
    if (session) {
      session.status = 'rejected';
      this.notifyTransferUpdated(session);
    }
  }

  async cancelTransfer(transferId: string, reason = 'Cancelled'): Promise<void> {
    await crossFileTransfer.cancelTransfer(transferId);
    try {
      await this.http.post(`/api/v1/file-sharing/${transferId}/cancel/`, { reason });
    } catch {}
    const session = this.activeTransfers.get(transferId);
    if (session) {
      session.status = 'cancelled';
      this.notifyTransferUpdated(session);
    }
  }

  private async waitForAcceptance(
    transferId: string,
    timeoutMs = 60000
  ): Promise<any | null> {
    const start = Date.now();
    while (Date.now() - start < timeoutMs) {
      try {
        const transfer = await this.http.get<any>(`/api/v1/file-sharing/${transferId}/`);
        if (transfer.status === 'accepted') {
          return transfer;
        }
        if (
          transfer.status === 'rejected' ||
          transfer.status === 'cancelled' ||
          transfer.status === 'failed'
        ) {
          return null;
        }
      } catch {}
      await new Promise((res) => setTimeout(res, 1000));
    }
    return null;
  }

  destroy(): void {
    this.stopDiscovery();
    this.progressUnsub?.();
    this.statusUnsub?.();
    this.discoveryUnsub?.();
    this.peerListeners = [];
    this.transferListeners = [];
    this.activeTransfers.clear();
  }
}
