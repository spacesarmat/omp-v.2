import { IDBFactory } from 'fake-indexeddb';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { deleteUserDataDatabase, openUserDataDatabase } from './database.js';
import type { UserDataDatabase } from './database.js';
import { UserDataError } from './errors.js';
import { UserDataStore } from './store.js';
import type { Progress } from './types.js';

// Fixed test database name; account "t8" maps to `omp-userdata-t8` via
// userDataDatabaseName, and the tests pass this explicit name to
// deleteUserDataDatabase (the service layer computes it per account).
const DB_NAME = 'omp-userdata-t8';

const PROGRESS: Progress = {
  profileId: 'p1',
  mediaType: 'movie',
  tmdbId: 550,
  season: 0,
  episode: 0,
  positionMs: 60000,
  durationMs: 5400000,
  completed: false,
  updatedAt: 1733900000000,
  dataEpoch: 'epoch-1',
};

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('error'));
  });
}

async function readAll<T>(db: UserDataDatabase, store: string): Promise<T[]> {
  const tx = db.db.transaction(store, 'readonly');
  const result = await new Promise<T[]>((resolve, reject) => {
    const req = tx.objectStore(store).getAll();
    req.onsuccess = () => resolve(req.result as T[]);
    req.onerror = () => reject(req.error);
  });
  await txDone(tx);
  return result;
}

describe('deleteUserDataDatabase (task 8: ADR-016 logout clearing)', () => {
  let factory: IDBFactory;

  beforeEach(() => {
    factory = new IDBFactory();
    // deleteUserDataDatabase deletes through the global IDBFactory
    // (globalThis.indexedDB), so tests route the global to the fresh fake
    // factory — the same instance the store/open calls use.
    globalThis.indexedDB = factory;
  });

  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'indexedDB');
  });

  it('deletes an existing database', async () => {
    const store = new UserDataStore({ factory });
    await store.init('t8');
    await store.putProgress(PROGRESS);
    expect(await store.countOutbox()).toBe(1);
    store.close();

    await deleteUserDataDatabase(DB_NAME);

    const fresh = new UserDataStore({ factory });
    await fresh.init('t8');
    expect(await fresh.countOutbox()).toBe(0);
    expect(await readAll(fresh.database, 'progress')).toEqual([]);
    fresh.close();
  });

  it('is idempotent: deleting a database that does not exist resolves', async () => {
    await expect(
      deleteUserDataDatabase('omp-userdata-never-existed'),
    ).resolves.toBeUndefined();
  });

  it('rejects with OPEN_FAILED when blocked by an open connection', async () => {
    const opened = await openUserDataDatabase({ factory, accountId: 't8' });
    try {
      const error: unknown = await deleteUserDataDatabase(DB_NAME).catch(
        (err: unknown) => err,
      );
      expect(error).toBeInstanceOf(UserDataError);
      expect((error as UserDataError).code).toBe('OPEN_FAILED');
      expect((error as UserDataError).message).toContain('blocked');
    } finally {
      opened.close();
    }
  });

  it('a fresh init after delete works (logout-clear scenario)', async () => {
    const store = new UserDataStore({ factory });
    await store.init('t8');
    await store.enqueue({
      entity: 'watchlist',
      entityKey: 'k1',
      fields: { a: 1 },
    });
    expect(await store.countOutbox()).toBe(1);
    store.close();

    await deleteUserDataDatabase(DB_NAME);

    const fresh = new UserDataStore({ factory });
    await fresh.init('t8');
    expect(await fresh.countOutbox()).toBe(0);
    await fresh.enqueue({
      entity: 'watchlist',
      entityKey: 'k2',
      fields: { a: 2 },
    });
    expect(await fresh.countOutbox()).toBe(1);
    fresh.close();
  });

  it('a blocked delete stays queued, wipes data once connections close, and reopen behind it is empty', async () => {
    const seed = new UserDataStore({ factory });
    await seed.init('t8');
    await seed.putProgress(PROGRESS);
    expect(await seed.countOutbox()).toBe(1);
    seed.close();

    const blocker = await openUserDataDatabase({ factory, accountId: 't8' });
    // The blocked delete rejects, but per the IndexedDB spec the request
    // stays QUEUED behind the open connection.
    const blocked: unknown = await deleteUserDataDatabase(DB_NAME).catch(
      (err: unknown) => err,
    );
    expect(blocked).toBeInstanceOf(UserDataError);
    expect((blocked as UserDataError).code).toBe('OPEN_FAILED');

    // The blocking connection stays usable after the blocked event.
    const writeTx = blocker.db.transaction('meta', 'readwrite');
    writeTx.objectStore('meta').put({ key: 'blocked-delete-probe', value: 1 });
    await txDone(writeTx);

    // Closing the blocker lets the queued delete complete first; an open
    // issued right after close waits behind the delete (spec §2.8.2) and
    // starts from a fresh, EMPTY database (Greptile PR #69, Fix L).
    blocker.close();
    const fresh = await openUserDataDatabase({ factory, accountId: 't8' });
    try {
      expect(await readAll(fresh, 'progress')).toEqual([]);
      expect(await readAll(fresh, 'meta')).toEqual([]);
      expect(await readAll(fresh, 'outbox')).toEqual([]);
    } finally {
      fresh.close();
    }
  });
});
