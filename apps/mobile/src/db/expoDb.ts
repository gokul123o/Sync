import * as SQLite from 'expo-sqlite';
import type { Db, SqlValue } from './types';

type Runner = Pick<
  SQLite.SQLiteDatabase,
  'execAsync' | 'runAsync' | 'getAllAsync' | 'getFirstAsync'
>;

function wrap(r: Runner, transaction: Db['transaction']): Db {
  return {
    exec: (sql) => r.execAsync(sql),
    run: async (sql, params = []) => ({ changes: (await r.runAsync(sql, params)).changes }),
    all: <T>(sql: string, params: SqlValue[] = []) => r.getAllAsync<T>(sql, params) as Promise<T[]>,
    get: async <T>(sql: string, params: SqlValue[] = []) =>
      ((await r.getFirstAsync<T>(sql, params)) ?? undefined) as T | undefined,
    transaction,
  };
}

/** expo-sqlite backed Db. Transactions use exclusive transactions so no other query interleaves. */
export async function openExpoDb(name = 'lifesync.db'): Promise<Db> {
  const raw = await SQLite.openDatabaseAsync(name);
  await raw.execAsync('PRAGMA journal_mode = WAL; PRAGMA foreign_keys = ON;');
  const db: Db = wrap(
    raw,
    // Resolve only AFTER the transaction has committed. Resolving inside the callback (as this
    // once did) lets the caller start its next statement or transaction before the commit lands:
    // on a fresh install the second migration then ran before the first was saved and failed
    // with "no such table: reminders".
    async (fn) => {
      let result: Awaited<ReturnType<typeof fn>>;
      await raw.withExclusiveTransactionAsync(async (txn) => {
        const inner: Db = wrap(txn, () => {
          throw new Error('Nested transactions are not supported');
        });
        result = await fn(inner);
      });
      return result!;
    },
  );
  return db;
}
