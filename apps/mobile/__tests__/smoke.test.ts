import { migrate, LATEST_VERSION } from '@/db/migrations';
import { createNodeDb } from './helpers/nodeDb';

test('node:sqlite adapter runs migrations', async () => {
  const db = createNodeDb();
  expect(await migrate(db)).toBe(LATEST_VERSION);
  expect(
    await db.all("SELECT name FROM sqlite_master WHERE type='table' AND name='outbox'"),
  ).toHaveLength(1);
});
