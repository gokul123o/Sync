import { spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { existsSync, mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

/**
 * Starts the REAL Django backend (backend/, test settings: SQLite file, in-memory channel layer).
 * LIFESYNC_PYTHON selects the interpreter (default: the repo .venv); LIFESYNC_E2E_URL targets a
 * server you started yourself.
 */
const PORT = process.env.LIFESYNC_E2E_PORT ?? '8766';
let server: ChildProcess | null = null;

async function waitFor(url: string, timeoutMs: number) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      if ((await fetch(url)).ok) return;
    } catch {
      /* not up yet */
    }
    if (Date.now() > end) throw new Error(`Backend did not start: ${url}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

export async function setup() {
  if (process.env.LIFESYNC_E2E_URL) {
    process.env.LIFESYNC_E2E_BASE = process.env.LIFESYNC_E2E_URL;
    return;
  }
  const root = resolve(dirname(fileURLToPath(import.meta.url)), '../../../..');
  const python =
    process.env.LIFESYNC_PYTHON ??
    join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  if (!existsSync(python)) throw new Error(`Python not found at ${python}. Set LIFESYNC_PYTHON.`);
  const dir = mkdtempSync(join(tmpdir(), 'lifesync-desktop-e2e-'));
  const dbFile = join(dir, 'e2e.sqlite3').split('\\').join('/');
  const env = {
    ...process.env,
    DJANGO_SETTINGS_MODULE: 'config.settings_test',
    TEST_DATABASE_URL: `sqlite:///${dbFile}`,
    PYTHONUNBUFFERED: '1',
  };
  const cwd = join(root, 'backend');
  const mig = spawnSync(python, ['manage.py', 'migrate', '--noinput'], { cwd, env, encoding: 'utf8' });
  if (mig.status !== 0) throw new Error(`migrate failed:\n${mig.stdout}\n${mig.stderr}`);
  server = spawn(python, ['manage.py', 'runserver', `127.0.0.1:${PORT}`, '--noreload'], { cwd, env, stdio: 'ignore' });
  process.env.LIFESYNC_E2E_BASE = `http://127.0.0.1:${PORT}`;
  await waitFor(`http://127.0.0.1:${PORT}/health/live/`, 60_000);
}

export async function teardown() {
  if (!server?.pid) return;
  if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(server.pid), '/T', '/F']);
  else server.kill('SIGTERM');
}
