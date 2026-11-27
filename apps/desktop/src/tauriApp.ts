import { invoke } from '@tauri-apps/api/core';
import { listen } from '@tauri-apps/api/event';
import { disable, enable, isEnabled } from '@tauri-apps/plugin-autostart';
import { getCurrent, onOpenUrl } from '@tauri-apps/plugin-deep-link';
import { fetch as tauriFetch } from '@tauri-apps/plugin-http';
import WebSocket from '@tauri-apps/plugin-websocket';
import { CredentialManagerStore } from '~/platform/secureStore';
import { createTauriDb, type Invoke } from '~/platform/tauriDb';
import { WindowsToastPort } from '~/platform/toastPort';
import type { Connector } from '~/realtime';
import type { Platform } from '~/runtime';
import { buildServices, type Services } from '~/services';

/** True inside the Tauri shell; false in a plain browser (npm run dev without tauri). */
export const inTauri = typeof window !== 'undefined' && '__TAURI_INTERNALS__' in window;

const call: Invoke = (cmd, args) => invoke(cmd, args);

let services: Promise<Services> | null = null;

/** Lazily builds the app's services on the real Windows adapters. */
export function getServices(): Promise<Services> {
  if (!services) {
    services = buildServices({
      db: createTauriDb(call),
      store: new CredentialManagerStore(call),
      port: new WindowsToastPort(call),
      // Requests go through the Rust HTTP plugin (scoped by capabilities), not the webview, so no CORS.
      fetchImpl: tauriFetch as unknown as typeof fetch,
    });
  }
  return services;
}

export const toastPort = new WindowsToastPort(call);

const connector: Connector = async (url, headers) => {
  const ws = await WebSocket.connect(url, { headers });
  let onMsg: (t: string) => void = () => undefined;
  let onClose: (c: number | null) => void = () => undefined;
  ws.addListener((msg) => {
    if (msg.type === 'Text' && typeof msg.data === 'string') onMsg(msg.data);
    else if (msg.type === 'Close') onClose(msg.data?.code ?? null);
  });
  return {
    onMessage: (cb) => {
      onMsg = cb;
    },
    onClose: (cb) => {
      onClose = cb;
    },
    close: () => {
      void ws.disconnect().catch(() => undefined);
    },
  };
};

export const tauriPlatform: Platform = {
  onOpenUrl: async (cb) => onOpenUrl(cb),
  getCurrentUrls: () => getCurrent(),
  onTraySync: async (cb) => listen('tray-sync', () => cb()),
  setCloseToTray: (enabled) => call('set_close_to_tray', { enabled }),
  showWindow: () => call('show_main_window'),
  connector,
};

export const launchAtLogin = {
  isEnabled: () => isEnabled(),
  set: (on: boolean) => (on ? enable() : disable()),
};

export const quitApp = () => call('quit_app');

/** Open a meeting link in the default browser. Rust re-validates (https only) before handing it to Windows. */
export const openExternal = (url: string) => call('open_external', { url });

export interface NotificationDiagnostics {
  supported: boolean;
  setting: string;
  scheduled: number;
}

export async function notificationDiagnostics(): Promise<NotificationDiagnostics> {
  const s = await toastPort.status();
  const list = await toastPort.listScheduled();
  return {
    supported: s.supported,
    setting: s.setting,
    scheduled: list.filter((x) => x.identifier.startsWith('occ:')).length,
  };
}
