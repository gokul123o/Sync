import type { Db, SqlValue } from '@/db/types';

export type Invoke = <T>(cmd: string, args?: Record<string, unknown>) => Promise<T>;

/**
 * Db over the Rust `db_*` commands (one rusqlite connection in the main process).
 * An async lock serialises every call, and `transaction` holds the lock for its whole duration while
 * issuing BEGIN/COMMIT/ROLLBACK as ordinary statements, so no other caller can interleave with it.
 */
export function createTauriDb(call: Invoke): Db {
  let tail: Promise<unknown> = Promise.resolve();
  const locked = <T>(fn: () => Promise<T>): Promise<T> => {
    const p = tail.then(fn, fn);
    tail = p.catch(() => undefined);
    return p;
  };

  const raw = {
    exec: (sql: string) => call<void>('db_exec', { sql }),
    run: (sql: string, params: SqlValue[] = []) => call<{ changes: number }>('db_run', { sql, params }),
    all: <T>(sql: string, params: SqlValue[] = []) => call<T[]>('db_all', { sql, params }),
    get: async <T>(sql: string, params: SqlValue[] = []) =>
      (await call<T[]>('db_all', { sql, params }))[0] as T | undefined,
  };

  return {
    exec: (sql) => locked(() => raw.exec(sql)),
    run: (sql, params) => locked(() => raw.run(sql, params)),
    all: <T>(sql: string, params?: SqlValue[]) => locked(() => raw.all<T>(sql, params)),
    get: <T>(sql: string, params?: SqlValue[]) => locked(() => raw.get<T>(sql, params)),
    transaction: <T>(fn: (tx: Db) => Promise<T>) =>
      locked(async () => {
        await raw.exec('BEGIN IMMEDIATE');
        try {
          const out = await fn({
            ...raw,
            transaction: () => {
              throw new Error('Nested transactions are not supported');
            },
          });
          await raw.exec('COMMIT');
          return out;
        } catch (e) {
          try {
            await raw.exec('ROLLBACK');
          } catch {
            /* connection already rolled back */
          }
          throw e;
        }
      }),
  };
}
