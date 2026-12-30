import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { openUserDataDatabase } from './database.js';
import { UserDataError } from './errors.js';
import { DB_SCHEMA_VERSION, USER_DATA_STORES } from './schema.js';

// The v3 store contract (spec «User Data and Sync», local store): synced
// entities + profiles/meta/outbox + device-local stores that are never
// synchronized (torrserverSources, torrentSources, mediaMeta).
const V3_STORE_NAMES = [
  'progress',
  'history',
  'watchlist',
  'favorites',
  'ratings',
  'lists',
  'listItems',
  'prefs',
  'torrents',
  'torrentMediaLinks',
  'profiles',
  'meta',
  'outbox',
  'torrserverSources',
  'torrentSources',
  'mediaMeta',
];

const EXPECTED_INDEXES: Record<string, string[]> = {
  progress: ['updatedAt', 'byProfile'],
  history: ['startedAt', 'byProfile'],
  watchlist: ['addedAt', 'byProfile'],
  favorites: ['addedAt', 'byProfile'],
  ratings: ['byProfile'],
  lists: ['byProfile', 'createdAt'],
  listItems: ['listId'],
  prefs: ['byProfile'],
  torrents: ['lastUsedAt', 'addedAt'],
  torrentMediaLinks: ['byMedia', 'addedAt'],
  profiles: ['kind'],
  meta: [],
  outbox: ['createdAt', 'entity'],
  torrserverSources: [],
  torrentSources: ['sourceId'],
  mediaMeta: [],
};

function dbDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('transaction error'));
  });
}

const PROGRESS_RECORD = {
  profileId: 'p1',
  mediaType: 'movie' as const,
  tmdbId: 550,
  season: 0,
  episode: 0,
  positionMs: 60000,
  durationMs: 5400000,
  completed: false,
  updatedAt: 1733900000000,
  dataEpoch: 'epoch-1',
};

