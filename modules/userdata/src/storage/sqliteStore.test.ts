import { describe, expect, it } from 'vitest';
import { SqliteStorageBackend } from './sqliteBackend.js';
import { FakeSqliteDriver } from './fakeSqliteDriver.testutil.js';
import { UserDataStore } from '../store.js';
import type { Progress } from '../types.js';
import type { StorageBackend } from './types.js';

function deferred(): { promise: Promise<void>; resolve: () => void } {
  let resolve!: () => void;
  const promise = new Promise<void>((r) => {
    resolve = r;
  });
  return { promise, resolve };
}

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

  it('shares one pending open for concurrent same-account init calls', async () => {
    const base = new SqliteStorageBackend({ driver: new FakeSqliteDriver() });
    const gate = deferred();
    let opens = 0;
    const backend: StorageBackend = {
      async open(accountId, options) {
        opens += 1;
        const storage = await base.open(accountId, options);
        await gate.promise;
        return storage;
      },
      deleteDatabase: (accountId) => base.deleteDatabase(accountId),
    };
    const store = new UserDataStore({ storageBackend: backend });
    const first = store.init('acc1');
    const second = store.init('acc1');
    expect(opens).toBe(1);
    gate.resolve();
    await Promise.all([first, second]);
    store.close();
    await expect(base.deleteDatabase('acc1')).resolves.toBeUndefined();
  });

  it('closes an open that finishes after close()', async () => {
    const base = new SqliteStorageBackend({ driver: new FakeSqliteDriver() });
    const gate = deferred();
    const opened = deferred();
    const backend: StorageBackend = {
      async open(accountId, options) {
        const storage = await base.open(accountId, options);
        opened.resolve();
        await gate.promise;
        return storage;
      },
      deleteDatabase: (accountId) => base.deleteDatabase(accountId),
    };
    const store = new UserDataStore({ storageBackend: backend });
    const pending = store.init('acc1');
    await opened.promise;
    store.close();
    gate.resolve();
    await pending;
    await expect(base.deleteDatabase('acc1')).resolves.toBeUndefined();
  });

  it('closes a pending open superseded by an account switch', async () => {
    const base = new SqliteStorageBackend({ driver: new FakeSqliteDriver() });
    const gates = new Map<string, ReturnType<typeof deferred>>();
    const opened = new Map<string, ReturnType<typeof deferred>>();
    for (const accountId of ['acc1', 'acc2']) {
      gates.set(accountId, deferred());
      opened.set(accountId, deferred());
    }
    const backend: StorageBackend = {
      async open(accountId, options) {
        const storage = await base.open(accountId, options);
        opened.get(accountId)!.resolve();
        await gates.get(accountId)!.promise;
        return storage;
      },
      deleteDatabase: (accountId) => base.deleteDatabase(accountId),
    };
    const store = new UserDataStore({ storageBackend: backend });
    const first = store.init('acc1');
    await opened.get('acc1')!.promise;
    const second = store.init('acc2');
    await opened.get('acc2')!.promise;
    gates.get('acc2')!.resolve();
    await second;
    gates.get('acc1')!.resolve();
    await first;
    await expect(base.deleteDatabase('acc1')).resolves.toBeUndefined();
    store.close();
    await expect(base.deleteDatabase('acc2')).resolves.toBeUndefined();
  });
});
