import { LATEST_VERSION, MIGRATIONS, getSchemaVersion, migrate } from '@/db/migrations';
import {
  applyServerReminder,
  getReminder,
  listCompletedItems,
  listItems,
  listOutbox,
  listReminders,
  listSeriesOccurrences,
  reapplyReminder,
  replaceOccurrenceWindow,
  wipeAll,
} from '@/db/repo';
import type { Db } from '@/db/types';
import { isOverdue } from '@/domain/model';
import { ReminderService, LocalActionError } from '@/domain/reminderService';
import { isValidTimeZone, isoToLocalFields, localToIso, zonedToInstant } from '@/domain/time';
import { markRejected, markConflict } from '@/sync/outbox';
import { createNodeDb } from './helpers/nodeDb';
import { makeClock, makeDb, occSnap, reminderSnap } from './helpers/env';

describe('time conversion follows the backend DST policy', () => {
  test('ordinary zones', () => {
    expect(localToIso('2030-01-15', '09:00', 'Asia/Kolkata')).toBe('2030-01-15T03:30:00Z');
    expect(localToIso('2030-07-01', '12:00', 'America/New_York')).toBe('2030-07-01T16:00:00Z');
    expect(localToIso('2030-01-15', '00:00', 'UTC')).toBe('2030-01-15T00:00:00Z');
  });

  test('nonexistent local time (spring forward) is shifted forward by the gap', () => {
    expect(localToIso('2030-03-10', '02:30', 'America/New_York')).toBe('2030-03-10T07:30:00Z'); // = 03:30 EDT
  });

  test('ambiguous local time (fall back) resolves to the first instant', () => {
    expect(localToIso('2030-11-03', '01:30', 'America/New_York')).toBe('2030-11-03T05:30:00Z'); // EDT, not EST
  });

  test('round trip and validation', () => {
    expect(isoToLocalFields('2030-01-15T03:30:00Z', 'Asia/Kolkata')).toEqual({
      date: '2030-01-15',
      time: '09:00',
    });
    expect(isValidTimeZone('Europe/Paris')).toBe(true);
    expect(isValidTimeZone('Mars/Base')).toBe(false);
    expect(new Date(zonedToInstant(2030, 3, 11, 9, 0, 'America/New_York')).toISOString()).toBe(
      '2030-03-11T13:00:00.000Z',
    );
  });
});

describe('migrations', () => {
  test('fresh database reaches the latest version and is idempotent', async () => {
    const db = createNodeDb();
    expect(await migrate(db)).toBe(LATEST_VERSION);
    expect(await migrate(db)).toBe(LATEST_VERSION);
    expect(await getSchemaVersion(db)).toBe(LATEST_VERSION);
    const tables = (
      await db.all<{ name: string }>("SELECT name FROM sqlite_master WHERE type='table'")
    ).map((t) => t.name);
    for (const t of ['reminders', 'occurrences', 'outbox', 'notif_map', 'kv', 'action_log'])
      expect(tables).toContain(t);
  });

  test('a future schema is refused instead of being damaged', async () => {
    const db = createNodeDb();
    await db.exec(`PRAGMA user_version = ${LATEST_VERSION + 5}`);
    await expect(migrate(db)).rejects.toThrow(/newer than this app/);
  });

  test('a failing migration rolls back completely and keeps the previous version and data', async () => {
    const db = createNodeDb();
    await migrate(db);
    const bad = [
      ...MIGRATIONS,
      { version: LATEST_VERSION + 1, sql: 'CREATE TABLE half (x); THIS IS NOT SQL;' },
    ];
    await db.run("INSERT INTO kv (key, value) VALUES ('keep','me')");
    await expect(migrate(db, bad)).rejects.toThrow();
    expect(await getSchemaVersion(db)).toBe(LATEST_VERSION);
    expect(await db.all("SELECT name FROM sqlite_master WHERE name='half'")).toHaveLength(0);
    expect(await db.get('SELECT value FROM kv WHERE key = ?', ['keep'])).toEqual({ value: 'me' });
  });

  test('upgrading from v1 with pending operations keeps them (additive migration)', async () => {
    const db = createNodeDb();
    await migrate(db, [MIGRATIONS[0]]);
    await db.run(
      "INSERT INTO outbox (op_id, idempotency_key, entity_type, entity_id, op_type, data, created_at) VALUES ('o','o','reminder','e','update','{}',1)",
    );
    const future = [
      ...MIGRATIONS,
      { version: 2, sql: 'ALTER TABLE reminders ADD COLUMN extra TEXT;' },
    ];
    expect(await migrate(db, future)).toBe(2);
    expect(await db.all('SELECT op_id FROM outbox')).toEqual([{ op_id: 'o' }]);
  });
});

