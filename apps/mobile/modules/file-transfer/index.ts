export type Subscription = {
  remove(): void;
};

export interface TransferStatusEvent {
  transferId: string;
  status:
    | 'idle'
    | 'listening'
    | 'connecting'
    | 'connected'
    | 'preparing'
    | 'transferring'
    | 'verifying'
    | 'completed'
    | 'failed'
    | 'cancelled';
  error?: string | null;
}

export interface TransferProgressEvent {
  transferId: string;
  fileIndex: number;
  fileName: string;
  bytesTransferred: number;
  totalBytes: number;
  speedBps: number;
  status: 'transferring' | 'verifying' | 'completed' | 'failed';
}

export interface DiscoveredPeer {
  deviceId: string;
  deviceName: string;
  deviceType: 'windows' | 'android' | 'ios' | 'linux' | string;
  transferPort: number;
  addresses: string[];
  lastSeenMs: number;
}

interface FileTransferNativeModule {
  startDiscovery(
    deviceId: string,
    deviceName: string,
    deviceType: string,
    transferPort?: number | null
  ): boolean;
  stopDiscovery(): boolean;
  getLocalIpAddresses(): string[];
  startServer(
    transferId: string,
    sessionToken: string,
    port?: number | null,
    customSaveDir?: string | null
  ): Promise<boolean>;
  stopServer(transferId: string): Promise<boolean>;
  sendFiles(
    transferId: string,
    sessionToken: string,
    peerIp: string,
    peerPort: number,
    senderDeviceId: string,
    fileUris: string[]
  ): Promise<boolean>;
  cancelTransfer(transferId: string): Promise<boolean>;
  addListener(eventName: string, listener: (event: any) => void): Subscription;
  removeListeners(count: number): void;
}

let nativeModule: FileTransferNativeModule | null = null;
let emitter: any = null;

try {
  const core = require('expo-modules-core');
  if (typeof core.requireOptionalNativeModule === 'function') {
    nativeModule = core.requireOptionalNativeModule('FileTransfer');
    if (nativeModule && core.EventEmitter) {
      emitter = new core.EventEmitter(nativeModule);
    }
  }
} catch {
  nativeModule = null;
  emitter = null;
}

export const fileTransfer = {
  isAvailable: nativeModule !== null,

  startDiscovery(
    deviceId: string,
    deviceName: string,
    deviceType: string,
    transferPort?: number | null
  ): boolean {
    if (!nativeModule) return false;
    try {
      return nativeModule.startDiscovery(deviceId, deviceName, deviceType, transferPort);
    } catch {
      return false;
    }
  },

  stopDiscovery(): boolean {
    if (!nativeModule) return false;
    try {
      return nativeModule.stopDiscovery();
    } catch {
      return false;
    }
  },

  getLocalIpAddresses(): string[] {
    if (!nativeModule) return [];
    try {
      return nativeModule.getLocalIpAddresses();
    } catch {
      return [];
    }
  },

  async startServer(
    transferId: string,
    sessionToken: string,
    port?: number | null,
    customSaveDir?: string | null
  ): Promise<boolean> {
    if (!nativeModule) throw new Error('FileTransfer module is not available on this platform');
    return nativeModule.startServer(transferId, sessionToken, port, customSaveDir);
  },

  async stopServer(transferId: string): Promise<boolean> {
    if (!nativeModule) return false;
    return nativeModule.stopServer(transferId);
  },

  async sendFiles(
    transferId: string,
    sessionToken: string,
    peerIp: string,
    peerPort: number,
    senderDeviceId: string,
    fileUris: string[]
  ): Promise<boolean> {
    if (!nativeModule) throw new Error('FileTransfer module is not available on this platform');
    return nativeModule.sendFiles(
      transferId,
      sessionToken,
      peerIp,
      peerPort,
      senderDeviceId,
      fileUris
    );
  },

  async cancelTransfer(transferId: string): Promise<boolean> {
    if (!nativeModule) return false;
    return nativeModule.cancelTransfer(transferId);
  },

  addStatusListener(callback: (event: TransferStatusEvent) => void): { remove: () => void } {
    if (!emitter) return { remove: () => {} };
    const sub = emitter.addListener('onTransferStatus', callback);
    return {
      remove: () => sub.remove(),
    };
  },

  addProgressListener(callback: (event: TransferProgressEvent) => void): { remove: () => void } {
    if (!emitter) return { remove: () => {} };
    const sub = emitter.addListener('onTransferProgress', callback);
    return {
      remove: () => sub.remove(),
    };
  },

  addPeerDiscoveredListener(callback: (peer: DiscoveredPeer) => void): { remove: () => void } {
    if (!emitter) return { remove: () => {} };
    const sub = emitter.addListener('onPeerDiscovered', callback);
    return {
      remove: () => sub.remove(),
    };
  },
};

export default fileTransfer;
