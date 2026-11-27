import { DatabaseSync } from 'node:sqlite';
import type { Invoke } from '~/platform/tauriDb';

/**
 * In-process stand-in for the Rust side, used by tests only. It reproduces the SEMANTICS the app
 * depends on (single SQLite connection executing plain statements, credential allow-list, toast
 * scheduling with replace-by-tag), but it is NOT proof of real Windows behaviour: that is covered by
 * the ignored `cargo test` OS tests and the manual checklist (docs/windows-testing.md).
 */
export interface FakeTauri {
  call: Invoke;
  db: DatabaseSync;
  secrets: Map<string, string>;
  /** Scheduled toasts by tag. */
  toasts: Map<
    string,
    {
      tag: string;
      fireAtMs: number;
      launch: string;
      title: string;
      body: string;
      actions: { label: string; url: string }[];
      silent: boolean;
    }
  >;
  commands: string[];
  failNext: Set<string>;
  setting: string;
  reopenDb(): FakeTauri;
}

const SECRET_NAMES = ['access', 'refresh', 'user', 'device'];

export function makeFakeTauri(
  opts: { file?: string; secrets?: Map<string, string>; toasts?: FakeTauri['toasts'] } = {},
): FakeTauri {
  const db = new DatabaseSync(opts.file ?? ':memory:');
  db.exec('PRAGMA foreign_keys = ON;');
  const secrets = opts.secrets ?? new Map<string, string>();
  const toasts: FakeTauri['toasts'] = opts.toasts ?? new Map();
  const fake: FakeTauri = {
    db,
    secrets,
    toasts,
    commands: [],
    failNext: new Set(),
    setting: 'enabled',
    reopenDb: () => makeFakeTauri({ file: opts.file, secrets, toasts }),
    call: (async (cmd: string, args: Record<string, unknown> = {}) => {
      fake.commands.push(cmd);
      if (fake.failNext.delete(cmd)) throw new Error(`${cmd} failed (injected)`);
      switch (cmd) {
        case 'db_exec': {
          const sql = String(args.sql);
          if (!sql.trim() || /^\s*(attach|detach)/i.test(sql)) throw new Error('statement not allowed');
          db.exec(sql);
          return undefined;
        }
        case 'db_run': {
          const r = db.prepare(String(args.sql)).run(...((args.params as never[]) ?? []));
          return { changes: Number(r.changes) };
        }
        case 'db_all':
          return db.prepare(String(args.sql)).all(...((args.params as never[]) ?? []));
        case 'secret_get':
          if (!SECRET_NAMES.includes(String(args.name))) throw new Error('unknown secret name');
          return secrets.get(String(args.name)) ?? null;
        case 'secret_set':
          if (!SECRET_NAMES.includes(String(args.name))) throw new Error('unknown secret name');
          secrets.set(String(args.name), String(args.value));
          return undefined;
        case 'secret_delete':
          if (!SECRET_NAMES.includes(String(args.name))) throw new Error('unknown secret name');
          secrets.delete(String(args.name));
          return undefined;
        case 'notif_status':
          return { supported: true, aumid: 'app.lifesync.desktop', setting: fake.setting };
        case 'notif_list':
          return [...toasts.values()].map((t) => ({ tag: t.tag, fireAtMs: t.fireAtMs, launch: t.launch }));
        case 'notif_schedule': {
          const req = args.req as {
            tag: string;
            fireAtMs: number;
            title: string;
            body: string;
            launch: string;
            actions: { label: string; url: string }[];
            silent: boolean;
          };
          if (!/^(occ:[0-9a-f-]{36}(\+[md]\d{1,5})?|test:\d{1,20})$/.test(req.tag))
            throw new Error('invalid notification tag');
          if (!req.launch.startsWith('lifesync://')) throw new Error('invalid launch url');
          if (req.fireAtMs <= Date.now()) throw new Error('delivery time is in the past');
          toasts.set(req.tag, { ...req }); // replace-by-tag, like the Rust implementation
          return undefined;
        }
        case 'notif_cancel':
          return toasts.delete(String(args.tag)) ? 1 : 0;
        default:
          throw new Error(`unknown command ${cmd}`);
      }
    }) as Invoke,
  };
  return fake;
}
