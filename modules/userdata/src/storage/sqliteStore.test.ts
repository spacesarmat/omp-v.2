import { describe, expect, it } from 'vitest';
import { SqliteStorageBackend } from './sqliteBackend.js';
import { FakeSqliteDriver } from './fakeSqliteDriver.testutil.js';
import { UserDataStore } from '../store.js';
import type { Progress } from '../types.js';

const PROGRESS: Progress = {
  profileId: 'p1',
  mediaType: 'movie',
  tmdbId: 550,
  season: 0,
  episode: 0,
  positionMs: 600000,
  durationMs: 5400000,
  completed: false,
  updatedAt: 1733900000000,
  dataEpoch: 'epoch-1',
};

describe('UserDataStore with SqliteStorageBackend', () => {
  it('writes and reads data through the SQLite backend and reopens it', async () => {
    const driver = new FakeSqliteDriver();
    const backend = new SqliteStorageBackend({ driver });
    const store = new UserDataStore({
      storageBackend: backend,
      now: () => 1733900000000,
      randomId: (() => {
        let n = 0;
        return () => `op-${(n += 1)}`;
      })(),
      uuidProvider: () => '01900000-0000-7000-8000-000000000001',
    });
    await store.init('acc1');
    await store.putProgress(PROGRESS);
    expect(await store.countOutbox()).toBe(1);
    const items = await store.listContinueWatching(10, { profileId: 'p1' });
    expect(items).toHaveLength(1);
    expect(items[0]).toMatchObject({ tmdbId: 550, positionMs: 600000 });
    store.close();

    const reopened = new UserDataStore({ storageBackend: backend });
    await reopened.init('acc1');
    expect(await reopened.countOutbox()).toBe(1);
    expect(await reopened.listContinueWatching(10, { profileId: 'p1' })).toHaveLength(1);
    reopened.close();
  });

  it('rejects a store with both factory and storageBackend', () => {
    const driver = new FakeSqliteDriver();
    expect(
      () =>
        new UserDataStore({
          factory: {} as IDBFactory,
          storageBackend: new SqliteStorageBackend({ driver }),
        }),
    ).toThrow(/either factory or storageBackend/);
  });

  it('rejects a store without factory or storageBackend', () => {
    expect(() => new UserDataStore({})).toThrow(/IDBFactory or storageBackend/);
  });

  it('does not expose an IDB database getter for a SQLite store', async () => {
    const backend = new SqliteStorageBackend({ driver: new FakeSqliteDriver() });
    const store = new UserDataStore({ storageBackend: backend });
    await store.init('acc1');
    expect(() => store.database).toThrow(/only available for IndexedDB/);
    store.close();
  });
});
