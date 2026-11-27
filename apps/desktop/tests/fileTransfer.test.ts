import { describe, it, expect, vi, beforeEach } from 'vitest';
import { TauriFileTransfer } from '../src/platform/tauriFileTransfer';
import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';

vi.mock('@tauri-apps/api/core', () => ({
  invoke: vi.fn(),
}));

vi.mock('@tauri-apps/api/event', () => ({
  listen: vi.fn(),
}));

describe('TauriFileTransfer adapter', () => {
  let adapter: TauriFileTransfer;

  beforeEach(() => {
    vi.clearAllMocks();
    adapter = new TauriFileTransfer();
  });

  it('reports isSupported as true', () => {
    expect(adapter.isSupported).toBe(true);
  });

  it('invokes file_transfer_get_local_ips', async () => {
    vi.mocked(invoke).mockResolvedValueOnce(['192.168.1.10']);
    const ips = await adapter.getLocalIps();
    expect(invoke).toHaveBeenCalledWith('file_transfer_get_local_ips');
    expect(ips).toEqual(['192.168.1.10']);
  });

  it('invokes file_transfer_start_discovery with proper parameters', async () => {
    vi.mocked(invoke).mockResolvedValueOnce(undefined);
    const ok = await adapter.startDiscovery('win-1', 'Desktop PC', 'windows', 52431);
    expect(invoke).toHaveBeenCalledWith('file_transfer_start_discovery', {
      deviceId: 'win-1',
      deviceName: 'Desktop PC',
      deviceType: 'windows',
      transferPort: 52431,
    });
    expect(ok).toBe(true);
  });

  it('invokes file_transfer_start_server and handles ephemeral port binding', async () => {
    vi.mocked(invoke).mockResolvedValueOnce(52431);
    const port = await adapter.startServer('tx-1', 'token-123', 52431, 'C:\\Downloads');
    expect(invoke).toHaveBeenCalledWith('file_transfer_start_server', {
      transferId: 'tx-1',
      sessionToken: 'token-123',
      port: 52431,
      saveDir: 'C:\\Downloads',
    });
    expect(port).toBe(52431);
  });

  it('invokes file_transfer_send_files with path array', async () => {
    vi.mocked(invoke).mockResolvedValueOnce(undefined);
    const ok = await adapter.sendFiles('tx-1', 'token-123', '192.168.1.5', 52431, 'win-1', [
      'C:\\doc.pdf',
    ]);
    expect(invoke).toHaveBeenCalledWith('file_transfer_send_files', {
      transferId: 'tx-1',
      sessionToken: 'token-123',
      peerIp: '192.168.1.5',
      peerPort: 52431,
      senderDeviceId: 'win-1',
      filePaths: ['C:\\doc.pdf'],
    });
    expect(ok).toBe(true);
  });

  it('registers onProgress listener and handles unlisten', async () => {
    const unlistenFn = vi.fn();
    vi.mocked(listen).mockResolvedValueOnce(unlistenFn as any);

    const progressCallback = vi.fn();
    const unsub = adapter.onProgress(progressCallback);

    expect(listen).toHaveBeenCalledWith('file_transfer_progress', expect.any(Function));
    
    // Allow promise resolution
    await Promise.resolve();
    unsub();
    expect(unlistenFn).toHaveBeenCalled();
  });
});
