import { DatabaseSync } from 'node:sqlite';
import type { Db, SqlValue } from '@/db/types';

/** Real SQLite (node:sqlite) behind the app's Db interface: genuine SQL, constraints and transactions. */
export function createNodeDb(file = ':memory:'): Db & { raw: DatabaseSync; close(): void } {
  const raw = new DatabaseSync(file);
  raw.exec('PRAGMA foreign_keys = ON;');
  let chain: Promise<unknown> = Promise.resolve();
  let inTx = false;

  const base = {
    async exec(sql: string) {
      raw.exec(sql);
    },
    async run(sql: string, params: SqlValue[] = []) {
      const r = raw.prepare(sql).run(...params);
      return { changes: Number(r.changes) };
    },
    async all<T>(sql: string, params: SqlValue[] = []) {
      return raw.prepare(sql).all(...params) as T[];
    },
    async get<T>(sql: string, params: SqlValue[] = []) {
      return (raw.prepare(sql).get(...params) ?? undefined) as T | undefined;
    },
  };

  const db: Db & { raw: DatabaseSync; close(): void } = {
    ...base,
    raw,
    close: () => raw.close(),
    transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T> {
      const run = async () => {
        if (inTx) throw new Error('Nested transaction');
        inTx = true;
        raw.exec('BEGIN IMMEDIATE');
        try {
          const out = await fn({
            ...base,
            transaction: () => {
              throw new Error('Nested transaction');
            },
          });
          raw.exec('COMMIT');
          return out;
        } catch (e) {
          raw.exec('ROLLBACK');
          throw e;
        } finally {
          inTx = false;
        }
      };
      const p = chain.then(run, run);
      chain = p.catch(() => undefined);
      return p;
    },
  };
  return db;
}