describe('local state = server snapshot + pending operations', () => {
  let db: Db;
  let service: ReminderService;
  const clock = makeClock();
  beforeEach(async () => {
    db = await makeDb();
    service = new ReminderService(db, clock, { afterLocalChange: () => undefined });
  });
  const server = (s: ReturnType<typeof reminderSnap>) =>
    db.transaction((tx) => applyServerReminder(tx, s));

  test('created locally: visible immediately as local_only, with revision 0', async () => {
    const id = await service.create({
      title: 'Milk',
      due_at: '2030-01-22T03:30:00Z',
      timezone: 'UTC',
      priority: 2,
    });
    expect(await getReminder(db, id)).toMatchObject({
      title: 'Milk',
      local_only: true,
      revision: 0,
      priority: 2,
    });
    expect((await listItems(db, {}))[0]).toMatchObject({ pending: true, title: 'Milk' });
  });

  test('edits are optimistic, and a newer server snapshot is merged UNDER still-pending changes', async () => {
    const r = reminderSnap({ title: 'Old', revision: 1 });
    await server(r);
    await service.update(r.id, { title: 'Mine' });
    await server({ ...r, revision: 2, priority: 3, category: 'Work' }); // other device changed other fields
    expect(await getReminder(db, r.id)).toMatchObject({
      title: 'Mine',
      priority: 3,
      category: 'Work',
      revision: 2,
    });
  });

  test('delete only hides the row; a rejected delete restores it', async () => {
    const r = reminderSnap();
    await server(r);
    await service.remove(r.id);
    expect(await listReminders(db)).toHaveLength(0);
    expect(await listItems(db, {})).toHaveLength(0);
    const [op] = await listOutbox(db);
    await db.transaction((tx) => markRejected(tx, op.op_id, 'nope'));
    await db.transaction((tx) => reapplyReminder(tx, r.id));
    expect(await listReminders(db)).toHaveLength(1);
  });

  test('a server tombstone removes the reminder and its cached occurrences', async () => {
    const s = { ...reminderSnap({ recurrence: { rrule: 'FREQ=DAILY', exdates: [] } }) };
    s.series_id = s.id;
    await server(s);
    await db.transaction((tx) =>
      replaceOccurrenceWindow(
        tx,
        [occSnap(s.id, 22)],
        '2030-01-19T00:00:00Z',
        '2030-02-01T00:00:00Z',
      ),
    );
    expect(await listSeriesOccurrences(db, s.id, '2030-01-01T00:00:00Z')).toHaveLength(1);
    await server({ ...s, revision: 2, deleted_at: '2030-01-20T00:00:00Z' });
    expect(await getReminder(db, s.id)).toBeUndefined();
    expect(await listSeriesOccurrences(db, s.id, '2030-01-01T00:00:00Z')).toHaveLength(0);
  });

  test('stale server snapshots (older revision) are ignored', async () => {
    const r = reminderSnap({ revision: 5, title: 'Fresh' });
    await server(r);
    await server({ ...r, revision: 3, title: 'Stale' });
    expect((await getReminder(db, r.id))?.title).toBe('Fresh');
  });

  test('conflict: the optimistic change is no longer applied to the local view', async () => {
    const r = reminderSnap({ title: 'S', revision: 1 });
    await server(r);
    await service.update(r.id, { title: 'Mine' });
    const [op] = await listOutbox(db);
    await db.transaction(async (tx) => {
      await markConflict(tx, op.op_id, { server_revision: 2 });
      await applyServerReminder(tx, { ...r, revision: 2, title: 'Theirs' });
    });
    expect((await getReminder(db, r.id))?.title).toBe('Theirs');
  });

  test('local action guards give clear errors', async () => {
    const r = reminderSnap();
    await server(r);
    const [item] = await listItems(db, {});
    await expect(service.skip(item)).rejects.toThrow(LocalActionError); // not recurring
    await service.complete(item);
    const [done] = await listItems(db, { status: 'completed' });
    await expect(service.snooze(done, '2030-02-01T00:00:00Z')).rejects.toThrow(/active/);
  });

  test('overdue rule: active and past overdue_at; completed never', async () => {
    await server(reminderSnap({ due_at: '2030-01-19T03:30:00Z' }));
    await server(
      reminderSnap({
        due_at: '2030-01-19T03:30:00Z',
        is_completed: true,
        status: 'completed',
        completed_at: '2030-01-19T04:00:00Z',
      }),
    );
    const all = await listItems(db, {});
    expect(all.filter((i) => isOverdue(i, clock.now())).length).toBe(1);
    expect((await listCompletedItems(db)).length).toBe(1);
    const overdue = await listItems(db, {
      status: 'active',
      overdueBefore: new Date(clock.now()).toISOString(),
    });
    expect(overdue).toHaveLength(1);
  });

  test('search and category filters (SQL LIKE is escaped)', async () => {
    await server(reminderSnap({ title: '100% sure', category: 'Home' }));
    await server(reminderSnap({ title: 'Other', category: 'Work' }));
    expect((await listReminders(db, { search: '100%' })).map((r) => r.title)).toEqual([
      '100% sure',
    ]);
    expect(await listReminders(db, { search: 'zzz' })).toHaveLength(0);
    expect((await listReminders(db, { category: 'work' })).map((r) => r.title)).toEqual(['Other']);
  });

  test('large collections page efficiently', async () => {
    await db.transaction(async (tx) => {
      for (let i = 0; i < 1500; i++)
        await applyServerReminder(
          tx,
          reminderSnap({
            title: `r${i}`,
            due_at: new Date(Date.parse('2030-02-01T00:00:00Z') + i * 60000).toISOString(),
          }),
        );
    });
    const page = await listReminders(db, { limit: 50, offset: 100 });
    expect(page).toHaveLength(50);
    expect(page[0].title).toBe('r100');
  });

  test('wipeAll clears every user table but keeps the schema', async () => {
    await server(reminderSnap());
    await service.create({ title: 'x', due_at: '2030-01-22T03:30:00Z', timezone: 'UTC' });
    await wipeAll(db);
    expect(await listReminders(db)).toHaveLength(0);
    expect(await listOutbox(db)).toHaveLength(0);
    expect(await getSchemaVersion(db)).toBe(LATEST_VERSION);
  });
});
