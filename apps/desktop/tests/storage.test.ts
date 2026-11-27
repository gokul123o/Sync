import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import type { ApiReminder } from '@/api/types';
import { LATEST_VERSION, getSchemaVersion, migrate } from '@/db/migrations';
import { applyServerReminder, getKv, getReminder, listOutbox, listReminders, setKv } from '@/db/repo';
import { ReminderService } from '@/domain/reminderService';
import { buildServices } from '~/services';
import { CredentialManagerStore } from '~/platform/secureStore';
import { WindowsToastPort } from '~/platform/toastPort';
import { createTauriDb } from '~/platform/tauriDb';
import { makeFakeTauri } from './helpers/fakeTauri';

const clock = { now: () => Date.now(), random: () => 0.5, uuid: () => crypto.randomUUID() };
const snap = (over: Partial<ApiReminder> = {}): ApiReminder => ({
  id: crypto.randomUUID(),
  title: 'Pay rent',
  description: '',
  category: '',
  due_at: new Date(Date.now() + 36 * 3600_000).toISOString().replace(/\.\d+Z$/, 'Z'),
  timezone: 'Asia/Kolkata',
  all_day: false,
  priority: 1,
  status: 'active',
  is_completed: false,
  completed_at: null,
  snoozed_until: null,
  recurrence: null,
  series_id: null,
  created_at: '2030-01-01T00:00:00Z',
  updated_at: '2030-01-01T00:00:00Z',
  revision: 1,
  deleted_at: null,
  ...over,
});

