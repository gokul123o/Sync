import { DEFAULTS } from '@/config';

/** Error returned by the server in the standard envelope {"error": {"code","message","details"}}. */
export class ApiError extends Error {
  constructor(
    public readonly status: number,
    public readonly code: string,
    message: string,
    public readonly details: unknown = null,
    public readonly retryAfter: number | null = null,
  ) {
    super(message);
    this.name = 'ApiError';
  }

  /** Worth retrying later without changing the request. */
  get retryable(): boolean {
    return this.status >= 500 || this.status === 429 || this.status === 408;
  }
}

/** Transport failure: offline, DNS, timeout. Always retryable. */
export class NetworkError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'NetworkError';
  }
}

export class SessionExpiredError extends ApiError {
  constructor() {
    super(401, 'session_expired', 'Your session has expired. Please sign in again.');
    this.name = 'SessionExpiredError';
  }
}

export interface HttpDeps {
  baseUrl: string;
  /** Returns the current access token (or null when signed out). */
  getAccessToken: () => Promise<string | null>;
  /** Obtains a new access token using the stored refresh token. Throws SessionExpiredError when impossible. */
  refreshAccessToken: () => Promise<string>;
  fetchImpl?: typeof fetch;
  timeoutMs?: number;
}

export interface RequestOptions {
  body?: unknown;
  query?: Record<string, string | number | boolean | undefined | null>;
  headers?: Record<string, string>;
  /** Default true. Login/register/refresh pass false. */
  auth?: boolean;
}

function buildUrl(base: string, path: string, query?: RequestOptions['query']): string {
  const url = path.startsWith('http') ? path : base + path;
  if (!query) return url;
  const parts: string[] = [];
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null) continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`);
  }
  return parts.length ? `${url}${url.includes('?') ? '&' : '?'}${parts.join('&')}` : url;
}

export function createHttp(deps: HttpDeps) {
  const fetchFn = deps.fetchImpl ?? fetch;
  const timeoutMs = deps.timeoutMs ?? DEFAULTS.requestTimeoutMs;

  async function once(
    method: string,
    path: string,
    opts: RequestOptions,
    token: string | null,
  ): Promise<Response> {
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), timeoutMs);
    try {
      return await fetchFn(buildUrl(deps.baseUrl, path, opts.query), {
        method,
        headers: {
          Accept: 'application/json',
          ...(opts.body !== undefined ? { 'Content-Type': 'application/json' } : {}),
          ...(token ? { Authorization: `Bearer ${token}` } : {}),
          ...opts.headers,
        },
        body: opts.body !== undefined ? JSON.stringify(opts.body) : undefined,
        signal: controller.signal,
      });
    } catch (e) {
      const aborted = e instanceof Error && e.name === 'AbortError';
      throw new NetworkError(aborted ? 'Request timed out.' : 'Cannot reach the server.');
    } finally {
      clearTimeout(timer);
    }
  }

  async function toError(res: Response): Promise<ApiError> {
    let code = `http_${res.status}`;
    let message = `Request failed (${res.status}).`;
    let details: unknown = null;
    try {
      const body = (await res.json()) as {
        error?: { code?: string; message?: string; details?: unknown };
      };
      if (body?.error) {
        code = body.error.code ?? code;
        message = body.error.message ?? message;
        details = body.error.details ?? null;
      }
    } catch {
      /* non-JSON error body (proxy page etc.) */
    }
    const retryHeader = res.headers.get('Retry-After');
    const retryDetail =
      details && typeof details === 'object' && 'retry_after' in details
        ? Number((details as { retry_after: unknown }).retry_after)
        : null;
    const retryAfter = retryHeader ? Number(retryHeader) : retryDetail;
    return new ApiError(
      res.status,
      code,
      message,
      details,
      Number.isFinite(retryAfter) ? retryAfter : null,
    );
  }

  async function request<T>(method: string, path: string, opts: RequestOptions = {}): Promise<T> {
    const useAuth = opts.auth !== false;
    let token = useAuth ? await deps.getAccessToken() : null;
    let res = await once(method, path, opts, token);
    if (res.status === 401 && useAuth) {
      // One refresh + one retry. Refresh is single-flight in the session manager.
      token = await deps.refreshAccessToken();
      res = await once(method, path, opts, token);
    }
    if (!res.ok) {
      const err = await toError(res);
      if (res.status === 401 && useAuth) throw new SessionExpiredError();
      throw err;
    }
    if (res.status === 204) return undefined as T;
    return (await res.json()) as T;
  }

  return {
    request,
    get: <T>(path: string, opts?: RequestOptions) => request<T>('GET', path, opts),
    post: <T>(path: string, body?: unknown, opts?: RequestOptions) =>
      request<T>('POST', path, { ...opts, body: body ?? {} }),
    patch: <T>(path: string, body?: unknown, opts?: RequestOptions) =>
      request<T>('PATCH', path, { ...opts, body: body ?? {} }),
    del: <T>(path: string, opts?: RequestOptions) => request<T>('DELETE', path, opts),
  };
}

export type Http = ReturnType<typeof createHttp>;

/** True for failures that should be retried later (offline, 5xx, 429). */
export function isRetryable(e: unknown): boolean {
  return e instanceof NetworkError || (e instanceof ApiError && e.retryable);
}
