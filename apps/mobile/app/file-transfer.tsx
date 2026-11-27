import { useRouter } from 'expo-router';
import React, { useEffect, useState } from 'react';
import {
  ActivityIndicator,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
} from 'react-native';
import { useServices } from '@/hooks/data';
import {
  crossFileTransfer,
  type DiscoveredPeer,
  type PickedFile,
  type TransferProgressEvent,
  type TransferStatusEvent,
} from '@/native/crossFileTransfer';
import { Button, Card, H, Icon, Pill, Screen, T } from '@/ui/components';
import { radius, space, usePalette } from '@/ui/theme';

export function formatBytes(bytes: number): string {
  if (bytes <= 0) return '0 B';
  const units = ['B', 'KB', 'MB', 'GB'];
  const i = Math.floor(Math.log(bytes) / Math.log(1024));
  return `${(bytes / Math.pow(1024, i)).toFixed(i > 1 ? 1 : 0)} ${units[i]}`;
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
  status:
    | 'connecting'
    | 'transferring'
    | 'verifying'
    | 'completed'
    | 'failed'
    | 'cancelled'
    | 'paused';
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

export default function FileTransferScreen() {
  const router = useRouter();
  const p = usePalette();
  const services = useServices();

  const [tab, setTab] = useState<'send' | 'receive' | 'history'>('send');
  const [localIps, setLocalIps] = useState<string[]>([]);
  const [selectedFiles, setSelectedFiles] = useState<PickedFile[]>([]);
  const [peers, setPeers] = useState<Map<string, DiscoveredPeer>>(new Map());
  const [activeTransfer, setActiveTransfer] = useState<ActiveTransferState | null>(null);
  const [history, setHistory] = useState<HistoryItem[]>([]);
  const [deviceId, setDeviceId] = useState<string>('android-device');

  useEffect(() => {
    let unlistenProgress: (() => void) | null = null;
    let unlistenStatus: (() => void) | null = null;
    let unlistenDiscovery: (() => void) | null = null;

    async function init() {
      try {
        const ips = await crossFileTransfer.getLocalIps();
        setLocalIps(ips);

        const devId = (await services?.session.getDeviceId()) || `android-${Math.random().toString(36).substring(2, 8)}`;
        setDeviceId(devId);

        // Start local transfer server to receive incoming files
        await crossFileTransfer.startServer('direct-p2p', '*', 52431);

        // Start UDP peer discovery
        await crossFileTransfer.startDiscovery(devId, 'Android Phone', 'android', 52431);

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
                status:
                  ev.status === 'verifying'
                    ? 'verifying'
                    : ev.status === 'completed'
                    ? 'completed'
                    : 'transferring',
              };
            }
            return {
              ...curr,
              fileName: ev.fileName,
              bytesTransferred: ev.bytesTransferred,
              totalBytes: ev.totalBytes,
              speedBps: ev.speedBps,
              status:
                ev.status === 'verifying'
                  ? 'verifying'
                  : ev.status === 'completed'
                  ? 'completed'
                  : curr.status,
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
      } catch (e) {
        console.warn('Init error in file transfer:', e);
      }
    }

    void init();

    return () => {
      void crossFileTransfer.stopDiscovery();
      void crossFileTransfer.cancelTransfer('direct-p2p');
      unlistenProgress?.();
      unlistenStatus?.();
      unlistenDiscovery?.();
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
      console.warn('Pick files failed:', e);
    }
  }

  async function handleSendToPeer(peer: DiscoveredPeer) {
    if (selectedFiles.length === 0) return;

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
      setActiveTransfer((curr) =>
        curr ? { ...curr, status: 'failed', error: e.message } : null
      );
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
      ? Math.min(
          100,
          Math.round((activeTransfer.bytesTransferred / activeTransfer.totalBytes) * 100)
        )
      : 0;

  return (
    <Screen>
      <ScrollView contentContainerStyle={{ paddingBottom: space.xl }}>
        {/* Top Header */}
        <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: space.md }}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel="Go back"
            onPress={() => router.back()}
            style={{ padding: space.sm }}
          >
            <Icon name="back" size={24} />
          </Pressable>
          <H>File Sharing</H>
          <View style={{ width: 24 }} />
        </View>

        {/* Tab Controls */}
        <View style={{ flexDirection: 'row', gap: space.sm, marginBottom: space.lg }}>
          <Button
            small
            kind={tab === 'send' ? 'primary' : 'secondary'}
            title="Send"
            onPress={() => setTab('send')}
          />
          <Button
            small
            kind={tab === 'receive' ? 'primary' : 'secondary'}
            title="Receive"
            onPress={() => setTab('receive')}
          />
          <Button
            small
            kind={tab === 'history' ? 'primary' : 'secondary'}
            title="History"
            onPress={() => setTab('history')}
          />
        </View>

        {/* Local Wi-Fi Status Banner */}
        <Card style={{ marginBottom: space.lg }}>
          <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
            <View style={{ flexDirection: 'row', gap: space.sm, alignItems: 'center' }}>
              <View
                style={{
                  width: 8,
                  height: 8,
                  borderRadius: 4,
                  backgroundColor: '#22c55e',
                }}
              />
              <T bold small>
                Wi-Fi Active: {localIps[0] || '127.0.0.1'}
              </T>
            </View>
            <T muted small>
              Port: 52431
            </T>
          </View>
        </Card>

        {/* Active Transfer Card */}
        {activeTransfer && (
          <Card
            style={{
              marginBottom: space.lg,
              borderWidth: 2,
              borderColor:
                activeTransfer.status === 'verifying'
                  ? '#f59e0b'
                  : activeTransfer.status === 'completed'
                  ? '#22c55e'
                  : activeTransfer.status === 'failed'
                  ? '#ef4444'
                  : p.primary,
            }}
          >
            <View style={{ flexDirection: 'row', justifyContent: 'space-between', marginBottom: space.sm }}>
              <View style={{ flex: 1 }}>
                <T bold>{activeTransfer.fileName}</T>
                <T muted small>
                  {activeTransfer.direction === 'send' ? 'Sending to' : 'Receiving from'}{' '}
                  {activeTransfer.peerName}
                </T>
              </View>
              {/* Mandatory Requirement: When progress hits 100%, show "Verifying", NOT "Completed" */}
              {activeTransfer.status === 'verifying' ? (
                <Pill label="Verifying SHA-256..." tone="warn" />
              ) : activeTransfer.status === 'completed' ? (
                <Pill label="Completed" tone={undefined} />
              ) : activeTransfer.status === 'failed' ? (
                <Pill label="Failed" tone="danger" />
              ) : (
                <Text style={{ color: p.primary, fontWeight: 'bold', fontSize: 13 }}>
                  {formatSpeed(activeTransfer.speedBps)}
                </Text>
              )}
            </View>

            {/* Progress Bar */}
            <View
              style={{
                width: '100%',
                height: 8,
                backgroundColor: p.divider,
                borderRadius: 4,
                overflow: 'hidden',
                marginVertical: space.sm,
              }}
            >
              <View
                style={{
                  width: `${percent}%`,
                  height: '100%',
                  backgroundColor:
                    activeTransfer.status === 'verifying'
                      ? '#f59e0b'
                      : activeTransfer.status === 'completed'
                      ? '#22c55e'
                      : activeTransfer.status === 'failed'
                      ? '#ef4444'
                      : p.primary,
                }}
              />
            </View>

            <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
              <T muted small>
                {formatBytes(activeTransfer.bytesTransferred)} of{' '}
                {formatBytes(activeTransfer.totalBytes)} ({percent}%)
              </T>
              <Button small kind="secondary" title="Cancel" onPress={handleCancelTransfer} />
            </View>
          </Card>
        )}

        {/* Tab Content: Send */}
        {tab === 'send' && (
          <View>
            <Card style={{ marginBottom: space.lg, alignItems: 'center', padding: space.xl }}>
              <Button
                title={
                  selectedFiles.length > 0
                    ? `Selected (${selectedFiles.length}) - Pick More`
                    : 'Select Files to Send'
                }
                onPress={handlePickFiles}
              />
              {selectedFiles.length > 0 && (
                <View style={{ marginTop: space.md, width: '100%' }}>
                  {selectedFiles.map((f, i) => (
                    <T key={i} small muted>
                      • {f.name} ({formatBytes(f.size)})
                    </T>
                  ))}
                  <View style={{ marginTop: space.sm }}>
                    <Button
                      small
                      kind="secondary"
                      title="Clear Selection"
                      onPress={() => setSelectedFiles([])}
                    />
                  </View>
                </View>
              )}
            </Card>

            <View
              style={{
                flexDirection: 'row',
                justifyContent: 'space-between',
                alignItems: 'center',
                marginBottom: space.md,
              }}
            >
              <H>Nearby Devices ({nearbyList.length})</H>
              <T small muted>
                Scanning Wi-Fi...
              </T>
            </View>

            {nearbyList.length === 0 ? (
              <Card style={{ padding: space.xl, alignItems: 'center' }}>
                <Icon name="phone" size={32} />
                <View style={{ marginTop: space.md }}>
                  <T muted small>
                    No nearby devices detected yet. Ensure other Android or Windows devices are
                    connected to the same Wi-Fi with LifeSync open.
                  </T>
                </View>
              </Card>
            ) : (
              nearbyList.map((peer) => (
                <Card key={peer.deviceId} style={{ marginBottom: space.md }}>
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                    <View style={{ flexDirection: 'row', gap: space.md, alignItems: 'center' }}>
                      <View
                        style={{
                          width: 40,
                          height: 40,
                          borderRadius: 20,
                          backgroundColor: p.highlight,
                          alignItems: 'center',
                          justifyContent: 'center',
                        }}
                      >
                        <Icon name={peer.deviceType === 'android' ? 'phone' : 'desktop'} size={20} />
                      </View>
                      <View>
                        <T bold>{peer.deviceName}</T>
                        <T muted small>
                          {peer.addresses[0] || '127.0.0.1'} ({peer.deviceType})
                        </T>
                      </View>
                    </View>
                    <Button
                      small
                      title="Send"
                      disabled={selectedFiles.length === 0}
                      onPress={() => handleSendToPeer(peer)}
                    />
                  </View>
                </Card>
              ))
            )}
          </View>
        )}

        {/* Tab Content: Receive */}
        {tab === 'receive' && (
          <Card style={{ padding: space.xl, alignItems: 'center' }}>
            <ActivityIndicator size="large" color={p.primary} style={{ marginBottom: space.md }} />
            <View style={{ marginBottom: space.xs }}>
              <H>Ready to Receive Files</H>
            </View>
            <T muted small>
              Other Android and Windows devices on this Wi-Fi network can discover and send files
              directly to this phone.
            </T>
          </Card>
        )}

        {/* Tab Content: History */}
        {tab === 'history' && (
          <View>
            <View style={{ marginBottom: space.md }}>
              <H>Recent Transfers</H>
            </View>
            {history.length === 0 ? (
              <Card style={{ padding: space.xl, alignItems: 'center' }}>
                <T muted small>
                  No transfers completed yet.
                </T>
              </Card>
            ) : (
              history.map((item) => (
                <Card key={item.id} style={{ marginBottom: space.sm }}>
                  <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center' }}>
                    <View>
                      <T bold>{item.fileName}</T>
                      <T muted small>
                        {item.direction.toUpperCase()} • {formatBytes(item.size)} • {item.peerName}
                      </T>
                    </View>
                    <Pill label="Verified" tone={undefined} />
                  </View>
                </Card>
              ))
            )}
          </View>
        )}
      </ScrollView>
    </Screen>
  );
}
