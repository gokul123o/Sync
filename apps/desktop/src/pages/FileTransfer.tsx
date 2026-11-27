import { useEffect, useState } from 'react';
import { useServices } from '~/hooks';
import { tauriFileTransfer as crossFileTransfer } from '~/platform/tauriFileTransfer';
import type { DiscoveredPeer, PickedFile, TransferProgressEvent, TransferStatusEvent } from '@/native/crossFileTransfer';
import { Icon } from '~/ui/components';

export function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB', 'TB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(i > 1 ? 2 : 0)} ${units[i]}`;
}

export function formatSpeed(bps: number): string {
  if (bps <= 0) return '0 KB/s';
  if (bps < 1024 * 1024) return `${(bps / 1024).toFixed(1)} KB/s`;
  return `${(bps / (1024 * 1024)).toFixed(1)} MB/s`;
}

interface ActiveTransferState {
  transferId: string;
  direction: 'send' | 'receive';
  peerName: string;
  fileName: string;
  bytesTransferred: number;
  totalBytes: number;
  speedBps: number;
  status: 'connecting' | 'transferring' | 'verifying' | 'completed' | 'failed' | 'cancelled' | 'paused';
  error?: string | null;
}

interface HistoryItem {
  id: string;
  fileName: string;
  size: number;
  direction: 'send' | 'receive';
  peerName: string;
  status: 'completed' | 'failed' | 'cancelled';
  timestamp: number;
}

export function FileTransferPage() {
  const services = useServices();
  const [tab, setTab] = useState<'send' | 'receive' | 'history'>('send');
  const [localIps, setLocalIps] = useState<string[]>([]);
  const [selectedFiles, setSelectedFiles] = useState<PickedFile[]>([]);
  const [saveDir, setSaveDir] = useState<string>('');
  const [peers, setPeers] = useState<Map<string, DiscoveredPeer>>(new Map());
  const [activeTransfer, setActiveTransfer] = useState<ActiveTransferState | null>(null);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [deviceId, setDeviceId] = useState<string>('desktop-windows');
  const [deviceName, setDeviceName] = useState<string>('Windows PC');

  // Load device info & start discovery on mount
  useEffect(() => {
    let unlistenProgress: (() => void) | null = null;
    let unlistenStatus: (() => void) | null = null;
    let unlistenDiscovery: (() => void) | null = null;

    async function init() {
      try {
        const ips = await crossFileTransfer.getLocalIps();
        setLocalIps(ips);

        const devId = (await services.session.getDeviceId()) || `win-${Math.random().toString(36).substring(2, 9)}`;
        setDeviceId(devId);
        setDeviceName('Windows Desktop');

        // Start local transfer server to receive incoming files
        await crossFileTransfer.startServer('direct-p2p', '*', 52431, saveDir || null);

        // Start local UDP discovery
        await crossFileTransfer.startDiscovery(devId, 'Windows Desktop', 'windows', 52431);

        unlistenDiscovery = crossFileTransfer.onPeerDiscovered((peer) => {
          if (peer.deviceId === devId) return;
          setPeers((prev) => {
            const next = new Map(prev);
            next.set(peer.deviceId, peer);
            return next;
          });
        });

        unlistenProgress = crossFileTransfer.onProgress((ev: TransferProgressEvent) => {
          setActiveTransfer((curr) => {
            if (!curr || curr.transferId !== ev.transferId) {
              return {
                transferId: ev.transferId,
                direction: 'receive',
                peerName: 'Nearby Device',
                fileName: ev.fileName,
                bytesTransferred: ev.bytesTransferred,
                totalBytes: ev.totalBytes,
                speedBps: ev.speedBps,
                status: ev.status === 'verifying' ? 'verifying' : ev.status === 'completed' ? 'completed' : 'transferring',
              };
            }
            return {
              ...curr,
              fileName: ev.fileName,
              bytesTransferred: ev.bytesTransferred,
              totalBytes: ev.totalBytes,
              speedBps: ev.speedBps,
              status: ev.status === 'verifying' ? 'verifying' : ev.status === 'completed' ? 'completed' : curr.status,
            };
          });
        });

        unlistenStatus = crossFileTransfer.onStatus((ev: TransferStatusEvent) => {
          setActiveTransfer((curr) => {
            if (!curr) {
              if (ev.status === 'connected') {
                return {
                  transferId: ev.transferId,
                  direction: 'receive',
                  peerName: 'Nearby Device',
                  fileName: 'Receiving file...',
                  bytesTransferred: 0,
                  totalBytes: 0,
                  speedBps: 0,
                  status: 'transferring',
                };
              }
              return null;
            }
            if (ev.status === 'completed') {
              // Add to history
              setHistory((h) => [
                {
                  id: ev.transferId,
                  fileName: curr.fileName,
                  size: curr.totalBytes,
                  direction: curr.direction,
                  peerName: curr.peerName,
                  status: 'completed',
                  timestamp: Date.now(),
                },
                ...h,
              ]);
              return { ...curr, status: 'completed' };
            }
            if (ev.status === 'failed') {
              return { ...curr, status: 'failed', error: ev.error ?? 'Transfer failed' };
            }
            if (ev.status === 'cancelled') {
              return { ...curr, status: 'cancelled' };
            }
            return curr;
          });
        });
      } catch (err) {
        console.warn('File transfer init failed:', err);
      }
    }

    void init();

    return () => {
      void crossFileTransfer.stopDiscovery();
      void crossFileTransfer.stopServer('direct-p2p');
      if (unlistenProgress) unlistenProgress();
      if (unlistenStatus) unlistenStatus();
      if (unlistenDiscovery) unlistenDiscovery();
    };
  }, [services]);

  // Clean stale peers (> 12s)
  useEffect(() => {
    const timer = setInterval(() => {
      const now = Date.now();
      setPeers((prev) => {
        let changed = false;
        const next = new Map(prev);
        for (const [id, peer] of prev.entries()) {
          if (now - peer.lastSeenMs > 12000) {
            next.delete(id);
            changed = true;
          }
        }
        return changed ? next : prev;
      });
    }, 4000);
    return () => clearInterval(timer);
  }, []);

  async function handlePickFiles() {
    try {
      const files = await crossFileTransfer.pickFiles();
      if (files && files.length > 0) {
        setSelectedFiles(files);
      }
    } catch (e) {
      console.error('Failed to pick files:', e);
    }
  }

  async function handlePickSaveDir() {
    try {
      const dir = await crossFileTransfer.pickSaveDir();
      if (dir) {
        setSaveDir(dir);
      }
    } catch (e) {
      console.error('Failed to pick save dir:', e);
    }
  }

  async function handleSendToPeer(peer: DiscoveredPeer) {
    if (selectedFiles.length === 0) {
      alert('Please select one or more files to send.');
      return;
    }

    const transferId = `tx-${Date.now()}-${Math.random().toString(36).substring(2, 6)}`;
    const sessionToken = `token-${Math.random().toString(36).substring(2, 10)}`;

    const totalBytes = selectedFiles.reduce((acc, f) => acc + f.size, 0);
    const targetIp = peer.addresses[0] || '127.0.0.1';
    const targetPort = peer.transferPort || 52431;

    setActiveTransfer({
      transferId,
      direction: 'send',
      peerName: peer.deviceName,
      fileName: selectedFiles[0].name,
      bytesTransferred: 0,
      totalBytes,
      speedBps: 0,
      status: 'connecting',
    });

    try {
      const paths = selectedFiles.map((f) => f.path);
      await crossFileTransfer.sendFiles(
        transferId,
        sessionToken,
        targetIp,
        targetPort,
        deviceId,
        paths
      );
    } catch (e: any) {
      setActiveTransfer((curr) => (curr ? { ...curr, status: 'failed', error: e.message } : null));
    }
  }

  async function handleCancelTransfer() {
    if (activeTransfer) {
      await crossFileTransfer.cancelTransfer(activeTransfer.transferId);
      setActiveTransfer(null);
    }
  }

  const nearbyList = Array.from(peers.values());
  const percent =
    activeTransfer && activeTransfer.totalBytes > 0
      ? Math.min(100, Math.round((activeTransfer.bytesTransferred / activeTransfer.totalBytes) * 100))
      : 0;

  return (
    <div className="page" style={{ padding: '24px', maxWidth: '1000px', margin: '0 auto' }}>
      {/* Page Header */}
      <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '20px' }}>
        <div>
          <h1 style={{ fontSize: '24px', fontWeight: 700, margin: 0, display: 'flex', alignItems: 'center', gap: '8px' }}>
            <Icon name="share" size={24} />
            File Transfers
          </h1>
          <p style={{ margin: '4px 0 0', color: 'var(--text-muted, #94a3b8)', fontSize: '14px' }}>
            Direct, peer-to-peer Wi-Fi transfers with SHA-256 verification
          </p>
        </div>
        <div style={{ display: 'flex', gap: '8px' }}>
          <button
            type="button"
            className={`tab-btn ${tab === 'send' ? 'tab-active' : ''}`}
            onClick={() => setTab('send')}
            style={{
              padding: '8px 16px',
              borderRadius: '8px',
              border: 'none',
              background: tab === 'send' ? '#2563eb' : 'var(--bg-surface, #1e293b)',
              color: '#fff',
              cursor: 'pointer',
              fontWeight: 600,
            }}
          >
            Send
          </button>
          <button
            type="button"
            className={`tab-btn ${tab === 'receive' ? 'tab-active' : ''}`}
            onClick={() => setTab('receive')}
            style={{
              padding: '8px 16px',
              borderRadius: '8px',
              border: 'none',
              background: tab === 'receive' ? '#2563eb' : 'var(--bg-surface, #1e293b)',
              color: '#fff',
              cursor: 'pointer',
              fontWeight: 600,
            }}
          >
            Receive
          </button>
          <button
            type="button"
            className={`tab-btn ${tab === 'history' ? 'tab-active' : ''}`}
            onClick={() => setTab('history')}
            style={{
              padding: '8px 16px',
              borderRadius: '8px',
              border: 'none',
              background: tab === 'history' ? '#2563eb' : 'var(--bg-surface, #1e293b)',
              color: '#fff',
              cursor: 'pointer',
              fontWeight: 600,
            }}
          >
            History
          </button>
        </div>
      </div>

      {/* Local Network Info Banner */}
      <div
        style={{
          background: 'var(--bg-surface, #1e293b)',
          borderRadius: '12px',
          padding: '12px 18px',
          marginBottom: '20px',
          display: 'flex',
          justifyContent: 'space-between',
          alignItems: 'center',
          fontSize: '13px',
          border: '1px solid rgba(255, 255, 255, 0.08)',
        }}
      >
        <div style={{ display: 'flex', alignItems: 'center', gap: '8px' }}>
          <span
            style={{
              display: 'inline-block',
              width: '8px',
              height: '8px',
              borderRadius: '50%',
              background: '#22c55e',
            }}
          />
          <span><strong>Wi-Fi Discovery Active:</strong> {localIps.join(', ') || '127.0.0.1'}</span>
        </div>
        <span style={{ color: 'var(--text-muted, #94a3b8)' }}>Port: 52431 (TCP) | 52432 (UDP)</span>
      </div>

      {/* Active Transfer Overlay Card */}
      {activeTransfer && (
        <div
          style={{
            background: '#0f172a',
            border: '2px solid #2563eb',
            borderRadius: '16px',
            padding: '20px',
            marginBottom: '24px',
            boxShadow: '0 8px 24px rgba(0, 0, 0, 0.4)',
          }}
        >
          <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '12px' }}>
            <div>
              <span
                style={{
                  background: activeTransfer.direction === 'send' ? '#2563eb' : '#059669',
                  color: '#fff',
                  fontSize: '11px',
                  fontWeight: 700,
                  textTransform: 'uppercase',
                  padding: '3px 8px',
                  borderRadius: '6px',
                  marginRight: '8px',
                }}
              >
                {activeTransfer.direction === 'send' ? 'Sending' : 'Receiving'}
              </span>
              <strong style={{ fontSize: '16px' }}>{activeTransfer.fileName}</strong>
              <span style={{ color: '#94a3b8', fontSize: '13px', marginLeft: '8px' }}>
                to {activeTransfer.peerName}
              </span>
            </div>
            <div>
              {/* Mandatory Requirement: When progress hits 100%, show "Verifying", NOT "Completed" */}
              {activeTransfer.status === 'verifying' ? (
                <span
                  style={{
                    background: '#f59e0b',
                    color: '#000',
                    fontSize: '12px',
                    fontWeight: 700,
                    padding: '4px 10px',
                    borderRadius: '8px',
                    animation: 'pulse 1.5s infinite',
                  }}
                >
                  Verifying SHA-256...
                </span>
              ) : activeTransfer.status === 'completed' ? (
                <span
                  style={{
                    background: '#22c55e',
                    color: '#000',
                    fontSize: '12px',
                    fontWeight: 700,
                    padding: '4px 10px',
                    borderRadius: '8px',
                  }}
                >
                  Completed
                </span>
              ) : activeTransfer.status === 'failed' ? (
                <span
                  style={{
                    background: '#ef4444',
                    color: '#fff',
                    fontSize: '12px',
                    fontWeight: 700,
                    padding: '4px 10px',
                    borderRadius: '8px',
                  }}
                >
                  Failed
                </span>
              ) : (
                <span style={{ color: '#38bdf8', fontSize: '13px', fontWeight: 600 }}>
                  {formatSpeed(activeTransfer.speedBps)}
                </span>
              )}
            </div>
          </div>

          {/* Progress Bar */}
          <div
            style={{
              width: '100%',
              height: '8px',
              background: 'rgba(255, 255, 255, 0.1)',
              borderRadius: '4px',
              overflow: 'hidden',
              marginBottom: '10px',
            }}
          >
            <div
              style={{
                width: `${percent}%`,
                height: '100%',
                background:
                  activeTransfer.status === 'verifying'
                    ? '#f59e0b'
                    : activeTransfer.status === 'completed'
                    ? '#22c55e'
                    : activeTransfer.status === 'failed'
                    ? '#ef4444'
                    : '#38bdf8',
                transition: 'width 0.2s ease',
              }}
            />
          </div>

          <div style={{ display: 'flex', justifyContent: 'space-between', fontSize: '12px', color: '#94a3b8' }}>
            <span>
              {formatBytes(activeTransfer.bytesTransferred)} of {formatBytes(activeTransfer.totalBytes)} ({percent}%)
            </span>
            <button
              type="button"
              onClick={handleCancelTransfer}
              style={{
                background: 'transparent',
                border: '1px solid #475569',
                color: '#cbd5e1',
                padding: '2px 8px',
                borderRadius: '6px',
                cursor: 'pointer',
              }}
            >
              Cancel
            </button>
          </div>
        </div>
      )}

      {/* Tab: Send */}
      {tab === 'send' && (
        <div>
          {/* File Selection Box */}
          <div
            style={{
              border: '2px dashed rgba(255, 255, 255, 0.15)',
              borderRadius: '16px',
              padding: '28px',
              textAlign: 'center',
              background: 'rgba(30, 41, 59, 0.4)',
              marginBottom: '28px',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'center', gap: '12px', marginBottom: '16px' }}>
              <button
                type="button"
                onClick={handlePickFiles}
                style={{
                  background: '#2563eb',
                  color: '#fff',
                  border: 'none',
                  padding: '12px 24px',
                  borderRadius: '10px',
                  fontWeight: 600,
                  fontSize: '15px',
                  cursor: 'pointer',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '8px',
                }}
              >
                <Icon name="file" size={18} />
                Select Files
              </button>
              {selectedFiles.length > 0 && (
                <button
                  type="button"
                  onClick={() => setSelectedFiles([])}
                  style={{
                    background: 'transparent',
                    border: '1px solid rgba(255, 255, 255, 0.2)',
                    color: '#94a3b8',
                    padding: '12px 18px',
                    borderRadius: '10px',
                    cursor: 'pointer',
                  }}
                >
                  Clear Selection
                </button>
              )}
            </div>

            {selectedFiles.length > 0 ? (
              <div style={{ textAlign: 'left', background: '#1e293b', borderRadius: '10px', padding: '12px' }}>
                <strong style={{ fontSize: '13px', color: '#94a3b8' }}>
                  Selected {selectedFiles.length} file(s):
                </strong>
                <ul style={{ margin: '8px 0 0', paddingLeft: '20px', fontSize: '13px' }}>
                  {selectedFiles.map((f, i) => (
                    <li key={i} style={{ marginBottom: '4px' }}>
                      {f.name} ({formatBytes(f.size)})
                    </li>
                  ))}
                </ul>
              </div>
            ) : (
              <p style={{ margin: 0, color: '#94a3b8', fontSize: '14px' }}>
                Select files to send to any nearby Android or Windows device.
              </p>
            )}
          </div>

          {/* Nearby Devices Section */}
          <div>
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center', marginBottom: '16px' }}>
              <h2 style={{ fontSize: '18px', fontWeight: 600, margin: 0 }}>
                Nearby Devices ({nearbyList.length})
              </h2>
              <span style={{ fontSize: '12px', color: '#22c55e', display: 'flex', alignItems: 'center', gap: '6px' }}>
                <Icon name="wifi" size={14} />
                Scanning on local Wi-Fi...
              </span>
            </div>

            {nearbyList.length === 0 ? (
              <div
                style={{
                  background: 'var(--bg-surface, #1e293b)',
                  borderRadius: '12px',
                  padding: '32px',
                  textAlign: 'center',
                  color: '#94a3b8',
                }}
              >
                <Icon name="phone" size={32} />
                <p style={{ marginTop: '12px', fontSize: '14px' }}>
                  No nearby devices found yet. Open LifeSync on your other Android or Windows device on the same Wi-Fi.
                </p>
              </div>
            ) : (
              <div style={{ display: 'grid', gridTemplateColumns: 'repeat(auto-fill, minmax(260px, 1fr))', gap: '16px' }}>
                {nearbyList.map((peer) => (
                  <div
                    key={peer.deviceId}
                    style={{
                      background: 'var(--bg-surface, #1e293b)',
                      border: '1px solid rgba(255, 255, 255, 0.08)',
                      borderRadius: '12px',
                      padding: '16px',
                      display: 'flex',
                      flexDirection: 'column',
                      justifyContent: 'space-between',
                    }}
                  >
                    <div style={{ display: 'flex', alignItems: 'center', gap: '12px', marginBottom: '12px' }}>
                      <div
                        style={{
                          width: '40px',
                          height: '40px',
                          borderRadius: '10px',
                          background: peer.deviceType === 'android' ? 'rgba(34, 197, 94, 0.15)' : 'rgba(56, 189, 248, 0.15)',
                          color: peer.deviceType === 'android' ? '#22c55e' : '#38bdf8',
                          display: 'flex',
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        <Icon name={peer.deviceType === 'android' ? 'phone' : 'desktop'} size={22} />
                      </div>
                      <div>
                        <strong style={{ fontSize: '15px', display: 'block' }}>{peer.deviceName}</strong>
                        <span style={{ fontSize: '12px', color: '#94a3b8' }}>
                          {peer.addresses[0] || '127.0.0.1'}
                        </span>
                      </div>
                    </div>

                    <button
                      type="button"
                      onClick={() => handleSendToPeer(peer)}
                      disabled={selectedFiles.length === 0}
                      style={{
                        width: '100%',
                        padding: '10px',
                        borderRadius: '8px',
                        background: selectedFiles.length > 0 ? '#2563eb' : 'rgba(255, 255, 255, 0.05)',
                        color: selectedFiles.length > 0 ? '#fff' : '#64748b',
                        border: 'none',
                        cursor: selectedFiles.length > 0 ? 'pointer' : 'not-allowed',
                        fontWeight: 600,
                        fontSize: '13px',
                        display: 'flex',
                        alignItems: 'center',
                        justifyContent: 'center',
                        gap: '6px',
                      }}
                    >
                      <Icon name="send" size={14} />
                      Send to this device
                    </button>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Tab: Receive */}
      {tab === 'receive' && (
        <div style={{ background: 'var(--bg-surface, #1e293b)', borderRadius: '16px', padding: '24px' }}>
          <h2 style={{ fontSize: '18px', fontWeight: 600, marginTop: 0, marginBottom: '16px' }}>
            Receive Files on this Device
          </h2>
          <p style={{ color: '#94a3b8', fontSize: '14px', marginBottom: '20px' }}>
            This device is ready to accept incoming files over local Wi-Fi from any paired sender.
          </p>

          <div
            style={{
              background: '#0f172a',
              borderRadius: '12px',
              padding: '16px',
              marginBottom: '20px',
              border: '1px solid rgba(255, 255, 255, 0.06)',
            }}
          >
            <div style={{ display: 'flex', justifyContent: 'space-between', alignItems: 'center' }}>
              <div>
                <span style={{ fontSize: '12px', color: '#94a3b8', display: 'block' }}>Save destination folder</span>
                <strong style={{ fontSize: '14px' }}>{saveDir || 'Default (Downloads/LifeSync)'}</strong>
              </div>
              <button
                type="button"
                onClick={handlePickSaveDir}
                style={{
                  background: 'rgba(255, 255, 255, 0.1)',
                  color: '#fff',
                  border: 'none',
                  padding: '8px 14px',
                  borderRadius: '8px',
                  cursor: 'pointer',
                  fontSize: '13px',
                  display: 'flex',
                  alignItems: 'center',
                  gap: '6px',
                }}
              >
                <Icon name="folder" size={14} />
                Change Folder
              </button>
            </div>
          </div>

          <div style={{ display: 'flex', alignItems: 'center', gap: '10px', color: '#22c55e', fontSize: '14px' }}>
            <span
              style={{
                width: '10px',
                height: '10px',
                borderRadius: '50%',
                background: '#22c55e',
                animation: 'pulse 2s infinite',
              }}
            />
            <span>Listening for incoming direct transfers on port 52431</span>
          </div>
        </div>
      )}

      {/* Tab: History */}
      {tab === 'history' && (
        <div style={{ background: 'var(--bg-surface, #1e293b)', borderRadius: '16px', padding: '24px' }}>
          <h2 style={{ fontSize: '18px', fontWeight: 600, marginTop: 0, marginBottom: '16px' }}>
            Transfer History ({history.length})
          </h2>

          {history.length === 0 ? (
            <p style={{ color: '#94a3b8', fontSize: '14px', textAlign: 'center', margin: '32px 0' }}>
              No completed transfers yet in this session.
            </p>
          ) : (
            <div style={{ display: 'flex', flexDirection: 'column', gap: '8px' }}>
              {history.map((item) => (
                <div
                  key={item.id}
                  style={{
                    background: '#0f172a',
                    padding: '12px 16px',
                    borderRadius: '8px',
                    display: 'flex',
                    justifyContent: 'space-between',
                    alignItems: 'center',
                  }}
                >
                  <div style={{ display: 'flex', alignItems: 'center', gap: '10px' }}>
                    <span
                      style={{
                        background: item.direction === 'send' ? '#2563eb' : '#059669',
                        color: '#fff',
                        fontSize: '10px',
                        fontWeight: 700,
                        padding: '2px 6px',
                        borderRadius: '4px',
                        textTransform: 'uppercase',
                      }}
                    >
                      {item.direction}
                    </span>
                    <strong>{item.fileName}</strong>
                    <span style={{ color: '#94a3b8', fontSize: '12px' }}>
                      ({formatBytes(item.size)}) with {item.peerName}
                    </span>
                  </div>
                  <span style={{ color: '#22c55e', fontSize: '12px', fontWeight: 600 }}>
                    Verified & Completed
                  </span>
                </div>
              ))}
            </div>
          )}
        </div>
      )}
    </div>
  );
}
