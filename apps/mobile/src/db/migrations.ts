import type { Db } from './types';

/**
 * Versioned schema. Rules:
 *  - append-only: never edit a released migration, add the next version;
 *  - each migration runs in one transaction together with the `PRAGMA user_version` bump
 *    (a crash mid-migration leaves the previous version intact);
 *  - the outbox is never dropped or rewritten destructively: pending user changes must survive upgrades.
 */
export const MIGRATIONS: { version: number; sql: string }[] = [
  {
    version: 1,
    sql: `
      CREATE TABLE reminders (
        id TEXT PRIMARY KEY NOT NULL,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT '',
        due_at TEXT NOT NULL,
        timezone TEXT NOT NULL,
        all_day INTEGER NOT NULL DEFAULT 0,
        priority INTEGER NOT NULL DEFAULT 1,
        is_completed INTEGER NOT NULL DEFAULT 0,
        completed_at TEXT,
        snoozed_until TEXT,
        recurrence TEXT,
        revision INTEGER NOT NULL DEFAULT 0,
        server_json TEXT,
        local_only INTEGER NOT NULL DEFAULT 0,
        deleted_local INTEGER NOT NULL DEFAULT 0
      );
      CREATE INDEX idx_reminders_due ON reminders (is_completed, due_at);
      CREATE INDEX idx_reminders_recurring ON reminders (recurrence) WHERE recurrence IS NOT NULL;

      CREATE TABLE occurrences (
        occurrence_id TEXT PRIMARY KEY NOT NULL,
        series_id TEXT NOT NULL,
        original_start TEXT NOT NULL,
        timezone TEXT NOT NULL,
        all_day INTEGER NOT NULL,
        scheduled_at TEXT NOT NULL,
        effective_at TEXT NOT NULL,
        overdue_at TEXT NOT NULL,
        snoozed_until TEXT,
        status TEXT NOT NULL,
        completed_at TEXT,
        title TEXT NOT NULL,
        description TEXT NOT NULL DEFAULT '',
        category TEXT NOT NULL DEFAULT '',
        priority INTEGER NOT NULL DEFAULT 1,
        override_revision INTEGER NOT NULL DEFAULT 0,
        series_revision INTEGER NOT NULL DEFAULT 0,
        server_json TEXT
      );
      CREATE INDEX idx_occ_effective ON occurrences (status, effective_at);
      CREATE INDEX idx_occ_series ON occurrences (series_id);

      CREATE TABLE outbox (
        seq INTEGER PRIMARY KEY AUTOINCREMENT,
        op_id TEXT NOT NULL UNIQUE,
        idempotency_key TEXT NOT NULL,
        entity_type TEXT NOT NULL,
        entity_id TEXT NOT NULL,
        op_type TEXT NOT NULL,
        base_revision INTEGER,
        depends_on TEXT,
        data TEXT NOT NULL,
        state TEXT NOT NULL DEFAULT 'pending',
        attempts INTEGER NOT NULL DEFAULT 0,
        next_attempt_at INTEGER NOT NULL DEFAULT 0,
        last_error TEXT,
        conflict_json TEXT,
        label TEXT,
        created_at INTEGER NOT NULL
      );
      CREATE INDEX idx_outbox_entity ON outbox (entity_type, entity_id);
      CREATE INDEX idx_outbox_state ON outbox (state, next_attempt_at);

      CREATE TABLE notif_map (
        occurrence_id TEXT PRIMARY KEY NOT NULL,
        native_id TEXT NOT NULL,
        fire_at INTEGER NOT NULL,
        reminder_id TEXT NOT NULL,
        revision INTEGER,
        fingerprint TEXT NOT NULL,
        status TEXT NOT NULL,
        updated_at INTEGER NOT NULL
      );

      CREATE TABLE action_log (
        dedupe_key TEXT PRIMARY KEY NOT NULL,
        op_id TEXT,
        action TEXT NOT NULL,
        created_at INTEGER NOT NULL
      );

      CREATE TABLE kv (
        key TEXT PRIMARY KEY NOT NULL,
        value TEXT NOT NULL
      );
    `,
  },
  {
    // Phase 5: specialised reminders (kind/details/enabled live on the reminder; occurrences of a
    // series are joined to it at read time, so they never go stale) + append-only adherence history.
    version: 2,
    sql: `
      ALTER TABLE reminders ADD COLUMN kind TEXT NOT NULL DEFAULT 'reminder';
      ALTER TABLE reminders ADD COLUMN details TEXT NOT NULL DEFAULT '{}';
      ALTER TABLE reminders ADD COLUMN enabled INTEGER NOT NULL DEFAULT 1;
      CREATE INDEX idx_reminders_kind ON reminders (kind) WHERE kind <> 'reminder';

      CREATE TABLE adherence (
        id TEXT PRIMARY KEY NOT NULL,
        medication_id TEXT NOT NULL,
        medication_name TEXT NOT NULL,
        occurrence_id TEXT NOT NULL,
        original_start TEXT NOT NULL,
        scheduled_at TEXT NOT NULL,
        status TEXT NOT NULL,
        occurred_at TEXT NOT NULL,
        snoozed_until TEXT,
        revision INTEGER NOT NULL DEFAULT 0,
        local_only INTEGER NOT NULL DEFAULT 0,
        server_json TEXT
      );
      CREATE INDEX idx_adherence_sched ON adherence (scheduled_at);
      CREATE INDEX idx_adherence_occ ON adherence (occurrence_id);
      CREATE INDEX idx_adherence_med ON adherence (medication_id, scheduled_at);
    `,
  },
];

export const LATEST_VERSION = MIGRATIONS[MIGRATIONS.length - 1].version;

export async function getSchemaVersion(db: Db): Promise<number> {
  const row = await db.get<{ user_version: number }>('PRAGMA user_version');
  return row?.user_version ?? 0;
}

export async function migrate(db: Db, migrations = MIGRATIONS): Promise<number> {
  let current = await getSchemaVersion(db);
  const latest = migrations[migrations.length - 1].version;
  if (current > latest) {
    throw new Error(`Database schema v${current} is newer than this app supports (v${latest}).`);
  }
  for (const m of migrations) {
    if (m.version <= current) continue;
    await db.transaction(async (tx) => {
      await tx.exec(m.sql);
      await tx.exec(`PRAGMA user_version = ${m.version}`);
    });
    current = m.version;
  }
  return current;
}
