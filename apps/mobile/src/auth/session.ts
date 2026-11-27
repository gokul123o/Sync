import { API_PREFIX } from '@/config';
import type { AuthResponse, AuthUser } from '@/api/types';
import { ApiError, NetworkError, SessionExpiredError, createHttp } from '@/api/http';

export interface Credentials {
  access: string;
  refresh: string;
  userId: string;
  email: string;
}

/** Secure persistence for credentials. Production impl = expo-secure-store (secureTokenStore.ts). */
export interface TokenStore {
  getCredentials(): Promise<Credentials | null>;
  setCredentials(c: Credentials): Promise<void>;
  clearCredentials(): Promise<void>;
  /** Device identity survives sign-out so the same install keeps one registered device. */
  getDeviceId(): Promise<string | null>;
  setDeviceId(id: string | null): Promise<void>;
}

export interface SessionDeps {
  store: TokenStore;
  baseUrl: string;
  deviceName: () => string;
  /** Platform reported to the backend when registering this device. */
  platform?: 'android' | 'windows' | 'other';
  fetchImpl?: typeof fetch;
}

type Listener = () => void;

/**
 * Owns credentials and token refresh.
 *  - Access/refresh tokens live only in the TokenStore (SecureStore); never in SQLite or logs.
 *  - Refresh is single-flight: concurrent 401s share one refresh call (the backend rotates refresh
 *    tokens, so two parallel refreshes would invalidate each other).
 *  - A *network* failure during refresh keeps the credentials (we are just offline); only an
 *    explicit server rejection ends the session.
 */
export class Session {
  private cache: Credentials | null | undefined;
  private inflight: Promise<string> | null = null;
  private expiredListeners = new Set<Listener>();
  private changeListeners = new Set<Listener>();
  private http: ReturnType<typeof createHttp>;

  constructor(private deps: SessionDeps) {
    this.http = createHttp({
      baseUrl: deps.baseUrl,
      fetchImpl: deps.fetchImpl,
      getAccessToken: async () => null,
      refreshAccessToken: async () => {
        throw new SessionExpiredError();
      },
    });
  }

  onExpired(l: Listener): () => void {
    this.expiredListeners.add(l);
    return () => this.expiredListeners.delete(l);
  }

  onChange(l: Listener): () => void {
    this.changeListeners.add(l);
    return () => this.changeListeners.delete(l);
  }

  private notifyChange() {
    this.changeListeners.forEach((l) => l());
  }

  async credentials(): Promise<Credentials | null> {
    if (this.cache === undefined) this.cache = await this.deps.store.getCredentials();
    return this.cache;
  }

  async isSignedIn(): Promise<boolean> {
    return (await this.credentials()) !== null;
  }

  getAccessToken = async (): Promise<string | null> => (await this.credentials())?.access ?? null;

  getDeviceId = (): Promise<string | null> => this.deps.store.getDeviceId();

  refreshAccessToken = (): Promise<string> => {
    if (!this.inflight) {
      this.inflight = this.doRefresh().finally(() => {
        this.inflight = null;
      });
    }
    return this.inflight;
  };

  private async doRefresh(): Promise<string> {
    const creds = await this.credentials();
    if (!creds) throw new SessionExpiredError();
    try {
      const out = await this.http.post<{ access: string; refresh: string }>(
        `${API_PREFIX}/auth/token/refresh/`,
        { refresh: creds.refresh },
        { auth: false },
      );
      const next = { ...creds, access: out.access, refresh: out.refresh };
      await this.deps.store.setCredentials(next);
      this.cache = next;
      return next.access;
    } catch (e) {
      if (e instanceof NetworkError) throw e; // offline: keep the session
      if (e instanceof ApiError && (e.status === 401 || e.status === 400 || e.status === 403)) {
        await this.endSession();
        throw new SessionExpiredError();
      }
      throw e; // 5xx/429: transient
    }
  }

  private async endSession() {
    await this.deps.store.clearCredentials();
    this.cache = null;
    this.notifyChange();
    this.expiredListeners.forEach((l) => l());
  }

  private async authenticate(
    path: string,
    body: Record<string, unknown>,
    reuseDevice = true,
  ): Promise<AuthResponse> {
    // A brand-new account has no devices yet, so registration always registers this install afresh.
    const savedDevice = reuseDevice ? await this.deps.store.getDeviceId() : null;
    const attempt = (withDevice: boolean) =>
      this.http.post<AuthResponse>(
        `${API_PREFIX}${path}`,
        {
          ...body,
          ...(withDevice && savedDevice
            ? { device_id: savedDevice }
            : { device_name: this.deps.deviceName(), platform: this.deps.platform ?? 'android' }),
        },
        { auth: false },
      );
    let out: AuthResponse;
    try {
      out = await attempt(true);
    } catch (e) {
      // Saved device unknown/revoked/owned by someone else: register a fresh one.
      if (savedDevice && e instanceof ApiError && (e.status === 404 || e.status === 403)) {
        out = await attempt(false);
      } else {
        throw e;
      }
    }
    await this.deps.store.setCredentials({
      access: out.access,
      refresh: out.refresh,
      userId: out.user.id,
      email: out.user.email,
    });
    if (out.device) await this.deps.store.setDeviceId(out.device.id);
    this.cache = {
      access: out.access,
      refresh: out.refresh,
      userId: out.user.id,
      email: out.user.email,
    };
    this.notifyChange();
    return out;
  }

  async login(email: string, password: string): Promise<AuthUser> {
    return (await this.authenticate('/auth/login/', { email: email.trim(), password })).user;
  }

  async register(email: string, password: string, displayName?: string): Promise<AuthUser> {
    const body: Record<string, unknown> = { email: email.trim(), password };
    if (displayName?.trim()) body.display_name = displayName.trim();
    return (await this.authenticate('/auth/register/', body, false)).user;
  }

  /** Best-effort server logout (blacklists the refresh token), then always clear local credentials. */
  async logout(): Promise<void> {
    const creds = await this.credentials();
    if (creds) {
      try {
        await this.http.post(
          `${API_PREFIX}/auth/logout/`,
          { refresh: creds.refresh },
          { auth: false, headers: { Authorization: `Bearer ${creds.access}` } },
        );
      } catch {
        /* offline or expired: local sign-out still proceeds */
      }
    }
    await this.deps.store.clearCredentials();
    this.cache = null;
    this.notifyChange();
  }
}
