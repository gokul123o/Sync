/**
 * Starts the REAL Django backend (backend/, test settings: SQLite file, in-memory channel layer) for
 * the end-to-end tests. Set LIFESYNC_PYTHON to a Python 3.13 with backend/requirements-dev.txt installed
 * (defaults to the repo's .venv). Set LIFESYNC_E2E_URL to use an already running server instead.
 */
const { spawn, spawnSync } = require('node:child_process');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

const PORT = process.env.LIFESYNC_E2E_PORT || '8765';

async function waitFor(url, timeoutMs) {
  const end = Date.now() + timeoutMs;
  for (;;) {
    try {
      const r = await fetch(url);
      if (r.ok) return;
    } catch {
      /* not up yet */
    }
    if (Date.now() > end) throw new Error(`Backend did not start: ${url}`);
    await new Promise((r) => setTimeout(r, 300));
  }
}

module.exports = async () => {
  if (process.env.LIFESYNC_E2E_URL) {
    process.env.LIFESYNC_E2E_BASE = process.env.LIFESYNC_E2E_URL;
    return;
  }
  const root = path.resolve(__dirname, '../../../..');
  const python =
    process.env.LIFESYNC_PYTHON ||
    path.join(root, '.venv', process.platform === 'win32' ? 'Scripts/python.exe' : 'bin/python');
  if (!fs.existsSync(python)) {
    throw new Error(`Python not found at ${python}. Set LIFESYNC_PYTHON (see README).`);
  }
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'lifesync-e2e-'));
  const dbFile = path.join(dir, 'e2e.sqlite3').replace(/\\/g, '/');
  const env = {
    ...process.env,
    DJANGO_SETTINGS_MODULE: 'config.settings_test',
    TEST_DATABASE_URL: `sqlite:///${dbFile}`,
    PYTHONUNBUFFERED: '1',
  };
  const cwd = path.join(root, 'backend');
  const mig = spawnSync(python, ['manage.py', 'migrate', '--noinput'], {
    cwd,
    env,
    encoding: 'utf8',
  });
  if (mig.status !== 0) throw new Error(`migrate failed:\n${mig.stdout}\n${mig.stderr}`);
  const server = spawn(python, ['manage.py', 'runserver', `127.0.0.1:${PORT}`, '--noreload'], {
    cwd,
    env,
    stdio: 'ignore',
  });
  global.__LIFESYNC_SERVER__ = server;
  process.env.LIFESYNC_E2E_BASE = `http://127.0.0.1:${PORT}`;
  await waitFor(`http://127.0.0.1:${PORT}/health/live/`, 60_000);
};