describe('Tauri SQLite adapter', () => {
  test('creates the versioned schema on first launch and is idempotent', async () => {
    const tauri = makeFakeTauri();
    const db = createTauriDb(tauri.call);
    expect(await migrate(db)).toBe(LATEST_VERSION);
    expect(await migrate(db)).toBe(LATEST_VERSION);
    expect(await getSchemaVersion(db)).toBe(LATEST_VERSION);
    const tables = (await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'")).map(
      (t) => t.name,
    );
    for (const t of ['reminders', 'occurrences', 'outbox', 'notif_map', 'kv', 'action_log'])
      expect(tables).toContain(t);
  });

  test('cached reminders and the pending queue survive an application restart', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'lifesync-desktop-'));
    const file = join(dir, 'lifesync.db');
    let tauri = makeFakeTauri({ file });
    let db = createTauriDb(tauri.call);
    await migrate(db);
    const server = snap({ title: 'From server' });
    await db.transaction((tx) => applyServerReminder(tx, server));
    const svc = new ReminderService(db, clock, { afterLocalChange: () => undefined });
    const localId = await svc.create({ title: 'Made offline', due_at: server.due_at, timezone: 'UTC' });
    await setKv(db, 'cursor', '42');
    const [op] = await listOutbox(db);
    tauri.db.close(); // the process exits

    tauri = makeFakeTauri({ file }); // the process starts again
    db = createTauriDb(tauri.call);
    await migrate(db);
    expect((await getReminder(db, server.id))?.title).toBe('From server');
    expect(await getReminder(db, localId)).toMatchObject({ title: 'Made offline', local_only: true });
    expect(await getKv(db, 'cursor')).toBe('42');
    const after = await listOutbox(db);
    expect(after).toHaveLength(1);
    expect(after[0]).toMatchObject({ op_id: op.op_id, idempotency_key: op.idempotency_key, state: 'pending' });
    tauri.db.close();
  });

  test('a failing transaction rolls back every statement', async () => {
    const tauri = makeFakeTauri();
    const db = createTauriDb(tauri.call);
    await migrate(db);
    await expect(
      db.transaction(async (tx) => {
        await tx.run("INSERT INTO kv (key, value) VALUES ('a', '1')");
        await tx.run("INSERT INTO kv (key, value) VALUES ('b', '2')");
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect(await getKv(db, 'a')).toBeNull();
    // A constraint violation inside a transaction also rolls back the earlier statements.
    await expect(
      db.transaction(async (tx) => {
        await tx.run("INSERT INTO kv (key, value) VALUES ('c', '3')");
        await tx.run("INSERT INTO kv (key, value) VALUES ('c', 'dup')");
      }),
    ).rejects.toThrow();
    expect(await getKv(db, 'c')).toBeNull();
    // The connection is usable afterwards.
    await setKv(db, 'ok', 'yes');
    expect(await getKv(db, 'ok')).toBe('yes');
  });

  test('nothing interleaves with a running transaction (calls are serialised)', async () => {
    const tauri = makeFakeTauri();
    const db = createTauriDb(tauri.call);
    await migrate(db);
    const order: string[] = [];
    const slowTx = db.transaction(async (tx) => {
      order.push('tx-start');
      await tx.run("INSERT INTO kv VALUES ('t', '1')");
      await new Promise((r) => setTimeout(r, 30));
      order.push('tx-end');
    });
    const outside = db.run("INSERT INTO kv VALUES ('o', '1')").then(() => order.push('outside'));
    await Promise.all([slowTx, outside]);
    expect(order).toEqual(['tx-start', 'tx-end', 'outside']);
  });

  test('nested transactions are refused instead of corrupting state', async () => {
    const tauri = makeFakeTauri();
    const db = createTauriDb(tauri.call);
    await migrate(db);
    await expect(db.transaction((tx) => tx.transaction(async () => 1))).rejects.toThrow(/Nested/);
    await setKv(db, 'still', 'works');
  });

  test('the Rust side refuses ATTACH and empty SQL (mirrored guard)', async () => {
    const tauri = makeFakeTauri();
    const db = createTauriDb(tauri.call);
    await expect(db.exec("ATTACH DATABASE 'x.db' AS x")).rejects.toThrow();
    await expect(db.exec('   ')).rejects.toThrow();
  });
});

describe('account isolation', () => {
  async function services(tauri = makeFakeTauri()) {
    return {
      tauri,
      svc: await buildServices({
        db: createTauriDb(tauri.call),
        store: new CredentialManagerStore(tauri.call),
        port: new WindowsToastPort(tauri.call),
        fetchImpl: (async () => new Response('{}', { status: 500 })) as typeof fetch,
        baseUrl: 'http://127.0.0.1:1',
      }),
    };
  }

  test('a different account signing in wipes the previous account data and its notifications', async () => {
    const { tauri, svc } = await services();
    await svc.adoptUser('user-a');
    const due = new Date(Date.now() + 40 * 3600_000).toISOString().replace(/\.\d+Z$/, 'Z');
    await svc.reminders.create({ title: 'Private A', due_at: due, timezone: 'UTC' });
    await svc.reconciler.request('t');
    expect(tauri.toasts.size).toBe(1);
    expect(await listReminders(svc.db)).toHaveLength(1);

    await svc.adoptUser('user-b');
    expect(await listReminders(svc.db)).toHaveLength(0);
    expect(await listOutbox(svc.db)).toHaveLength(0);
    expect(tauri.toasts.size).toBe(0);
    expect(await getKv(svc.db, 'user_id')).toBe('user-b');
  });

  test('the same account signing in again keeps its local data and queue', async () => {
    const { svc } = await services();
    await svc.adoptUser('user-a');
    await svc.reminders.create({
      title: 'Mine',
      due_at: new Date(Date.now() + 40 * 3600_000).toISOString(),
      timezone: 'UTC',
    });
    await svc.adoptUser('user-a');
    expect(await listReminders(svc.db)).toHaveLength(1);
    expect(await listOutbox(svc.db)).toHaveLength(1);
  });
});

describe('secrets', () => {
  test('tokens go to the credential store only, never into SQLite', async () => {
    const tauri = makeFakeTauri();
    const fetchImpl = (async () =>
      new Response(
        JSON.stringify({
          user: { id: 'u1', email: 'a@example.com', display_name: '' },
          device: { id: 'dev-1', name: 'PC', platform: 'windows' },
          access: 'ACCESS-SECRET-123',
          refresh: 'REFRESH-SECRET-456',
        }),
        { status: 200, headers: { 'Content-Type': 'application/json' } },
      )) as typeof fetch;
    const svc = await buildServices({
      db: createTauriDb(tauri.call),
      store: new CredentialManagerStore(tauri.call),
      port: new WindowsToastPort(tauri.call),
      fetchImpl,
      baseUrl: 'http://127.0.0.1:1',
    });
    await svc.session.login('a@example.com', 'a-password-that-must-not-be-stored');
    await svc.adoptUser('u1');
    await svc.reminders.create({
      title: 'x',
      due_at: new Date(Date.now() + 40 * 3600_000).toISOString(),
      timezone: 'UTC',
    });
    expect(tauri.secrets.get('access')).toBe('ACCESS-SECRET-123');
    expect(tauri.secrets.get('refresh')).toBe('REFRESH-SECRET-456');
    // Dump every table: no secret may appear anywhere.
    const dump: string[] = [];
    for (const { name } of tauri.db.prepare("SELECT name FROM sqlite_master WHERE type='table'").all() as {
      name: string;
    }[]) {
      dump.push(JSON.stringify(tauri.db.prepare(`SELECT * FROM ${name}`).all()));
    }
    const all = dump.join('\n');
    for (const secret of ['ACCESS-SECRET-123', 'REFRESH-SECRET-456', 'a-password-that-must-not-be-stored']) {
      expect(all).not.toContain(secret);
    }
  });

  test('the credential store rejects names outside its allow-list', async () => {
    const tauri = makeFakeTauri();
    await expect(tauri.call('secret_get', { name: 'password' })).rejects.toThrow();
    await expect(tauri.call('secret_set', { name: '../x', value: 'v' })).rejects.toThrow();
  });

  test('logout clears credentials but keeps the device identity', async () => {
    const tauri = makeFakeTauri();
    const store = new CredentialManagerStore(tauri.call);
    await store.setCredentials({ access: 'a', refresh: 'r', userId: 'u', email: 'e@x.com' });
    await store.setDeviceId('dev-1');
    await store.clearCredentials();
    expect(await store.getCredentials()).toBeNull();
    expect(await store.getDeviceId()).toBe('dev-1');
  });
});
