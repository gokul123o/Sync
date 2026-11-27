import { ApiError, NetworkError, SessionExpiredError, createHttp, isRetryable } from '@/api/http';
import { MemoryTokenStore } from '@/auth/memoryTokenStore';
import { Session } from '@/auth/session';

type Route = (url: URL, init: RequestInit) => Response | 'offline' | Promise<Response | 'offline'>;

function fetchWith(
  route: Route,
  log: { path: string; auth?: string; body?: any }[] = [],
): typeof fetch {
  return (async (input: string, init: RequestInit = {}) => {
    const url = new URL(input);
    log.push({
      path: url.pathname,
      auth: (init.headers as Record<string, string>)?.Authorization,
      body: init.body ? JSON.parse(String(init.body)) : undefined,
    });
    const out = await route(url, init);
    if (out === 'offline') throw new TypeError('Network request failed');
    return out;
  }) as unknown as typeof fetch;
}

const json = (status: number, body: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });

const authBody = (access = 'acc1', refresh = 'ref1', device = 'dev-1') => ({
  user: { id: 'u1', email: 'a@example.com', display_name: '' },
  device: { id: device, name: 'Phone', platform: 'android' },
  access,
  refresh,
});

function makeSession(route: Route, store = new MemoryTokenStore(), log: any[] = []) {
  const session = new Session({
    store,
    baseUrl: 'http://api',
    deviceName: () => 'Pixel',
    fetchImpl: fetchWith(route, log),
  });
  return { session, store, log };
}

describe('login / registration', () => {
  test('successful login stores credentials in the secure store and registers the device', async () => {
    const { session, store, log } = makeSession((url) =>
      url.pathname.endsWith('/auth/login/') ? json(200, authBody()) : json(404, {}),
    );
    const user = await session.login('  A@Example.com ', 'pw');
    expect(user.email).toBe('a@example.com');
    expect(store.creds).toMatchObject({ access: 'acc1', refresh: 'ref1', userId: 'u1' });
    expect(store.device).toBe('dev-1');
    expect(log[0].body).toMatchObject({
      email: 'A@Example.com',
      device_name: 'Pixel',
      platform: 'android',
    });
    expect(JSON.stringify(log)).not.toContain('Bearer'); // login is unauthenticated
  });

  test('a known device id is reused on the next login', async () => {
    const store = new MemoryTokenStore();
    store.device = 'dev-9';
    const { session, log } = makeSession(() => json(200, authBody('a', 'r', 'dev-9')), store);
    await session.login('a@example.com', 'pw');
    expect(log[0].body).toMatchObject({ device_id: 'dev-9' });
    expect(log[0].body.device_name).toBeUndefined();
  });

  test('a revoked/unknown saved device falls back to registering a new one', async () => {
    const store = new MemoryTokenStore();
    store.device = 'old';
    let n = 0;
    const { session, log } = makeSession(
      () =>
        n++ === 0
          ? json(404, { error: { code: 'device_not_found', message: 'x' } })
          : json(200, authBody('a', 'r', 'new')),
      store,
    );
    await session.login('a@example.com', 'pw');
    expect(log).toHaveLength(2);
    expect(log[1].body.device_name).toBe('Pixel');
    expect(store.device).toBe('new');
  });

  test('invalid credentials: ApiError with the server message, nothing stored', async () => {
    const { session, store } = makeSession(() =>
      json(400, {
        error: {
          code: 'validation_error',
          message: 'Invalid input.',
          details: { non_field_errors: ['Invalid email or password.'] },
        },
      }),
    );
    await expect(session.login('a@example.com', 'bad')).rejects.toMatchObject({
      status: 400,
      code: 'validation_error',
    });
    expect(store.creds).toBeNull();
    expect(await session.isSignedIn()).toBe(false);
  });

  test('network failure during login surfaces as NetworkError', async () => {
    const { session } = makeSession(() => 'offline');
    await expect(session.login('a@example.com', 'pw')).rejects.toBeInstanceOf(NetworkError);
  });

  test('registration sends display name only when given', async () => {
    const { session, log } = makeSession(() => json(201, authBody()));
    await session.register('a@example.com', 'long-pass-phrase', ' Gokul ');
    expect(log[0].path).toBe('/api/v1/auth/register/');
    expect(log[0].body.display_name).toBe('Gokul');
  });
});

test('registering a new account never sends a saved device id (regression: a second account on the same install)', async () => {
  const store = new MemoryTokenStore();
  store.device = 'dev-old';
  const { session, log } = makeSession(() => json(201, authBody('a', 'r', 'dev-new')), store);
  await session.register('b@example.com', 'long-pass-phrase');
  expect(log[0].body.device_id).toBeUndefined();
  expect(log[0].body).toMatchObject({ device_name: 'Pixel', platform: 'android' });
  expect(store.device).toBe('dev-new');
});

