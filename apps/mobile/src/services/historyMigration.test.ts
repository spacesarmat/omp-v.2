/// <reference types="node" />
// WP5 migration tests: legacy omp.history.v1 -> local SQLite container in one
// transaction, mapping fields, watchlist/mediaMeta rules, idempotency and
// rollback, using a real node:sqlite driver.

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  listLocalHistory,
  listProfiles,
  ensureFirstProfile,
  importLocalHistory,
  type HistoryEvent,
  type Progress,
  type WatchlistItem,
} from '@omp/userdata';
import {
  LEGACY_HISTORY_KEY,
  migrateLegacyHistory,
  parseLegacyHistory,
} from './historyMigration';
import {
  createMemoryStorage,
  createNodeSqliteDriver,
  openLocalStore,
} from './history.testutil';

function legacyRecord(overrides: Record<string, unknown> = {}) {
  return {
    key: 'movie:550',
    kind: 'movie',
    id: 550,
    title: 'Fight Club',
    poster: '/poster.jpg',
    year: '1999',
    rating: '8.4',
    watchedAt: 1000,
    ...overrides,
  };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('parseLegacyHistory', () => {
  it('skips corrupt entries, collapses duplicate keys to the first and caps at 30', () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const entries = [
      legacyRecord({ key: 'movie:2', id: 2, watchedAt: 20, title: 'New' }),
      legacyRecord({ key: 'movie:2', id: 2, watchedAt: 10, title: 'Old' }),
      { key: 'bad' },
      legacyRecord({ key: 'movie:3', id: 1.5 }),
      legacyRecord({ key: 'movie:4', id: 1e20 }),
      null,
    ];
    expect(parseLegacyHistory(JSON.stringify(entries))).toEqual([
      legacyRecord({ key: 'movie:2', id: 2, watchedAt: 20, title: 'New' }),
    ]);

    const many = Array.from({ length: 35 }, (_, index) =>
      legacyRecord({ key: `movie:${String(index)}`, id: index, watchedAt: index }),
    );
    expect(parseLegacyHistory(JSON.stringify(many))).toHaveLength(30);
    expect(parseLegacyHistory('not json')).toEqual([]);
    expect(parseLegacyHistory(null)).toEqual([]);
  });
});

