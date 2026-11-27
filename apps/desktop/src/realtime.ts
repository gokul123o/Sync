import { z } from 'zod';

/** Minimal socket surface so the client is testable without a real WebSocket. */
export interface Socket {
  onMessage(cb: (text: string) => void): void;
  onClose(cb: (code: number | null) => void): void;
  close(): void;
}
export type Connector = (url: string, headers: Record<string, string>) => Promise<Socket>;

export type RealtimeState = 'stopped' | 'connecting' | 'connected' | 'disconnected';

const eventSchema = z.discriminatedUnion('type', [
  z.object({ type: z.literal('hello'), cursor: z.number() }),
  z.object({ type: z.literal('changes_available'), cursor: z.number() }),
  z.object({ type: z.literal('device_revoked'), device_id: z.string() }),
  z.object({ type: z.literal('sync_error'), code: z.string() }),
  z.object({ type: z.literal('auth_expired') }),
  z.object({ type: z.literal('pong') }),
]);

export function toWebSocketUrl(apiBase: string): string {
  const u = new URL(apiBase);
  u.protocol = u.protocol === 'https:' ? 'wss:' : 'ws:';
  u.pathname = '/ws/sync/';
  u.search = '';
  return u.toString();
}

export function reconnectDelayMs(attempt: number, random = Math.random()): number {
  const raw = Math.min(60_000, 1_000 * 2 ** Math.min(attempt, 10));
  return Math.round(raw * (0.5 + random / 2));
}

export interface RealtimeDeps {
  url: string;
  connect: Connector;
  /** Fresh access token (refreshing if needed), or null when signed out. */
  getToken: () => Promise<string | null>;
  /** A wake-up arrived: run a normal pull sync. Durable sync stays authoritative. */
  onChangesAvailable: (reason: string) => void;
  onRevoked: () => void;
  onState?: (s: RealtimeState) => void;
  getLocalCursor: () => Promise<number>;
  setTimer?: (fn: () => void, ms: number) => unknown;
  clearTimer?: (h: unknown) => void;
  random?: () => number;
}

/**
 * Wake-up channel only. Events never carry reminder content and are never trusted as data:
 * every event just triggers the normal pull sync. If the socket drops we reconnect with bounded
 * backoff, and the caller's periodic poll plus a pull on every reconnect recover anything missed.
 */
export class RealtimeClient {
  private socket: Socket | null = null;
  private attempt = 0;
  private timer: unknown = null;
  private running = false;
  state: RealtimeState = 'stopped';

  constructor(private d: RealtimeDeps) {}

  private set(s: RealtimeState) {
    this.state = s;
    this.d.onState?.(s);
  }

  start(): void {
    if (this.running) return; // never register twice
    this.running = true;
    void this.open();
  }

  stop(): void {
    this.running = false;
    if (this.timer) (this.d.clearTimer ?? clearTimeout)(this.timer as never);
    this.timer = null;
    this.socket?.close();
    this.socket = null;
    this.set('stopped');
  }

  private scheduleReconnect() {
    if (!this.running || this.timer) return;
    const delay = reconnectDelayMs(this.attempt++, (this.d.random ?? Math.random)());
    this.timer = (this.d.setTimer ?? setTimeout)(() => {
      this.timer = null;
      void this.open();
    }, delay);
  }

  private async open(): Promise<void> {
    if (!this.running || this.socket) return;
    this.set('connecting');
    try {
      const token = await this.d.getToken();
      if (!token) {
        this.set('disconnected');
        return; // signed out: nothing to connect; start() is called again after sign-in
      }
      const sock = await this.d.connect(this.d.url, { Authorization: `Bearer ${token}` });
      if (!this.running) {
        sock.close();
        return;
      }
      this.socket = sock;
      sock.onMessage((text) => void this.handle(text));
      sock.onClose(() => {
        if (this.socket !== sock) return;
        this.socket = null;
        this.set('disconnected');
        this.scheduleReconnect();
      });
    } catch {
      this.set('disconnected');
      this.scheduleReconnect();
    }
  }

  private async handle(text: string): Promise<void> {
    let json: unknown;
    try {
      json = JSON.parse(text);
    } catch {
      return;
    }
    const parsed = eventSchema.safeParse(json);
    if (!parsed.success) return; // unknown frames are ignored
    const ev = parsed.data;
    switch (ev.type) {
      case 'hello':
        this.attempt = 0;
        this.set('connected');
        // After every (re)connect catch up if the server is ahead, covering events missed while offline.
        if (ev.cursor > (await this.d.getLocalCursor())) this.d.onChangesAvailable('ws:hello');
        break;
      case 'changes_available':
        this.d.onChangesAvailable('ws:changes');
        break;
      case 'device_revoked':
        this.stop();
        this.d.onRevoked();
        break;
      case 'auth_expired':
        // Socket is closed by the server; the reconnect fetches a refreshed token via getToken().
        break;
      default:
        break;
    }
  }
}
