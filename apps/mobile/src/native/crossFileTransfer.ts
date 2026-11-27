import {
  fileTransfer,
  type DiscoveredPeer,
  type TransferProgressEvent,
  type TransferStatusEvent,
} from './fileTransfer';

export type { DiscoveredPeer, TransferProgressEvent, TransferStatusEvent };

export interface PickedFile {
  path: string;
  name: string;
  size: number;
}

export interface ICrossFileTransfer {
  isSupported: boolean;
  getLocalIps(): Promise<string[]>;
  startDiscovery(
    deviceId: string,
    deviceName: string,
    deviceType: string,
    transferPort?: number
  ): Promise<boolean>;
  stopDiscovery(): Promise<boolean>;
  startServer(
    transferId: string,
    sessionToken: string,
    port?: number | null,
    saveDir?: string | null
  ): Promise<number>;
  stopServer(transferId: string): Promise<boolean>;
  sendFiles(
    transferId: string,
    sessionToken: string,
    peerIp: string,
    peerPort: number,
    senderDeviceId: string,
    filePaths: string[]
  ): Promise<boolean>;
  cancelTransfer(transferId: string): Promise<boolean>;
  pickFiles(): Promise<PickedFile[]>;
  pickSaveDir(): Promise<string | null>;
  onProgress(cb: (event: TransferProgressEvent) => void): () => void;
  onStatus(cb: (event: TransferStatusEvent) => void): () => void;
  onPeerDiscovered(cb: (peer: DiscoveredPeer) => void): () => void;
}

export class MobileFileTransfer implements ICrossFileTransfer {
  get isSupported(): boolean {
    return fileTransfer.isAvailable;
  }

  async getLocalIps(): Promise<string[]> {
    return fileTransfer.getLocalIpAddresses();
  }

  async startDiscovery(
    deviceId: string,
    deviceName: string,
    deviceType: string,
    transferPort?: number
  ): Promise<boolean> {
    return fileTransfer.startDiscovery(deviceId, deviceName, deviceType, transferPort);
  }

  async stopDiscovery(): Promise<boolean> {
    return fileTransfer.stopDiscovery();
  }

  async startServer(
    transferId: string,
    sessionToken: string,
    port?: number | null,
    saveDir?: string | null
  ): Promise<number> {
    const started = await fileTransfer.startServer(transferId, sessionToken, port, saveDir);
    return started ? port ?? 52431 : 0;
  }

  async stopServer(transferId: string): Promise<boolean> {
    return fileTransfer.stopServer(transferId);
  }

  async sendFiles(
    transferId: string,
    sessionToken: string,
    peerIp: string,
    peerPort: number,
    senderDeviceId: string,
    filePaths: string[]
  ): Promise<boolean> {
    return fileTransfer.sendFiles(
      transferId,
      sessionToken,
      peerIp,
      peerPort,
      senderDeviceId,
      filePaths
    );
  }

  async cancelTransfer(transferId: string): Promise<boolean> {
    return fileTransfer.cancelTransfer(transferId);
  }

  async pickFiles(): Promise<PickedFile[]> {
    return [];
  }

  async pickSaveDir(): Promise<string | null> {
    return null;
  }

  onProgress(cb: (event: TransferProgressEvent) => void): () => void {
    const sub = fileTransfer.addProgressListener(cb);
    return () => sub.remove();
  }

  onStatus(cb: (event: TransferStatusEvent) => void): () => void {
    const sub = fileTransfer.addStatusListener(cb);
    return () => sub.remove();
  }

  onPeerDiscovered(cb: (peer: DiscoveredPeer) => void): () => void {
    const sub = fileTransfer.addPeerDiscoveredListener(cb);
    return () => sub.remove();
  }
}

export const crossFileTransfer: ICrossFileTransfer = new MobileFileTransfer();
export default crossFileTransfer;
