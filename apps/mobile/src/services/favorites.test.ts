// favorites store tests (plan Task 1, spec 2026-12-29-mobile-catalog-extension):
// local records keyed by `kind:id` + subscribe seam. The store is a module
// singleton, so each test gets a fresh instance via vi.resetModules + dynamic
// import. Storage is faked in memory (same pattern as backendAuth.test.ts):
// no mocks of the unit under test, real persisted state asserted in the fake.

import { afterEach, describe, expect, it, vi } from 'vitest';
import type { AppStorage } from '../data/app-storage';
import type { StorageLike } from './backendAuth';
import type { FavoriteRecord } from './favorites';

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

function record(overrides: Partial<FavoriteRecord> = {}): FavoriteRecord {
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

async function freshFavorites(): Promise<typeof import('./favorites')> {
  vi.resetModules();
  return import('./favorites');
}

afterEach(() => {
  vi.restoreAllMocks();
});

describe('favorites store', () => {
  it('getFavorites() is empty before initFavorites', async () => {
    const mod = await freshFavorites();
    expect(mod.getFavorites()).toEqual([]);
  });

  it('toggle add -> remove round-trips and persists under STORAGE_KEY', async () => {
    const storage = createMemoryStorage();
    const mod = await freshFavorites();
    await mod.initFavorites(storage);

    mod.toggleFavorite(record());
    expect(mod.getFavorites()).toHaveLength(1);
    expect(storage.dump().get(mod.STORAGE_KEY)).toContain('movie:550');

    mod.toggleFavorite(record());
    expect(mod.getFavorites()).toEqual([]);
  });

  it('dedupes by key: repeated toggles never leave duplicates', async () => {
    const storage = createMemoryStorage();
    const mod = await freshFavorites();
    await mod.initFavorites(storage);

    mod.toggleFavorite(record());
    // Same key again (even with changed display data) removes, not duplicates.
    mod.toggleFavorite(record({ title: 'Renamed' }));
    expect(mod.getFavorites()).toEqual([]);
    mod.toggleFavorite(record());
    expect(mod.getFavorites()).toHaveLength(1);
  });

  it('dedupes duplicate keys already present in stored JSON', async () => {
    const storage = createMemoryStorage();
    const mod = await freshFavorites();
    storage.setItem(
      mod.STORAGE_KEY,
      JSON.stringify([record(), record({ title: 'Duplicate' })]),
    );
    await mod.initFavorites(storage);
    expect(mod.getFavorites()).toHaveLength(1);
  });

  it('subscriber fires on every toggle and unsubscribe stops it', async () => {
    const storage = createMemoryStorage();
    const mod = await freshFavorites();
    await mod.initFavorites(storage);

    let calls = 0;
    const unsubscribe = mod.subscribeFavorites(() => {
      calls += 1;
    });
    mod.toggleFavorite(record());
    expect(calls).toBe(1);
    mod.toggleFavorite(record());
    expect(calls).toBe(2);
    unsubscribe();
    mod.toggleFavorite(record());
    expect(calls).toBe(2);
  });

  it('JSON round-trip: records survive re-init through the same storage (offline)', async () => {
    const storage = createMemoryStorage();
    const first = await freshFavorites();
    await first.initFavorites(storage);
    first.toggleFavorite(record());
    first.toggleFavorite(
      record({ key: 'tv:1399', kind: 'tv', id: 1399, title: 'Game of Thrones' }),
    );
    const expected = first.getFavorites();

    const second = await freshFavorites();
    await second.initFavorites(storage);
    expect(second.getFavorites()).toEqual(expected);
  });

  it('corrupt stored payload starts empty and warns tag-only (ADR-023)', async () => {
    const storage = createMemoryStorage();
    const mod = await freshFavorites();
    storage.setItem(mod.STORAGE_KEY, '{not json');
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    await mod.initFavorites(storage);
    expect(mod.getFavorites()).toEqual([]);
    expect(warn).toHaveBeenCalled();
    for (const call of warn.mock.calls) {
      // Tag-only: the raw payload never reaches the log.
      expect(String(call[0])).not.toContain('not json');
    }
  });

  it('storage write failure keeps the in-memory toggle and warns tag-only', async () => {
    const storage = createMemoryStorage();
    storage.setItem = () => {
      throw new Error('disk full');
    };
    const mod = await freshFavorites();
    await mod.initFavorites(storage);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    mod.toggleFavorite(record());
    expect(mod.getFavorites()).toHaveLength(1);
    expect(warn).toHaveBeenCalled();
    for (const call of warn.mock.calls) {
      expect(String(call[0])).not.toContain('disk full');
    }
  });

  // CodeRabbit PR #94 (Major): a failed preload read must never erase saved
  // favorites - an empty seed may not become the stored list.
  it('failed preload: lazy re-read hydrates before the toggle, saved record survives', async () => {
    const mod = await freshFavorites();
    const saved = JSON.stringify([
      record({ key: 'tv:100', kind: 'tv', id: 100, title: 'Saved' }),
    ]);
    const map = new Map<string, string>([[mod.STORAGE_KEY, saved]]);
    let rejectedOnce = false;
    const storage: StorageLike = {
      getItem: (key: string) => {
        if (key === mod.STORAGE_KEY && !rejectedOnce) {
          rejectedOnce = true;
          throw new Error('io error');
        }
        return map.get(key) ?? null;
      },
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
    };
    await mod.initFavorites(storage);

    mod.toggleFavorite(record());
    // The failed preload defers persistence; the toggle's lazy re-read
    // hydrates the saved record first, so it survives next to the new one.
    const persisted = JSON.parse(map.get(mod.STORAGE_KEY) ?? '[]') as FavoriteRecord[];
    expect(persisted.map((fav) => fav.key)).toEqual(['tv:100', 'movie:550']);
  });

  it('failed preload: while the read keeps failing, toggles stay in memory and never persist', async () => {
    const mod = await freshFavorites();
    const saved = JSON.stringify([
      record({ key: 'tv:100', kind: 'tv', id: 100, title: 'Saved' }),
    ]);
    const map = new Map<string, string>([[mod.STORAGE_KEY, saved]]);
    const storage: StorageLike = {
      getItem: () => {
        throw new Error('io error');
      },
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
    };
    await mod.initFavorites(storage);
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => {});

    mod.toggleFavorite(record());
    expect(mod.getFavorites()).toHaveLength(1);
    // Persistence deferred: the stored list is untouched.
    expect(map.get(mod.STORAGE_KEY)).toBe(saved);
    for (const call of warn.mock.calls) {
      expect(String(call[0])).not.toContain('io error');
    }
  });

  it('failed preload: adapter-marked failed key (preFailures) defers persistence', async () => {
    const mod = await freshFavorites();
    const saved = JSON.stringify([
      record({ key: 'tv:100', kind: 'tv', id: 100, title: 'Saved' }),
    ]);
    const map = new Map<string, string>([[mod.STORAGE_KEY, saved]]);
    // Mirrors the app-storage contract: reads return null for the failed key,
    // but preFailures marks it untrusted - null is NOT proof of emptiness.
    const storage: AppStorage = {
      getItem: (key: string) => map.get(key) ?? null,
      setItem: (key: string, value: string) => {
        map.set(key, value);
      },
      preFailures: (key: string) => key === mod.STORAGE_KEY,
    };
    await mod.initFavorites(storage);

    mod.toggleFavorite(record());
    expect(mod.getFavorites()).toHaveLength(1);
    expect(map.get(mod.STORAGE_KEY)).toBe(saved);
  });
});