describe('userdata schema and migrations', () => {
  it('opens a fresh database with every v3 store and index', async () => {
    const factory = new IDBFactory();
    const { db } = await openUserDataDatabase({ factory, accountId: 'acc1' });
    try {
      expect(db.version).toBe(DB_SCHEMA_VERSION);
      expect([...db.objectStoreNames].sort()).toEqual([...V3_STORE_NAMES].sort());
      for (const [store, indexes] of Object.entries(EXPECTED_INDEXES)) {
        const tx = db.transaction(store, 'readonly');
        const os = tx.objectStore(store);
        expect([...os.indexNames].sort(), `indexes of ${store}`).toEqual(
          [...indexes].sort(),
        );
        await dbDone(tx);
      }
      // Schema spec and the database agree.
      expect(USER_DATA_STORES.map((s) => s.name).sort()).toEqual(
        [...V3_STORE_NAMES].sort(),
      );
    } finally {
      db.close();
    }
  });

  it('reopening does not lose data', async () => {
    const factory = new IDBFactory();
    const first = await openUserDataDatabase({ factory, accountId: 'acc1' });
    const putTx = first.db.transaction('progress', 'readwrite');
    putTx.objectStore('progress').put(PROGRESS_RECORD);
    await dbDone(putTx);
    first.close();

    const second = await openUserDataDatabase({ factory, accountId: 'acc1' });
    try {
      expect(second.db.version).toBe(DB_SCHEMA_VERSION);
      const tx = second.db.transaction('progress', 'readonly');
      const value = await new Promise((resolve, reject) => {
        const req = tx.objectStore('progress').get([
          'p1',
          'movie',
          550,
          0,
          0,
        ]);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      expect(value).toEqual(PROGRESS_RECORD);
    } finally {
      second.close();
    }
  });

  it('upgrades v1 -> current without losing data and adds the new stores', async () => {
    const factory = new IDBFactory();
    const v1 = await openUserDataDatabase({
      factory,
      accountId: 'acc1',
      version: 1,
    });
    expect(v1.db.version).toBe(1);
    // v1 contains the initial stores only.
    expect([...v1.db.objectStoreNames].sort()).toEqual(
      ['meta', 'outbox', 'progress'].sort(),
    );
    const putTx = v1.db.transaction('progress', 'readwrite');
    putTx.objectStore('progress').put(PROGRESS_RECORD);
    await dbDone(putTx);
    v1.close();

    const v2 = await openUserDataDatabase({ factory, accountId: 'acc1' });
    try {
      expect(v2.db.version).toBe(DB_SCHEMA_VERSION);
      // Old data survived the upgrade...
      const tx = v2.db.transaction('progress', 'readonly');
      const value = await new Promise((resolve, reject) => {
        const req = tx.objectStore('progress').get([
          'p1',
          'movie',
          550,
          0,
          0,
        ]);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      expect(value).toEqual(PROGRESS_RECORD);
      // ...and every current store now exists.
      expect([...v2.db.objectStoreNames].sort()).toEqual(
        [...V3_STORE_NAMES].sort(),
      );
    } finally {
      v2.close();
    }
  });

  it('upgrades v2 -> v3 without losing data and adds mediaMeta', async () => {
    const factory = new IDBFactory();
    const v2 = await openUserDataDatabase({
      factory,
      accountId: 'acc1',
      version: 2,
    });
    expect(v2.db.version).toBe(2);
    expect([...v2.db.objectStoreNames]).not.toContain('mediaMeta');
    const putTx = v2.db.transaction('progress', 'readwrite');
    putTx.objectStore('progress').put(PROGRESS_RECORD);
    await dbDone(putTx);
    v2.close();

    const v3 = await openUserDataDatabase({ factory, accountId: 'acc1' });
    try {
      expect(v3.db.version).toBe(3);
      const tx = v3.db.transaction('progress', 'readonly');
      const value = await new Promise((resolve, reject) => {
        const req = tx.objectStore('progress').get([
          'p1',
          'movie',
          550,
          0,
          0,
        ]);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      expect(value).toEqual(PROGRESS_RECORD);
      expect([...v3.db.objectStoreNames].sort()).toEqual(
        [...V3_STORE_NAMES].sort(),
      );
      const metaTx = v3.db.transaction('mediaMeta', 'readwrite');
      metaTx.objectStore('mediaMeta').put({
        mediaType: 'movie',
        tmdbId: 550,
        title: 'Film',
        poster: '/poster.jpg',
        year: 1999,
        rating: 8.7,
      });
      await dbDone(metaTx);
      const readTx = v3.db.transaction('mediaMeta', 'readonly');
      const meta = await new Promise((resolve, reject) => {
        const req = readTx.objectStore('mediaMeta').get(['movie', 550]);
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      expect(meta).toEqual({
        mediaType: 'movie',
        tmdbId: 550,
        title: 'Film',
        poster: '/poster.jpg',
        year: 1999,
        rating: 8.7,
      });
    } finally {
      v3.close();
    }
  });

  it('rejects an unknown schema version with a clear code', async () => {
    const factory = new IDBFactory();
    const err = await openUserDataDatabase({
      factory,
      accountId: 'acc1',
      version: 99,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UserDataError);
    expect((err as UserDataError).code).toBe('SCHEMA_VERSION_UNKNOWN');
    expect((err as Error).message).toMatch(/99/);
    // The database was never created.
    expect(await factory.databases()).toHaveLength(0);
  });

  it('refuses to open a newer database with an older version (downgrade)', async () => {
    const factory = new IDBFactory();
    const v2 = await openUserDataDatabase({ factory, accountId: 'acc1' });
    v2.close();
    const err = await openUserDataDatabase({
      factory,
      accountId: 'acc1',
      version: 1,
    }).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UserDataError);
    expect((err as UserDataError).code).toBe('SCHEMA_DOWNGRADE');
  });

  it('keeps accounts in separate databases', async () => {
    const factory = new IDBFactory();
    const a = await openUserDataDatabase({ factory, accountId: 'accA' });
    const b = await openUserDataDatabase({ factory, accountId: 'accB' });
    try {
      const txA = a.db.transaction('progress', 'readwrite');
      txA.objectStore('progress').put(PROGRESS_RECORD);
      await dbDone(txA);
      const txB = b.db.transaction('progress', 'readonly');
      const value = await new Promise((resolve, reject) => {
        const req = txB.objectStore('progress').count();
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
      });
      expect(value).toBe(0);
    } finally {
      a.close();
      b.close();
    }
  });
});
