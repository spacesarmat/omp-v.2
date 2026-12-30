// history store tests (owner 2026-12-30): local «Продолжить» records keyed by
// `kind:id`, newest first, capped, persisted under STORAGE_KEY. Module
// singleton per test via vi.resetModules + dynamic import; storage is a fake
// in-memory StorageLike (same pattern as favorites.test.ts).

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StorageLike } from './backendAuth';
import type { HistoryInput } from './history';

function createMemoryStorage(): StorageLike & { dump(): Map<string, string> } {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    dump: () => map,
  };
}

function record(overrides: Partial<HistoryInput> = {}): HistoryInput {
  return {
    key: 'movie:550',
    kind: 'movie',
    id: 550,
    title: 'Fight Club',
    poster: '/poster.jpg',
    year: '1999',
    rating: '8.4',
    ...overrides,
  };
}

async function freshHistory(): Promise<typeof import('./history')> {
  vi.resetModules();
  return import('./history');
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('history store', () => {
  it('getHistory() is empty before initHistory and after init with empty storage', async () => {
    const mod = await freshHistory();
    expect(mod.getHistory()).toEqual([]);
    await mod.initHistory(createMemoryStorage());
    expect(mod.getHistory()).toEqual([]);
  });

  it('recordWatched adds a record with a timestamp and persists it', async () => {
    const storage = createMemoryStorage();
    const mod = await freshHistory();
    await mod.initHistory(storage);

    mod.recordWatched(record());
    const list = mod.getHistory();
    expect(list).toHaveLength(1);
    expect(list[0]?.key).toBe('movie:550');
    expect(typeof list[0]?.watchedAt).toBe('number');
    expect(storage.dump().get(mod.STORAGE_KEY)).toContain('movie:550');
  });

  it('moves a repeated key to the front without duplicates', async () => {
    const mod = await freshHistory();
    await mod.initHistory(createMemoryStorage());

    mod.recordWatched(record({ key: 'movie:1', id: 1, title: 'First' }));
    mod.recordWatched(record({ key: 'movie:2', id: 2, title: 'Second' }));
    mod.recordWatched(record({ key: 'movie:1', id: 1, title: 'First again' }));

    expect(mod.getHistory().map((item) => item.key)).toEqual(['movie:1', 'movie:2']);
    expect(mod.getHistory()[0]?.title).toBe('First again');
  });

  it('caps the list at HISTORY_LIMIT', async () => {
    const mod = await freshHistory();
    await mod.initHistory(createMemoryStorage());

    for (let i = 0; i < mod.HISTORY_LIMIT + 5; i += 1) {
      mod.recordWatched(record({ key: 'movie:' + String(i), id: i, title: 'T' + String(i) }));
    }
    expect(mod.getHistory()).toHaveLength(mod.HISTORY_LIMIT);
    expect(mod.getHistory()[0]?.key).toBe('movie:' + String(mod.HISTORY_LIMIT + 4));
  });

  it('loads persisted records and ignores corrupt or invalid entries', async () => {
    const storage = createMemoryStorage();
    storage.setItem(
      'omp.history.v1',
      JSON.stringify([
        { ...record({ key: 'movie:2', id: 2 }), watchedAt: 20 },
        { ...record({ key: 'movie:2', id: 2 }), watchedAt: 10 },
        { key: 'bad' },
        null,
      ]),
    );
    const mod = await freshHistory();
    await mod.initHistory(storage);
    expect(mod.getHistory().map((item) => item.key)).toEqual(['movie:2']);

    storage.setItem('omp.history.v1', 'not json');
    await mod.initHistory(storage);
    expect(mod.getHistory()).toEqual([]);
  });

  it('notifies subscribers and isolates a broken listener', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const mod = await freshHistory();
    await mod.initHistory(createMemoryStorage());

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
  });

  it('keeps records in memory and defers persistence when the stored read fails', async () => {
    vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const storage = createMemoryStorage();
    const failing: StorageLike = {
      getItem: () => {
        throw new Error('read failed');
      },
      setItem: storage.setItem,
    };
    const mod = await freshHistory();
    await mod.initHistory(failing);

    mod.recordWatched(record());
    expect(mod.getHistory()).toHaveLength(1);
    expect(storage.dump().size).toBe(0);
  });
  it('removeHistory deletes one record, persists and notifies', async () => {
    const storage = createMemoryStorage();
    const mod = await freshHistory();
    await mod.initHistory(storage);
    mod.recordWatched(record({ key: 'movie:1', id: 1 }));
    mod.recordWatched(record({ key: 'movie:2', id: 2 }));

    let calls = 0;
    mod.subscribeHistory(() => {
      calls += 1;
    });
    mod.removeHistory('movie:1');
    expect(mod.getHistory().map((item) => item.key)).toEqual(['movie:2']);
    expect(storage.dump().get(mod.STORAGE_KEY)).not.toContain('movie:1');
    expect(calls).toBe(1);

    mod.removeHistory('movie:999');
    expect(calls).toBe(1);
  });

  it('failed preload: adapter-marked failed key defers persistence and retryRead merges pending records', async () => {
    const saved = JSON.stringify([
      { ...record({ key: 'movie:old', id: 7, title: 'Old' }), watchedAt: 1000 },
    ]);
    let failed = true;
    let raw: string | null = saved;
    const waiters: Array<() => void> = [];
    const storage = {
      getItem: () => (failed ? null : raw),
      setItem: (_key: string, value: string) => {
        raw = value;
      },
      preFailures: (key: string) => key === 'omp.history.v1' && failed,
      retryRead: (key: string) => {
        if (key !== 'omp.history.v1') return Promise.resolve(null);
        return new Promise<string | null>((resolve) => {
          waiters.push(() => {
            failed = false;
            resolve(raw);
          });
        });
      },
    };
    const mod = await freshHistory();
    await mod.initHistory(storage);

    mod.recordWatched(record({ key: 'movie:new', id: 9, title: 'New' }));
    // Memory shows the new record, but the saved list is not overwritten yet.
    expect(mod.getHistory().map((item) => item.key)).toEqual(['movie:new']);
    expect(raw).toBe(saved);

    // The lazy trusted re-read succeeds: pending records merge over the saved
    // list and persistence resumes.
    for (const resume of waiters) resume();
    await Promise.resolve();
    await Promise.resolve();
    const merged = JSON.parse(raw ?? '[]') as Array<{ key: string }>;
    expect(merged.map((item) => item.key).sort()).toEqual(['movie:new', 'movie:old']);
    expect(mod.getHistory().map((item) => item.key)).toEqual(['movie:new', 'movie:old']);
  });

  it('failed preload: one retry at a time; a failed retry cannot erase saved history', async () => {
    const saved = JSON.stringify([
      { ...record({ key: 'movie:old', id: 7 }), watchedAt: 1000 },
    ]);
    let raw: string | null = saved;
    let failed = true;
    let retries = 0;
    let resolveFirst: ((value: string | null) => void) | null = null;
    let resolveSecond: ((value: string | null) => void) | null = null;
    const storage = {
      getItem: () => (failed ? null : raw),
      setItem: (_key: string, value: string) => {
        raw = value;
      },
      preFailures: (key: string) => key === 'omp.history.v1' && failed,
      retryRead: (key: string) => {
        if (key !== 'omp.history.v1') return Promise.resolve(null);
        retries += 1;
        return new Promise<string | null>((resolve) => {
          if (retries === 1) resolveFirst = resolve;
          else resolveSecond = resolve;
        });
      },
    };
    const mod = await freshHistory();
    await mod.initHistory(storage);

    expect(mod.getHistory()).toEqual([]);
    expect(retries).toBe(1);
    // A second access while the retry is pending does not start another read.
    expect(mod.getHistory()).toEqual([]);
    expect(retries).toBe(1);

    // The first retry resolves null while the key is still marked failed:
    // nothing hydrates and the saved list is untouched.
    resolveFirst!(null);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(raw).toBe(saved);

    // The next access starts a fresh retry; a successful read hydrates.
    expect(mod.getHistory()).toEqual([]);
    expect(retries).toBe(2);
    failed = false;
    resolveSecond!(raw);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(mod.getHistory().map((item) => item.key)).toEqual(['movie:old']);
  });

  it('failed preload: pending removal applies over the saved list on recovery', async () => {
    const saved = JSON.stringify([
      { ...record({ key: 'movie:2', id: 2 }), watchedAt: 2000 },
      { ...record({ key: 'movie:1', id: 1 }), watchedAt: 1000 },
    ]);
    let raw: string | null = saved;
    let failed = true;
    const storage = {
      getItem: () => null,
      setItem: (_key: string, value: string) => {
        raw = value;
      },
      preFailures: (key: string) => key === 'omp.history.v1' && failed,
      retryRead: async () => {
        failed = false;
        return raw;
      },
    };
    const mod = await freshHistory();
    await mod.initHistory(storage);

    mod.removeHistory('movie:1');
    expect(raw).toBe(saved);
    // The lazy retry hydrates the saved list with the pending removal applied.
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(mod.getHistory().map((item) => item.key)).toEqual(['movie:2']);
    expect(raw).not.toBe(saved);
    expect(JSON.parse(raw ?? '[]')).toHaveLength(1);
    expect(JSON.parse(raw ?? '[]')[0].key).toBe('movie:2');
  });

  it('failed preload: pending clear empties the saved list on recovery', async () => {
    const saved = JSON.stringify([
      { ...record({ key: 'movie:1', id: 1 }), watchedAt: 2000 },
      { ...record({ key: 'movie:2', id: 2 }), watchedAt: 1000 },
    ]);
    let raw: string | null = saved;
    let failed = true;
    const storage = {
      getItem: () => null,
      setItem: (_key: string, value: string) => {
        raw = value;
      },
      preFailures: (key: string) => key === 'omp.history.v1' && failed,
      retryRead: async () => {
        failed = false;
        return raw;
      },
    };
    const mod = await freshHistory();
    await mod.initHistory(storage);

    mod.clearHistory();
    expect(raw).toBe(saved);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(mod.getHistory()).toEqual([]);
    expect(raw).toBe('[]');
  });

  it('clearHistory empties the list, persists and notifies once', async () => {
    const storage = createMemoryStorage();
    const mod = await freshHistory();
    await mod.initHistory(storage);
    mod.recordWatched(record({ key: 'movie:1', id: 1 }));
    mod.recordWatched(record({ key: 'movie:2', id: 2 }));

    let calls = 0;
    mod.subscribeHistory(() => {
      calls += 1;
    });
    mod.clearHistory();
    expect(mod.getHistory()).toEqual([]);
    expect(storage.dump().get(mod.STORAGE_KEY)).toBe('[]');
    expect(calls).toBe(1);

    mod.clearHistory();
    expect(calls).toBe(1);
  });

});
