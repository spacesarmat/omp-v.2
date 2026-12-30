import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { UserDataStore } from './store.js';
import { UserDataError } from './errors.js';
import { EXPORT_FORMAT, EXPORT_STORES, type ExportBundle, type Progress } from './types.js';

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
};

const HASH_A = 'a'.repeat(40);

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('error'));
  });
}

async function readAll<T>(store: UserDataStore, name: string): Promise<T[]> {
  const tx = store.database.db.transaction(name, 'readonly');
  const rows = await new Promise<T[]>((resolve, reject) => {
    const req = tx.objectStore(name).getAll();
    req.onsuccess = () => resolve(req.result as T[]);
    req.onerror = () => reject(req.error);
  });
  await txDone(tx);
  return rows;
}

async function putRaw(store: UserDataStore, name: string, record: unknown): Promise<void> {
  const tx = store.database.db.transaction(name, 'readwrite');
  tx.objectStore(name).put(record);
  await txDone(tx);
}

function sorted<T>(rows: T[]): T[] {
  return [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));
}

function bundleWith(stores: ExportBundle['stores']): ExportBundle {
  return {
    format: EXPORT_FORMAT,
    schemaVersion: 2,
    exportedAt: 1733900000000,
    stores,
  };
}

describe('UserDataStore (task 2.4: export/import and quotas)', () => {
  it('exportAll -> importAll into a clean database reproduces every syncable store', async () => {
    const factory = new IDBFactory();
    const source = new UserDataStore({ factory });
    await source.init('accSrc');
    await source.putProgress(PROGRESS);
    await source.addHistory({
      eventId: 'ev-1',
      profileId: 'p1',
      mediaType: 'movie',
      tmdbId: 550,
      season: 0,
      episode: 0,
      positionMs: 1000,
      durationMs: 100000,
      completed: false,
      startedAt: 1733800000000,
      deviceId: 'dev-1',
    });
    await putRaw(source, 'watchlist', {
      profileId: 'p1',
      mediaType: 'movie',
      tmdbId: 550,
      addedAt: 1,
      status: 'added',
      updatedAt: 1,
      deleted: false,
    });
    await putRaw(source, 'profiles', {
      profileId: 'pr-1', kind: 'adult', name: 'My profile', familyVisible: true, createdAt: 1,
    });
    await putRaw(source, 'torrents', {
      infohash: HASH_A, title: 'Film', sizeBytes: 42, category: 'movie',
      addedAt: 1, lastUsedAt: 2, metadataConflict: false, deleted: false, seq: 1,
    });
    await putRaw(source, 'torrentMediaLinks', {
      infohash: HASH_A, mediaType: 'movie', tmdbId: 550, season: 0, episode: 0,
      fileIndex: 0, preferred: true, addedAt: 1, deleted: false, seq: 1,
    });

    const bundle = await source.exportAll();
    expect(bundle.format).toBe(EXPORT_FORMAT);
    expect(bundle.schemaVersion).toBe(2);
    expect(bundle.exportedAt).toBeGreaterThan(0);

    const target = new UserDataStore({ factory: new IDBFactory() });
    await target.init('accDst');
    await target.importAll(bundle);

    for (const name of EXPORT_STORES) {
      const from = sorted(await readAll(source, name));
      const toRows = sorted(await readAll(target, name));
      expect(toRows, `store ${name}`).toEqual(from);
    }
  });

  it('import does not touch device-local stores (sources, activeProfileId, outbox, cursor)', async () => {
    const factory = new IDBFactory();
    const source = new UserDataStore({ factory });
    await source.init('accSrc');
    await putRaw(source, 'torrserverSources', { sourceId: 'src-1', host: '192.168.1.5', port: 8090 });
    await putRaw(source, 'torrentSources', { sourceId: 'src-1', infohash: HASH_A, fileIndex: 0 });
    await putRaw(source, 'mediaMeta', { mediaType: 'movie', tmdbId: 550, title: 'Film' });
    await putRaw(source, 'progress', PROGRESS);
    const bundle = await source.exportAll();
    // Device-local stores must not even appear in the bundle.
    expect(Object.keys(bundle.stores)).not.toContain('torrserverSources');
    expect(Object.keys(bundle.stores)).not.toContain('torrentSources');
    expect(Object.keys(bundle.stores)).not.toContain('meta');
    expect(Object.keys(bundle.stores)).not.toContain('outbox');
    expect(Object.keys(bundle.stores)).not.toContain('mediaMeta');

    const target = new UserDataStore({ factory: new IDBFactory() });
    await target.init('accDst');
    await putRaw(target, 'torrserverSources', { sourceId: 'dst-1', host: '127.0.0.1', port: 8090 });
    await putRaw(target, 'torrentSources', { sourceId: 'dst-1', infohash: 'b'.repeat(40), fileIndex: 1 });
    await putRaw(target, 'meta', { key: 'syncCursor', value: 99 });
    await putRaw(target, 'meta', { key: 'activeProfileId', value: 'pr-dst' });
    await putRaw(target, 'mediaMeta', { mediaType: 'movie', tmdbId: 550, title: 'Local' });

    await target.importAll(bundle);

    expect(await readAll(target, 'torrserverSources')).toEqual([
      { sourceId: 'dst-1', host: '127.0.0.1', port: 8090 },
    ]);
    expect(await readAll(target, 'torrentSources')).toEqual([
      { sourceId: 'dst-1', infohash: 'b'.repeat(40), fileIndex: 1 },
    ]);
    expect(sorted(await readAll(target, 'meta'))).toEqual(
      sorted([
        { key: 'syncCursor', value: 99 },
        { key: 'activeProfileId', value: 'pr-dst' },
      ]),
    );
    expect(await readAll(target, 'mediaMeta')).toEqual([
      { mediaType: 'movie', tmdbId: 550, title: 'Local' },
    ]);
    // Imported data arrived.
    expect(await readAll(target, 'progress')).toEqual([PROGRESS]);
  });

  it('duplicate infohash on re-import merges into one record', async () => {
    const store = new UserDataStore({ factory: new IDBFactory() });
    await store.init('acc1');
    await store.importAll(
      bundleWith({
        torrents: [
          { infohash: HASH_A, title: 'First', sizeBytes: 1, addedAt: 1, lastUsedAt: 1, seq: 1 },
        ],
      }),
    );
    await store.importAll(
      bundleWith({
        torrents: [
          { infohash: HASH_A, title: 'Second', sizeBytes: 2, addedAt: 1, lastUsedAt: 2, seq: 2 },
        ],
      }),
    );
    const rows = await readAll(store, 'torrents');
    expect(rows).toHaveLength(1);
    expect(rows[0]?.title).toBe('Second');
  });

  it('importAll rejects malformed bundles before writing anything', async () => {
    const store = new UserDataStore({ factory: new IDBFactory() });
    await store.init('acc1');

    const wrongFormat = await store
      .importAll({ ...bundleWith({}), format: 'other' as unknown as 'omp-userdata-export' })
      .catch((e: unknown) => e);
    expect(wrongFormat).toBeInstanceOf(UserDataError);
    expect((wrongFormat as UserDataError).code).toBe('INVALID_INPUT');

    const futureVersion = await store
      .importAll(bundleWith({}))
      .catch((e: unknown) => e); // version 2 is fine
    expect(futureVersion).toBeUndefined();

    const newer = await store
      .importAll({ ...bundleWith({}), schemaVersion: 99 })
      .catch((e: unknown) => e);
    expect(newer).toBeInstanceOf(UserDataError);
    expect((newer as UserDataError).code).toBe('SCHEMA_VERSION_UNKNOWN');

    const unknownStore = await store
      .importAll(bundleWith({ meta: [{ key: 'x' }] as unknown as [] }))
      .catch((e: unknown) => e);
    expect(unknownStore).toBeInstanceOf(UserDataError);
    expect((unknownStore as UserDataError).code).toBe('INVALID_INPUT');
  });

  it('QuotaExceededError surfaces as QUOTA_EXCEEDED and writes nothing', async () => {
    const factory = new IDBFactory();
    const source = new UserDataStore({ factory });
    await source.init('accSrc');
    await source.putProgress(PROGRESS);
    const bundle = await source.exportAll();

    // Target store whose underlying database refuses every transaction with
    // a QuotaExceededError (fake-indexeddb cannot simulate real quota).
    const real = new UserDataStore({ factory });
    await real.init('accDst');
    const realDb = real.database.db;
    const proxyDb = new Proxy(realDb, {
      get(target, prop) {
        if (prop === 'transaction') {
          return () => {
            throw new DOMException('quota exceeded', 'QuotaExceededError');
          };
        }
        const value = Reflect.get(target, prop);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    }) as unknown as IDBDatabase;
    const blocked = new UserDataStore({
      factory,
      database: { db: proxyDb, accountId: 'accDst', version: 2, close: () => real.close() },
    });
    await blocked.init('accDst');

    const err = await blocked.importAll(bundle).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(UserDataError);
    expect((err as UserDataError).code).toBe('QUOTA_EXCEEDED');
    expect((err as Error).message).toMatch(/cache/i);
    // Nothing was written to the real database.
    expect(await readAll(real, 'progress')).toEqual([]);
  });
});
