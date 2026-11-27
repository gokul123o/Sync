/** Minimal async SQL interface. Production = expo-sqlite (expoDb.ts); tests = node:sqlite (__tests__/helpers). */
export type SqlValue = string | number | null;

export interface Db {
  exec(sql: string): Promise<void>;
  run(sql: string, params?: SqlValue[]): Promise<{ changes: number }>;
  all<T = Record<string, unknown>>(sql: string, params?: SqlValue[]): Promise<T[]>;
  get<T = Record<string, unknown>>(sql: string, params?: SqlValue[]): Promise<T | undefined>;
  /** Runs `fn` atomically. Throwing rolls everything back. Calls must not be nested on the same Db. */
  transaction<T>(fn: (tx: Db) => Promise<T>): Promise<T>;
}