describe('authenticated requests and token refresh', () => {
  function setup(route: Route) {
    const store = new MemoryTokenStore();
    store.creds = { access: 'old', refresh: 'r0', userId: 'u1', email: 'a@example.com' };
    const log: any[] = [];
    const { session } = makeSession(route, store, log);
    const http = createHttp({
      baseUrl: 'http://api',
      fetchImpl: fetchWith(route, log),
      getAccessToken: session.getAccessToken,
      refreshAccessToken: session.refreshAccessToken,
    });
    return { session, store, log, http };
  }

  test('401 triggers one refresh and one retry with the rotated token', async () => {
    const { http, store, log } = setup((url, init) => {
      if (url.pathname.endsWith('/token/refresh/'))
        return json(200, { access: 'new', refresh: 'r1' });
      return (init.headers as any).Authorization === 'Bearer new'
        ? json(200, { ok: 1 })
        : json(401, { error: { code: 'not_authenticated', message: 'x' } });
    });
    expect(await http.get('/api/v1/auth/me/')).toEqual({ ok: 1 });
    expect(store.creds).toMatchObject({ access: 'new', refresh: 'r1' }); // rotated refresh token persisted
    expect(log.map((l) => l.path)).toEqual([
      '/api/v1/auth/me/',
      '/api/v1/auth/token/refresh/',
      '/api/v1/auth/me/',
    ]);
  });

  test('parallel 401s share ONE refresh call (refresh tokens rotate, a second call would be rejected)', async () => {
    let refreshes = 0;
    const { http } = setup(async (url, init) => {
      if (url.pathname.endsWith('/token/refresh/')) {
        refreshes++;
        await new Promise((r) => setTimeout(r, 20));
        return json(200, { access: 'new', refresh: 'r1' });
      }
      return (init.headers as any).Authorization === 'Bearer new' ? json(200, {}) : json(401, {});
    });
    await Promise.all([http.get('/a'), http.get('/b'), http.get('/c')]);
    expect(refreshes).toBe(1);
  });

  test('refresh rejected: session ends, credentials are cleared, listeners fire, caller gets SessionExpiredError', async () => {
    const { http, store, session } = setup((url) =>
      url.pathname.endsWith('/token/refresh/')
        ? json(401, { error: { code: 'token_not_valid', message: 'x' } })
        : json(401, {}),
    );
    const expired = jest.fn();
    session.onExpired(expired);
    await expect(http.get('/api/v1/reminders/')).rejects.toBeInstanceOf(SessionExpiredError);
    expect(store.creds).toBeNull();
    expect(expired).toHaveBeenCalledTimes(1);
  });

  test('offline during refresh keeps the session (we are offline, not logged out)', async () => {
    const { http, store } = setup((url) =>
      url.pathname.endsWith('/token/refresh/') ? 'offline' : json(401, {}),
    );
    await expect(http.get('/x')).rejects.toBeInstanceOf(NetworkError);
    expect(store.creds).not.toBeNull();
  });

  test('server errors during refresh (5xx) keep the session', async () => {
    const { http, store } = setup((url) =>
      url.pathname.endsWith('/token/refresh/')
        ? json(503, { error: { code: 'x', message: 'down' } })
        : json(401, {}),
    );
    await expect(http.get('/x')).rejects.toMatchObject({ status: 503 });
    expect(store.creds).not.toBeNull();
  });

  test('retry-after and error envelope are parsed; retryability classification', async () => {
    const { http } = setup(() =>
      json(
        429,
        {
          error: { code: 'throttled', message: 'Too many requests.', details: { retry_after: 12 } },
        },
        { 'Retry-After': '12' },
      ),
    );
    const err = await http.get('/x').catch((e) => e);
    expect(err).toBeInstanceOf(ApiError);
    expect(err).toMatchObject({ status: 429, code: 'throttled', retryAfter: 12 });
    expect(isRetryable(err)).toBe(true);
    expect(isRetryable(new ApiError(400, 'validation_error', 'x'))).toBe(false);
    expect(isRetryable(new NetworkError('x'))).toBe(true);
  });

  test('non-JSON error bodies (proxy pages) still produce a usable ApiError', async () => {
    const { http } = setup(() => new Response('<html>Bad gateway</html>', { status: 502 }));
    await expect(http.get('/x')).rejects.toMatchObject({ status: 502, code: 'http_502' });
  });

  test('requests time out instead of hanging', async () => {
    const hang: typeof fetch = ((_: string, init: RequestInit) =>
      new Promise((_res, rej) =>
        init.signal?.addEventListener('abort', () =>
          rej(Object.assign(new Error('aborted'), { name: 'AbortError' })),
        ),
      )) as unknown as typeof fetch;
    const http = createHttp({
      baseUrl: 'http://x',
      fetchImpl: hang,
      getAccessToken: async () => null,
      refreshAccessToken: async () => '',
      timeoutMs: 30,
    });
    await expect(http.get('/x', { auth: false })).rejects.toThrow(/timed out/i);
  });
});

describe('logout', () => {
  test('clears local credentials even when the server call fails; blacklists the refresh token when it can', async () => {
    const store = new MemoryTokenStore();
    store.creds = { access: 'a', refresh: 'r', userId: 'u', email: 'e@x.com' };
    const log: any[] = [];
    const { session } = makeSession(() => 'offline', store, log);
    await session.logout();
    expect(store.creds).toBeNull();

    store.creds = { access: 'a', refresh: 'r', userId: 'u', email: 'e@x.com' };
    const ok = makeSession(() => json(204, null), store, log);
    await ok.session.logout();
    const call = log.find((l) => l.path.endsWith('/auth/logout/'));
    expect(call.body).toEqual({ refresh: 'r' });
    expect(call.auth).toBe('Bearer a');
    expect(store.creds).toBeNull();
  });
});
