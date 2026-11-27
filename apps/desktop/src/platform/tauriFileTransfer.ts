import { invoke } from '@tauri-apps/api/core';
import { listen, type UnlistenFn } from '@tauri-apps/api/event';
import type {
  DiscoveredPeer,
  ICrossFileTransfer,
  PickedFile,
  TransferProgressEvent,
  TransferStatusEvent,
} from '@/native/crossFileTransfer';

export class TauriFileTransfer implements ICrossFileTransfer {
  get isSupported(): boolean {
    return true;
  }

  async getLocalIps(): Promise<string[]> {
    return invoke<string[]>('file_transfer_get_local_ips');
  }

  async startDiscovery(
    deviceId: string,
    deviceName: string,
    deviceType: string,
    transferPort?: number
  ): Promise<boolean> {
    await invoke('file_transfer_start_discovery', {
      deviceId,
      deviceName,
      deviceType,
      transferPort: transferPort ?? 52431,
    });
    return true;
  }

  async stopDiscovery(): Promise<boolean> {
    return invoke<boolean>('file_transfer_stop_discovery');
  }

  async startServer(
    transferId: string,
    sessionToken: string,
    port?: number | null,
    saveDir?: string | null
  ): Promise<number> {
    return invoke<number>('file_transfer_start_server', {
      port: port ?? null,
      sessionToken,
      transferId,
      saveDir: saveDir ?? '',
    });
  }

  async stopServer(transferId: string): Promise<boolean> {
    await invoke('file_transfer_stop_server', { transferId });
    return true;
  }

  async sendFiles(
    transferId: string,
    sessionToken: string,
    peerIp: string,
    peerPort: number,
    senderDeviceId: string,
    filePaths: string[]
  ): Promise<boolean> {
    await invoke('file_transfer_send_files', {
      peerIp,
      peerPort,
      sessionToken,
      transferId,
      senderDeviceId,
      filePaths,
    });
    return true;
  }

  async cancelTransfer(transferId: string): Promise<boolean> {
    await invoke('file_transfer_cancel', { transferId });
    return true;
  }

  async pickFiles(): Promise<PickedFile[]> {
    return invoke<PickedFile[]>('file_transfer_pick_files');
  }

  async pickSaveDir(): Promise<string | null> {
    return invoke<string | null>('file_transfer_pick_save_dir');
  }

  onProgress(cb: (event: TransferProgressEvent) => void): () => void {
    let unlisten: UnlistenFn | null = null;
    void listen<TransferProgressEvent>('file_transfer_progress', (ev) => cb(ev.payload)).then(
      (u) => {
        unlisten = u;
      }
    );
    return () => {
      if (unlisten) unlisten();
    };
  }

  onStatus(cb: (event: TransferStatusEvent) => void): () => void {
    let unlisten: UnlistenFn | null = null;
    void listen<TransferStatusEvent>('file_transfer_status', (ev) => cb(ev.payload)).then((u) => {
      unlisten = u;
    });
    return () => {
      if (unlisten) unlisten();
    };
  }

  onPeerDiscovered(cb: (peer: DiscoveredPeer) => void): () => void {
    let unlisten: UnlistenFn | null = null;
    void listen<DiscoveredPeer>('file_transfer_peer_discovered', (ev) => cb(ev.payload)).then(
      (u) => {
        unlisten = u;
      }
    );
    return () => {
      if (unlisten) unlisten();
    };
  }
}

export const tauriFileTransfer = new TauriFileTransfer();
export default tauriFileTransfer;