describe('migrateLegacyHistory', () => {
  it('imports an empty legacy list: profile, marker, no outbox and deletes the old key', async () => {
    const driver = createNodeSqliteDriver();
    const store = await openLocalStore(driver);
    const storage = createMemoryStorage({ [LEGACY_HISTORY_KEY]: '[]' });

    const result = await migrateLegacyHistory({
      store,
      storage,
      now: () => 5000,
    });

    expect(result).toEqual({ status: 'migrated', count: 0 });
    expect(storage.dump().has(LEGACY_HISTORY_KEY)).toBe(false);
    expect(storage.removed).toEqual([LEGACY_HISTORY_KEY]);
    expect(await store.countOutbox()).toBe(0);
    const profiles = await listProfiles(store);
    expect(profiles).toHaveLength(1);
    expect(profiles[0]?.name).toBe('Мой профиль');
    const marker = driver
      .db('omp-userdata-local')
      ?.prepare('SELECT data FROM meta WHERE key = ?')
      .get('localHistoryMigrationV1') as { data?: string } | undefined;
    expect(JSON.parse(marker?.data ?? '{}').value).toEqual({
      version: 1,
      migratedAt: 5000,
      count: 0,
    });
    expect(await listLocalHistory(store)).toEqual([]);
  });

  it('maps records into history, zero progress markers, watchlist watching and mediaMeta', async () => {
    const driver = createNodeSqliteDriver();
    const store = await openLocalStore(driver);
    const raw = JSON.stringify([
      legacyRecord({ key: 'movie:550', id: 550, watchedAt: 2000, title: 'Film' }),
      legacyRecord({
        key: 'tv:1399',
        kind: 'tv',
        id: 1399,
        title: 'Show',
        poster: '/show.jpg',
        year: '2011',
        rating: '9.2',
        watchedAt: 1000,
      }),
    ]);
    const storage = createMemoryStorage({ [LEGACY_HISTORY_KEY]: raw });

    const result = await migrateLegacyHistory({
      store,
      storage,
      deviceName: '  Pixel 9  ',
      now: () => 9000,
    });

    expect(result).toEqual({ status: 'migrated', count: 2 });
    expect(storage.dump().has(LEGACY_HISTORY_KEY)).toBe(false);
    expect(await store.countOutbox()).toBe(0);

    const profile = (await listProfiles(store))[0]!;
    const bundle = await store.exportAll();
    const history = bundle.stores['history'] as HistoryEvent[];
    const progress = bundle.stores['progress'] as Progress[];
    const watchlist = bundle.stores['watchlist'] as WatchlistItem[];
    expect(history).toHaveLength(2);
    expect(progress).toHaveLength(2);
    expect(watchlist).toHaveLength(2);

    const film = history.find((row) => row.tmdbId === 550)!;
    expect(film).toMatchObject({
      profileId: profile.profileId,
      mediaType: 'movie',
      tmdbId: 550,
      season: 0,
      episode: 0,
      positionMs: 0,
      durationMs: 0,
      completed: false,
      startedAt: 2000,
      endedAt: 2000,
      deviceName: 'Pixel 9',
      deleted: false,
    });
    expect(typeof film.eventId).toBe('string');
    expect(film.eventId).not.toBe('');
    expect(typeof film.deviceId).toBe('string');
    expect(film.deviceId).not.toBe('');

    const showEvent = history.find((row) => row.tmdbId === 1399)!;
    expect(showEvent.mediaType).toBe('tv');
    expect(showEvent.season).toBe(0);
    expect(showEvent.episode).toBe(0);

    for (const marker of progress) {
      expect(marker).toMatchObject({
        profileId: profile.profileId,
        season: 0,
        episode: 0,
        positionMs: 0,
        durationMs: 0,
        completed: false,
        deleted: false,
      });
    }
    // Zero markers are hidden from «Продолжить»; history still shows them.
    expect(
      await store.listContinueWatching(10, { profileId: profile.profileId }),
    ).toEqual([]);
    expect(
      (await store.listHistory(0, 10, { profileId: profile.profileId })).events,
    ).toHaveLength(2);

    for (const row of watchlist) {
      expect(row).toMatchObject({
        profileId: profile.profileId,
        status: 'watching',
        deleted: false,
      });
    }
    const filmWatch = watchlist.find((row) => row.tmdbId === 550)!;
    expect(filmWatch.addedAt).toBe(2000);
    expect(filmWatch.updatedAt).toBe(2000);

    const view = await listLocalHistory(store);
    expect(view.map((row) => row.key)).toEqual(['movie:550', 'tv:1399']);
    expect(view[0]).toMatchObject({
      kind: 'movie',
      id: 550,
      title: 'Film',
      poster: '/poster.jpg',
      year: '1999',
      rating: '8.4',
      watchedAt: 2000,
    });
    expect(view[1]).toMatchObject({
      kind: 'tv',
      id: 1399,
      title: 'Show',
      poster: '/show.jpg',
      year: '2011',
      rating: '9.2',
    });
    // No network/outbox was created by the import.
    expect(await store.countOutbox()).toBe(0);
    const storageWrites = storage.dump().size;
    expect(storageWrites).toBe(0);
  });

  it('lists an empty view for a non-positive limit and floors fractional limits', async () => {
    const driver = createNodeSqliteDriver();
    const store = await openLocalStore(driver);
    const storage = createMemoryStorage({
      [LEGACY_HISTORY_KEY]: JSON.stringify([
        legacyRecord({ key: 'movie:1', id: 1, watchedAt: 2000 }),
        legacyRecord({ key: 'movie:2', id: 2, watchedAt: 1000 }),
      ]),
    });
    await migrateLegacyHistory({ store, storage });

    expect(await listLocalHistory(store, 0)).toEqual([]);
    expect(await listLocalHistory(store, -1)).toEqual([]);
    expect(await listLocalHistory(store, Number.NaN)).toEqual([]);
    expect((await listLocalHistory(store, 1.9)).map((row) => row.key)).toEqual([
      'movie:1',
    ]);
  });

  it('is idempotent: a second import is a no-op and keeps one set of rows', async () => {
    const driver = createNodeSqliteDriver();
    const store = await openLocalStore(driver);
    const raw = JSON.stringify([legacyRecord()]);
    const storage = createMemoryStorage({ [LEGACY_HISTORY_KEY]: raw });

    expect(await migrateLegacyHistory({ store, storage })).toEqual({
      status: 'migrated',
      count: 1,
    });
    // Simulate a previous delete failure: the old key is still present when
    // the next start runs. The marker makes the import a no-op, and the old
    // key is deleted after the already-committed import is recognized.
    storage.setItem(LEGACY_HISTORY_KEY, raw);
    const removedBefore = storage.removed.length;
    expect(await migrateLegacyHistory({ store, storage })).toEqual({
      status: 'already',
      count: 1,
    });
    expect(storage.removed.length).toBe(removedBefore + 1);
    expect(storage.dump().has(LEGACY_HISTORY_KEY)).toBe(false);

    const again = await importLocalHistory(store, {
      records: [
        {
          mediaType: 'movie',
          tmdbId: 999,
          title: 'Other',
          poster: null,
          year: '2020',
          rating: '7.0',
          watchedAt: 1,
        },
      ],
    });
    expect(again).toEqual({ migrated: false, count: 1 });
    const history = (await store.exportAll()).stores['history'] as HistoryEvent[];
    expect(history).toHaveLength(1);
    expect(await store.countOutbox()).toBe(0);
  });

  it('preserves an existing live watchlist row and does not revive a tombstone', async () => {
    const driver = createNodeSqliteDriver();
    const store = await openLocalStore(driver);
    const profile = await ensureFirstProfile(store);
    await store.ackOps([...await store.listOpIds()]);
    await store.putWatchlist({
      profileId: profile.profileId,
      mediaType: 'movie',
      tmdbId: 550,
      status: 'watched',
      addedAt: 10,
      updatedAt: 20,
    });
    await store.putWatchlist({
      profileId: profile.profileId,
      mediaType: 'movie',
      tmdbId: 551,
      status: 'added',
      addedAt: 10,
      updatedAt: 20,
    });
    const rawDb = driver.db('omp-userdata-local')!;
    const row = rawDb
      .prepare(
        'SELECT data FROM watchlist WHERE profile_id = ? AND media_type = ? AND tmdb_id = ?',
      )
      .get(profile.profileId, 'movie', 551) as { data: string };
    const tombstone = { ...(JSON.parse(row.data) as object), deleted: true };
    rawDb
      .prepare(
        'UPDATE watchlist SET data = ? WHERE profile_id = ? AND media_type = ? AND tmdb_id = ?',
      )
      .run(JSON.stringify(tombstone), profile.profileId, 'movie', 551);
    await store.ackOps([...await store.listOpIds()]);

    const storage = createMemoryStorage({
      [LEGACY_HISTORY_KEY]: JSON.stringify([
        legacyRecord({ key: 'movie:550', id: 550, watchedAt: 3000 }),
        legacyRecord({ key: 'movie:551', id: 551, watchedAt: 3000 }),
        legacyRecord({ key: 'movie:552', id: 552, watchedAt: 3000 }),
      ]),
    });
    const result = await migrateLegacyHistory({ store, storage });
    expect(result).toEqual({ status: 'migrated', count: 3 });
    expect(await store.countOutbox()).toBe(0);

    const live = await store.listWatchlist(profile.profileId);
    const existing = live.find((item) => item.tmdbId === 550)!;
    expect(existing.status).toBe('watched');
    expect(existing.addedAt).toBe(10);
    expect(existing.updatedAt).toBe(20);
    expect(live.find((item) => item.tmdbId === 551)).toBeUndefined();
    const created = live.find((item) => item.tmdbId === 552)!;
    expect(created.status).toBe('watching');
    expect(created.addedAt).toBe(3000);

    const tombstoneRow = rawDb
      .prepare(
        'SELECT data FROM watchlist WHERE profile_id = ? AND media_type = ? AND tmdb_id = ?',
      )
      .get(profile.profileId, 'movie', 551) as { data: string };
    expect(JSON.parse(tombstoneRow.data)).toMatchObject({
      tmdbId: 551,
      status: 'added',
      deleted: true,
      addedAt: 10,
    });
  });

  it('rolls back the whole import on failure and a retry succeeds', async () => {
    let failMarker = true;
    const driver = createNodeSqliteDriver({
      shouldFail: (sql, params) =>
        failMarker &&
        sql.includes('INTO "meta"') &&
        params.includes('localHistoryMigrationV1'),
    });
    const store = await openLocalStore(driver);
    const raw = JSON.stringify([
      legacyRecord({ key: 'movie:1', id: 1 }),
      legacyRecord({ key: 'movie:2', id: 2 }),
    ]);
    const storage = createMemoryStorage({ [LEGACY_HISTORY_KEY]: raw });
    const removeLegacyKey = async (): Promise<void> => {
      await storage.removeItemAsync?.(LEGACY_HISTORY_KEY);
    };

    await expect(
      migrateLegacyHistory({ store, storage, deleteLegacyKey: removeLegacyKey }),
    ).rejects.toThrow();
    // Nothing committed: rows and marker rolled back, old key untouched.
    expect(storage.dump().has(LEGACY_HISTORY_KEY)).toBe(true);
    const rawDb = driver.db('omp-userdata-local')!;
    for (const table of ['profiles', 'history', 'progress', 'watchlist', 'mediaMeta']) {
      const count = rawDb.prepare(`SELECT COUNT(*) AS count FROM "${table}"`).get() as {
        count: number;
      };
      expect(count.count).toBe(0);
    }
    const marker = rawDb
      .prepare('SELECT COUNT(*) AS count FROM meta WHERE key = ?')
      .get('localHistoryMigrationV1') as { count: number };
    expect(marker.count).toBe(0);

    failMarker = false;
    const retry = await migrateLegacyHistory({
      store,
      storage,
      deleteLegacyKey: removeLegacyKey,
    });
    expect(retry).toEqual({ status: 'migrated', count: 2 });
    expect(storage.dump().has(LEGACY_HISTORY_KEY)).toBe(false);
    expect(
      ((await store.exportAll()).stores['history'] as HistoryEvent[]).length,
    ).toBe(2);
  });

  it('keeps the old key when delete fails after a committed import', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const driver = createNodeSqliteDriver();
    const store = await openLocalStore(driver);
    const storage = createMemoryStorage({
      [LEGACY_HISTORY_KEY]: JSON.stringify([legacyRecord()]),
    });
    const result = await migrateLegacyHistory({
      store,
      storage,
      deleteLegacyKey: async () => {
        throw new Error('delete failed');
      },
    });
    expect(result).toEqual({ status: 'migrated', count: 1 });
    expect(storage.dump().has(LEGACY_HISTORY_KEY)).toBe(true);
    expect(
      ((await store.exportAll()).stores['history'] as HistoryEvent[]),
    ).toHaveLength(1);

    // Next start recognizes the marker, deletes the old key, no duplicate.
    const retry = await migrateLegacyHistory({
      store,
      storage,
      deleteLegacyKey: async () => {
        await storage.removeItemAsync?.(LEGACY_HISTORY_KEY);
      },
    });
    expect(retry).toEqual({ status: 'already', count: 1 });
    expect(storage.dump().has(LEGACY_HISTORY_KEY)).toBe(false);
    expect(
      ((await store.exportAll()).stores['history'] as HistoryEvent[]),
    ).toHaveLength(1);
  });
});
