/// <reference types="node" />
// WP5 history facade tests: screens keep the synchronous API, while the
// source of truth is the local SQLite container (real node:sqlite driver).

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  getActiveProfileId,
  type HistoryEvent,
  type Progress,
} from '@omp/userdata';
import type { StorageLike } from './backendAuth';
import {
  createMemoryStorage,
  createNodeSqliteDriver,
  openLocalStore,
} from './history.testutil';

function record(overrides: Record<string, unknown> = {}) {
  return {
    key: 'movie:550',
    kind: 'movie' as const,
    id: 550,
    title: 'Fight Club',
    poster: '/poster.jpg',
    year: '1999',
    rating: '8.4',
    watchedAt: 1000,
    ...overrides,
  };
}

async function freshHistory(): Promise<typeof import('./history')> {
  return import('./history');
}

interface SetupOptions {
  initial?: Record<string, string>;
  deviceName?: string;
  now?: () => number;
}

async function setup(options: SetupOptions = {}) {
  const driver = createNodeSqliteDriver();
  const store = await openLocalStore(driver);
  const storage = createMemoryStorage(options.initial ?? {});
  const mod = await freshHistory();
  await mod.initHistory({
    storage,
    store,
    ...(options.deviceName !== undefined ? { deviceName: options.deviceName } : {}),
    ...(options.now !== undefined ? { now: options.now } : {}),
    deleteLegacyKey: async () => {
      await storage.removeItemAsync?.(mod.STORAGE_KEY);
    },
  });
  return { mod, store, storage, driver };
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('history facade (SQLite)', () => {
  it('is empty before init and after init with no legacy data', async () => {
    const mod = await freshHistory();
    expect(mod.getHistory()).toEqual([]);
    const { store, storage } = await setup();
    expect(mod.getHistory()).toEqual([]);
    expect(storage.dump().size).toBe(0);
    expect(await store.countOutbox()).toBe(0);
  });

  it('imports omp.history.v1 on init, shows it in «Продолжить» and deletes the old key', async () => {
    const legacy = [
      record({ key: 'movie:2', id: 2, watchedAt: 20, title: 'Second' }),
      record({ key: 'movie:1', id: 1, watchedAt: 10, title: 'First' }),
    ];
    const { mod, storage, store } = await setup({
      initial: { 'omp.history.v1': JSON.stringify(legacy) },
    });
    const list = mod.getHistory();
    expect(list.map((item) => item.key)).toEqual(['movie:2', 'movie:1']);
    expect(list[0]).toMatchObject({
      key: 'movie:2',
      kind: 'movie',
      id: 2,
      title: 'Second',
      watchedAt: 20,
    });
    expect(storage.dump().has('omp.history.v1')).toBe(false);
    expect(await store.countOutbox()).toBe(0);
  });

  it('recordWatched writes SQLite, appends events and keeps one card per key', async () => {
    let clock = 1000;
    const { mod, store } = await setup({ now: () => clock });

    mod.recordWatched(record({ key: 'movie:1', id: 1, title: 'First' }));
    clock = 2000;
    mod.recordWatched(record({ key: 'movie:2', id: 2, title: 'Second' }));
    // Optimistic snapshot is synchronous for the UI.
    expect(mod.getHistory().map((item) => item.key)).toEqual(['movie:2', 'movie:1']);
    await mod.flushHistory();

    let history = (await store.exportAll()).stores['history'] as HistoryEvent[];
    expect(history).toHaveLength(2);
    expect(history.find((row) => row.tmdbId === 1)).toMatchObject({
      season: 0,
      episode: 0,
      positionMs: 0,
      durationMs: 0,
      completed: false,
      startedAt: 1000,
    });

    // A repeated material appends a new event; the facade shows the latest.
    clock = 3000;
    mod.recordWatched(record({ key: 'movie:1', id: 1, title: 'First again' }));
    expect(mod.getHistory().map((item) => item.key)).toEqual(['movie:1', 'movie:2']);
    expect(mod.getHistory()[0]?.title).toBe('First again');
    await mod.flushHistory();

    history = (await store.exportAll()).stores['history'] as HistoryEvent[];
    expect(history.filter((row) => row.tmdbId === 1)).toHaveLength(2);
    expect(await store.countOutbox()).toBe(0);
  });

  it('caps the facade at 30 cards', async () => {
    let clock = 0;
    const { mod, store } = await setup({ now: () => (clock += 1) });
    for (let i = 0; i < 35; i += 1) {
      mod.recordWatched(
        record({ key: `movie:${String(i)}`, id: i, title: `T${String(i)}` }),
      );
    }
    expect(mod.getHistory()).toHaveLength(30);
    expect(mod.getHistory()[0]?.key).toBe('movie:34');
    await mod.flushHistory();
    const history = (await store.exportAll()).stores['history'] as HistoryEvent[];
    expect(history).toHaveLength(35);
  });

  it('restores the list from SQLite on the next init (no legacy key needed)', async () => {
    const { mod, store, storage } = await setup({ now: () => 5000 });
    mod.recordWatched(record());
    await mod.flushHistory();

    const next = await import('./history');
    await next.initHistory({
      storage,
      store,
      now: () => 6000,
      deleteLegacyKey: async () => undefined,
    });
    expect(next.getHistory().map((item) => item.key)).toEqual(['movie:550']);
    expect(next.getHistory()[0]?.watchedAt).toBe(5000);
  });

  it('removeHistory tombstones every live event of the material and no card returns', async () => {
    const { mod, store } = await setup({ initial: { 'omp.history.v1': '[]' } });
    mod.recordWatched(record({ key: 'movie:1', id: 1, watchedAt: 1100 }));
    await mod.flushHistory();
    mod.recordWatched(record({ key: 'movie:1', id: 1, title: 'Again' }));
    await mod.flushHistory();
    mod.recordWatched(record({ key: 'movie:2', id: 2 }));
    await mod.flushHistory();

    let notified = 0;
    mod.subscribeHistory(() => {
      notified += 1;
    });
    mod.removeHistory('movie:1');
    expect(mod.getHistory().map((item) => item.key)).toEqual(['movie:2']);
    expect(notified).toBe(1);
    await mod.flushHistory();

    const history = (await store.exportAll()).stores['history'] as HistoryEvent[];
    expect(
      history.filter((row) => row.tmdbId === 1).every((row) => row.deleted === true),
    ).toBe(true);
    expect(
      (await store.listHistory(0, 10)).events.map((row) => row.tmdbId),
    ).toEqual([2]);
    expect(mod.getHistory().map((item) => item.key)).toEqual(['movie:2']);

    // The removal reload notifies once; an unknown key is a no-op.
    expect(notified).toBe(2);
    mod.removeHistory('movie:999');
    expect(notified).toBe(2);
  });

  it('clearHistory tombstones history and live progress and is idempotent', async () => {
    const { mod, store } = await setup();
    mod.recordWatched(record({ key: 'movie:1', id: 1 }));
    mod.recordWatched(record({ key: 'movie:2', id: 2 }));
    await mod.flushHistory();

    let notified = 0;
    mod.subscribeHistory(() => {
      notified += 1;
    });
    mod.clearHistory();
    expect(mod.getHistory()).toEqual([]);
    expect(notified).toBe(1);
    await mod.flushHistory();

    const bundle = await store.exportAll();
    const history = bundle.stores['history'] as HistoryEvent[];
    const progress = bundle.stores['progress'] as Progress[];
    expect(history.every((row) => row.deleted === true)).toBe(true);
    expect(progress).toHaveLength(2);
    expect(progress.every((row) => row.deleted === true)).toBe(true);
    expect(await store.countOutbox()).toBe(0);
    expect(await store.listHistory(0, 10)).toMatchObject({ events: [] });
    expect(await store.listContinueWatching(10)).toEqual([]);

    mod.clearHistory();
    expect(notified).toBe(1);
  });

  it('recovers a failed legacy preload through retryRead, one retry at a time', async () => {
    const saved = JSON.stringify([record({ key: 'movie:7', id: 7, title: 'Old' })]);
    let failed = true;
    let retries = 0;
    let resolveFirst: ((value: string | null) => void) | null = null;
    let resolveSecond: ((value: string | null) => void) | null = null;
    let savedValue: string | null = saved;
    const storage: StorageLike & {
      removeItemAsync: (key: string) => Promise<void>;
      retryRead: (key: string) => Promise<string | null>;
    } = {
      getItem: () => (failed ? null : savedValue),
      setItem: () => undefined,
      preFailures: (key) => key === 'omp.history.v1' && failed,
      removeItemAsync: async () => {
        savedValue = null;
      },
      retryRead: (key) => {
        if (key !== 'omp.history.v1') return Promise.resolve(null);
        retries += 1;
        return new Promise<string | null>((resolve) => {
          if (retries === 1) resolveFirst = resolve;
          else resolveSecond = resolve;
        });
      },
    };
    const driver = createNodeSqliteDriver();
    const store = await openLocalStore(driver);
    const mod = await freshHistory();
    await mod.initHistory({
      storage,
      store,
      deleteLegacyKey: async () => {
        failed = false;
        // no stored value left once deleted
        savedValue = null;
      },
    });

    // Init stays pending: old key is untouched, SQLite is empty.
    expect(failed).toBe(true);
    expect(mod.getHistory()).toEqual([]);
    expect(retries).toBe(1);
    expect(mod.getHistory()).toEqual([]);
    expect(retries).toBe(1);

    // First retry resolves while the key is still marked failed: nothing hydrates.
    resolveFirst!(null);
    await mod.flushHistory();
    expect(failed).toBe(true);
    expect(mod.getHistory()).toEqual([]);
    expect(retries).toBe(2);

    // Next retry succeeds: import runs, the old key is deleted, list appears.
    failed = false;
    resolveSecond!(saved);
    await mod.flushHistory();
    expect(mod.getHistory().map((item) => item.key)).toEqual(['movie:7']);
    expect(savedValue).toBeNull();
  });

  it('applies a pending removal over the legacy list on recovery', async () => {
    const saved = JSON.stringify([
      record({ key: 'movie:2', id: 2, watchedAt: 2000 }),
      record({ key: 'movie:1', id: 1, watchedAt: 1000 }),
    ]);
    let failed = true;
    let raw: string | null = saved;
    const storage: StorageLike & {
      removeItemAsync: (key: string) => Promise<void>;
      retryRead: (key: string) => Promise<string | null>;
    } = {
      getItem: () => (failed ? null : raw),
      setItem: () => undefined,
      preFailures: (key) => key === 'omp.history.v1' && failed,
      removeItemAsync: async () => {
        raw = null;
      },
      retryRead: async () => {
        failed = false;
        return raw;
      },
    };
    const driver = createNodeSqliteDriver();
    const store = await openLocalStore(driver);
    const mod = await freshHistory();
    await mod.initHistory({
      storage,
      store,
      deleteLegacyKey: async () => {
        await storage.removeItemAsync('omp.history.v1');
      },
    });

    mod.removeHistory('movie:1');
    expect(raw).toBe(saved);
    // The next getHistory triggers the trusted retry; the removal then applies
    // after the imported rows commit.
    expect(mod.getHistory()).toEqual([]);
    await mod.flushHistory();
    expect(mod.getHistory().map((item) => item.key)).toEqual(['movie:2']);
    expect(raw).toBeNull();
    const history = (await store.exportAll()).stores['history'] as HistoryEvent[];
    // The removed material's event was tombstoned by the pending removal.
    expect(history.find((row) => row.tmdbId === 1)?.deleted).toBe(true);
    expect(history.find((row) => row.tmdbId === 2)?.deleted).toBe(false);
  });

  it('applies a pending clear over the legacy list on recovery', async () => {
    const saved = JSON.stringify([
      record({ key: 'movie:1', id: 1, watchedAt: 2000 }),
      record({ key: 'movie:2', id: 2, watchedAt: 1000 }),
    ]);
    let failed = true;
    let raw: string | null = saved;
    const storage: StorageLike & {
      removeItemAsync: (key: string) => Promise<void>;
      retryRead: (key: string) => Promise<string | null>;
    } = {
      getItem: () => (failed ? null : raw),
      setItem: () => undefined,
      preFailures: (key) => key === 'omp.history.v1' && failed,
      removeItemAsync: async () => {
        raw = null;
      },
      retryRead: async () => {
        failed = false;
        return raw;
      },
    };
    const driver = createNodeSqliteDriver();
    const store = await openLocalStore(driver);
    const mod = await freshHistory();
    await mod.initHistory({
      storage,
      store,
      deleteLegacyKey: async () => {
        await storage.removeItemAsync('omp.history.v1');
      },
    });

    mod.clearHistory();
    expect(raw).toBe(saved);
    expect(mod.getHistory()).toEqual([]);
    await mod.flushHistory();
    expect(mod.getHistory()).toEqual([]);
    expect(raw).toBeNull();
    const bundle = await store.exportAll();
    const history = bundle.stores['history'] as HistoryEvent[];
    const progress = bundle.stores['progress'] as Progress[];
    expect(history).toHaveLength(2);
    expect(history.every((row) => row.deleted === true)).toBe(true);
    expect(progress).toHaveLength(2);
    expect(progress.every((row) => row.deleted === true)).toBe(true);
  });

  it('keeps a watch made after a pending clear on recovery', async () => {
    const saved = JSON.stringify([
      record({ key: 'movie:1', id: 1, watchedAt: 1000, title: 'Old' }),
    ]);
    let failed = true;
    let raw: string | null = saved;
    const storage: StorageLike & {
      removeItemAsync: (key: string) => Promise<void>;
      retryRead: (key: string) => Promise<string | null>;
    } = {
      getItem: () => (failed ? null : raw),
      setItem: () => undefined,
      preFailures: (key) => key === 'omp.history.v1' && failed,
      removeItemAsync: async () => {
        raw = null;
      },
      retryRead: async () => {
        failed = false;
        return raw;
      },
    };
    const driver = createNodeSqliteDriver();
    const store = await openLocalStore(driver);
    const mod = await freshHistory();
    await mod.initHistory({
      storage,
      store,
      now: () => 3000,
      deleteLegacyKey: async () => {
        await storage.removeItemAsync('omp.history.v1');
      },
    });

    mod.clearHistory();
    mod.recordWatched(
      record({ key: 'movie:3', id: 3, watchedAt: 3000, title: 'New' }),
    );
    expect(mod.getHistory().map((item) => item.key)).toEqual(['movie:3']);
    await mod.flushHistory();
    expect(mod.getHistory()).toMatchObject([
      { key: 'movie:3', title: 'New', watchedAt: 3000 },
    ]);
    const history = (await store.exportAll()).stores['history'] as HistoryEvent[];
    expect(history.find((row) => row.tmdbId === 1)?.deleted).toBe(true);
    expect(
      history.filter((row) => row.tmdbId === 3 && row.deleted !== true),
    ).toHaveLength(1);
  });

  it('keeps a re-watch made after a pending removal on recovery', async () => {
    const saved = JSON.stringify([
      record({ key: 'movie:1', id: 1, watchedAt: 1000, title: 'Old' }),
    ]);
    let failed = true;
    let raw: string | null = saved;
    const storage: StorageLike & {
      removeItemAsync: (key: string) => Promise<void>;
      retryRead: (key: string) => Promise<string | null>;
    } = {
      getItem: () => (failed ? null : raw),
      setItem: () => undefined,
      preFailures: (key) => key === 'omp.history.v1' && failed,
      removeItemAsync: async () => {
        raw = null;
      },
      retryRead: async () => {
        failed = false;
        return raw;
      },
    };
    const driver = createNodeSqliteDriver();
    const store = await openLocalStore(driver);
    const mod = await freshHistory();
    await mod.initHistory({
      storage,
      store,
      now: () => 3000,
      deleteLegacyKey: async () => {
        await storage.removeItemAsync('omp.history.v1');
      },
    });

    mod.removeHistory('movie:1');
    mod.recordWatched(
      record({ key: 'movie:1', id: 1, watchedAt: 3000, title: 'New' }),
    );
    expect(mod.getHistory()).toMatchObject([
      { key: 'movie:1', title: 'New', watchedAt: 3000 },
    ]);
    await mod.flushHistory();
    expect(mod.getHistory()).toMatchObject([
      { key: 'movie:1', title: 'New', watchedAt: 3000 },
    ]);
    const history = (await store.exportAll()).stores['history'] as HistoryEvent[];
    expect(
      history.filter((row) => row.tmdbId === 1 && row.deleted !== true),
    ).toHaveLength(1);
    expect(
      history.find((row) => row.tmdbId === 1 && row.startedAt === 1000)?.deleted,
    ).toBe(true);
  });

  it('keeps real progress and revives a tombstoned progress marker', async () => {
    const { mod, store } = await setup();
    mod.recordWatched(record({ key: 'movie:1', id: 1 }));
    await mod.flushHistory();
    const profileId = (
      ((await store.exportAll()).stores['profiles'] as Array<{ profileId: string }>)[0]!
    ).profileId;
    await store.putProgress({
      profileId,
      mediaType: 'movie',
      tmdbId: 1,
      season: 0,
      episode: 0,
      positionMs: 1200,
      durationMs: 5000,
      completed: false,
      updatedAt: 2000,
    });
    await store.ackOps([...await store.listOpIds()]);

    mod.recordWatched(record({ key: 'movie:1', id: 1 }));
    await mod.flushHistory();
    let progress = (await store.exportAll()).stores['progress'] as Progress[];
    const real = progress.find((row) => row.tmdbId === 1);
    expect(real).toMatchObject({ positionMs: 1200, durationMs: 5000 });
    expect(real?.deleted).not.toBe(true);

    mod.clearHistory();
    await mod.flushHistory();
    mod.recordWatched(record({ key: 'movie:1', id: 1 }));
    await mod.flushHistory();
    progress = (await store.exportAll()).stores['progress'] as Progress[];
    expect(progress.find((row) => row.tmdbId === 1)).toMatchObject({
      positionMs: 0,
      durationMs: 0,
      deleted: false,
    });
    expect(await store.countOutbox()).toBe(0);
  });

  it('keeps subscribers registered before initHistory', async () => {
    const mod = await freshHistory();
    let calls = 0;
    const unsubscribe = mod.subscribeHistory(() => {
      calls += 1;
    });
    const driver = createNodeSqliteDriver();
    const store = await openLocalStore(driver);
    const storage = createMemoryStorage();
    await mod.initHistory({
      storage,
      store,
      deleteLegacyKey: async () => {
        await storage.removeItemAsync?.(mod.STORAGE_KEY);
      },
    });
    expect(calls).toBe(1);
    mod.recordWatched(record());
    expect(calls).toBe(2);
    unsubscribe();
    await mod.flushHistory();
  });

  it('notifies subscribers and isolates a broken listener', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { mod } = await setup();
    let calls = 0;
    const unsubscribe = mod.subscribeHistory(() => {
      calls += 1;
    });
    mod.subscribeHistory(() => {
      throw new Error('boom');
    });
    mod.recordWatched(record());
    expect(calls).toBe(1);
    unsubscribe();
    mod.recordWatched(record({ key: 'movie:3', id: 3 }));
    expect(calls).toBe(1);
    await mod.flushHistory();
  });

  it('keeps a watch made during initHistory in the list and SQLite', async () => {
    const driver = createNodeSqliteDriver();
    const store = await openLocalStore(driver);
    const storage = createMemoryStorage();
    const mod = await freshHistory();
    const init = mod.initHistory({
      storage,
      store,
      now: () => 8000,
      deleteLegacyKey: async () => {
        await storage.removeItemAsync?.(mod.STORAGE_KEY);
      },
    });
    mod.recordWatched(
      record({ key: 'movie:8', id: 8, watchedAt: 8000, title: 'During init' }),
    );
    await init;
    await mod.flushHistory();
    expect(mod.getHistory()).toMatchObject([
      { key: 'movie:8', title: 'During init', watchedAt: 8000 },
    ]);
    const history = (await store.exportAll()).stores['history'] as HistoryEvent[];
    expect(
      history.filter((row) => row.tmdbId === 8 && row.deleted !== true),
    ).toHaveLength(1);
  });

  it('keeps a later successful write after an earlier failed write', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const { mod, store } = await setup({ now: () => 2000 });
    mod.recordWatched(
      record({ key: 'movie:NaN', id: Number.NaN, watchedAt: 1000, title: 'Bad' }),
    );
    mod.recordWatched(
      record({ key: 'movie:2', id: 2, watchedAt: 2000, title: 'Good' }),
    );
    await mod.flushHistory();
    expect(mod.getHistory()).toMatchObject([
      { key: 'movie:2', title: 'Good', watchedAt: 2000 },
    ]);
    const history = (await store.exportAll()).stores['history'] as HistoryEvent[];
    expect(history.map((row) => row.tmdbId)).toEqual([2]);
  });

  it('retains a failed write and retries it after rebinding', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let failHistorySql = false;
    const driver = createNodeSqliteDriver({
      shouldFail: (sql) => failHistorySql && sql.includes('history'),
    });
    const store = await openLocalStore(driver);
    const storage = createMemoryStorage();
    const mod = await freshHistory();
    await mod.initHistory({
      storage,
      store,
      now: () => 3000,
      deleteLegacyKey: async () => {
        await storage.removeItemAsync?.(mod.STORAGE_KEY);
      },
    });
    failHistorySql = true;
    mod.recordWatched(
      record({ key: 'movie:42', id: 42, watchedAt: 3000, title: 'Retry' }),
    );
    await mod.flushHistory();
    failHistorySql = false;
    let history = (await store.exportAll()).stores['history'] as HistoryEvent[];
    expect(history).toHaveLength(0);

    const pause = await mod.pauseHistoryForTransfer();
    mod.bindHistoryToLocal(store);
    mod.resumeHistoryAfterTransfer(pause);
    await mod.flushHistory();
    history = (await store.exportAll()).stores['history'] as HistoryEvent[];
    expect(history.filter((row) => row.tmdbId === 42)).toHaveLength(1);
    expect(mod.getHistory().map((item) => item.key)).toEqual(['movie:42']);
  });

  it('keeps an older failed clear ahead of a newer watch and retries in order', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let failHistorySql = false;
    const driver = createNodeSqliteDriver({
      shouldFail: (sql) => failHistorySql && sql.includes('history'),
    });
    const store = await openLocalStore(driver);
    const storage = createMemoryStorage();
    const mod = await freshHistory();
    await mod.initHistory({
      storage,
      store,
      now: () => 1000,
    });
    mod.recordWatched(
      record({ key: 'movie:50', id: 50, watchedAt: 1000, title: 'Old' }),
    );
    await mod.flushHistory();
    failHistorySql = true;
    mod.clearHistory();
    mod.recordWatched(
      record({ key: 'movie:51', id: 51, watchedAt: 5000, title: 'New' }),
    );
    await mod.flushHistory();
    failHistorySql = false;
    // A normal sync refresh retries the blocked head before any newer action.
    await mod.refreshHistory();
    await mod.flushHistory();
    const history = (await store.exportAll()).stores['history'] as HistoryEvent[];
    expect(history.filter((row) => row.tmdbId === 50 && row.deleted !== true)).toHaveLength(0);
    expect(history.filter((row) => row.tmdbId === 51 && row.deleted !== true)).toHaveLength(1);
    expect(mod.getHistory().map((item) => item.key)).toEqual(['movie:51']);
  });

  it('drops failed account writes when history returns to local', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let failHistorySql = false;
    const driver = createNodeSqliteDriver({
      shouldFail: (sql) => failHistorySql && sql.includes('history'),
    });
    const store = await openLocalStore(driver);
    const mod = await freshHistory();
    await mod.initHistory({ storage: createMemoryStorage(), store });
    mod.bindHistoryToAccount(store, 'account-profile');
    failHistorySql = true;
    mod.recordWatched(
      record({ key: 'movie:52', id: 52, watchedAt: 5000, title: 'Private' }),
    );
    await mod.flushHistory();
    failHistorySql = false;
    const pause = await mod.pauseHistoryForTransfer();
    mod.bindHistoryToLocal(store);
    mod.resumeHistoryAfterTransfer(pause);
    await mod.flushHistory();
    const history = (await store.exportAll()).stores['history'] as HistoryEvent[];
    expect(history.filter((row) => row.tmdbId === 52)).toHaveLength(0);
  });

  it('keeps a paused local watch with the account after an account bind and rebind', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let failHistorySql = false;
    const driver = createNodeSqliteDriver({
      shouldFail: (sql) => failHistorySql && sql.includes('history'),
    });
    const store = await openLocalStore(driver);
    const mod = await freshHistory();
    await mod.initHistory({ storage: createMemoryStorage(), store });
    const profileId = await getActiveProfileId(store);
    expect(profileId).toBeDefined();
    const pause = await mod.pauseHistoryForTransfer();
    mod.recordWatched(
      record({ key: 'movie:56', id: 56, watchedAt: 2000, title: 'During transfer' }),
    );
    mod.bindHistoryToAccount(store, profileId as string, { moveLocalFailures: true });
    failHistorySql = true;
    mod.resumeHistoryAfterTransfer(pause);
    await mod.flushHistory();
    failHistorySql = false;
    const rebind = await mod.pauseHistoryForTransfer();
    mod.bindHistoryToAccount(store, profileId as string);
    mod.resumeHistoryAfterTransfer(rebind);
    await mod.flushHistory();
    const history = (await store.exportAll()).stores['history'] as HistoryEvent[];
    expect(history.filter((row) => row.tmdbId === 56 && row.deleted !== true)).toHaveLength(1);
  });

  it('retries a failed account record without committing it twice', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    let failMetaSql = false;
    const driver = createNodeSqliteDriver({
      shouldFail: (sql) => failMetaSql && sql.includes('mediaMeta'),
    });
    const store = await openLocalStore(driver);
    const mod = await freshHistory();
    await mod.initHistory({ storage: createMemoryStorage(), store, now: () => 1000 });
    mod.recordWatched(
      record({ key: 'movie:53', id: 53, watchedAt: 1000, title: 'Once' }),
    );
    await mod.flushHistory();
    const profileId = await getActiveProfileId(store);
    expect(profileId).toBeDefined();
    mod.bindHistoryToAccount(store, profileId as string);
    failMetaSql = true;
    mod.recordWatched(
      record({ key: 'movie:54', id: 54, watchedAt: 2000, title: 'Retry once' }),
    );
    await mod.flushHistory();
    failMetaSql = false;
    const pause = await mod.pauseHistoryForTransfer();
    mod.bindHistoryToAccount(store, profileId as string);
    mod.resumeHistoryAfterTransfer(pause);
    await mod.flushHistory();
    const history = (await store.exportAll()).stores['history'] as HistoryEvent[];
    expect(history.filter((row) => row.tmdbId === 54 && row.deleted !== true)).toHaveLength(1);
  });

  it('keeps the queue paused until every overlapping pause releases', async () => {
    const { mod, store } = await setup({ now: () => 4000 });
    const first = await mod.pauseHistoryForTransfer();
    const second = await mod.pauseHistoryForTransfer();
    mod.recordWatched(
      record({ key: 'movie:43', id: 43, watchedAt: 4000, title: 'Paused' }),
    );
    mod.resumeHistoryAfterTransfer(first);
    await new Promise((resolve) => setTimeout(resolve, 10));
    let history = (await store.exportAll()).stores['history'] as HistoryEvent[];
    expect(history).toHaveLength(0);

    mod.resumeHistoryAfterTransfer(second);
    await mod.flushHistory();
    history = (await store.exportAll()).stores['history'] as HistoryEvent[];
    expect(history.filter((row) => row.tmdbId === 43)).toHaveLength(1);
  });

  it('refills the capped view after removing a card', async () => {
    let clock = 0;
    const { mod } = await setup({ now: () => (clock += 1) });
    for (let i = 0; i < 35; i += 1) {
      mod.recordWatched(
        record({ key: `movie:${String(i)}`, id: i, title: `T${String(i)}` }),
      );
    }
    await mod.flushHistory();
    expect(mod.getHistory()).toHaveLength(30);

    mod.removeHistory('movie:34');
    expect(mod.getHistory().map((item) => item.key)).not.toContain('movie:34');
    await mod.flushHistory();
    const keys = mod.getHistory().map((item) => item.key);
    expect(keys).toHaveLength(30);
    expect(keys[0]).toBe('movie:33');
    expect(keys).toContain('movie:4');
    expect(keys).not.toContain('movie:34');
  });

});
