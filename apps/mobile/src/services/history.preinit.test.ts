/// <reference types="node" />
// WP5: watches recorded before the first initHistory call must survive the
// failed/slow local store open and persist once initHistory runs.

import { describe, expect, it, vi } from 'vitest';
import type { HistoryEvent } from '@omp/userdata';
import {
  createMemoryStorage,
  createNodeSqliteDriver,
  openLocalStore,
} from './history.testutil';

function record(overrides: Record<string, unknown> = {}) {
  return {
    key: 'movie:9',
    kind: 'movie' as const,
    id: 9,
    title: 'Before init',
    poster: '/poster.jpg',
    year: '1999',
    rating: '8.4',
    watchedAt: 9000,
    ...overrides,
  };
}

describe('history facade before init', () => {
  it('buffers watches made before the first initHistory call', async () => {
    const mod = await import('./history');
    mod.recordWatched(record());
    expect(mod.getHistory().map((item) => item.key)).toEqual(['movie:9']);

    const driver = createNodeSqliteDriver();
    const store = await openLocalStore(driver);
    const storage = createMemoryStorage();
    await mod.initHistory({
      storage,
      store,
      now: () => 9000,
      deleteLegacyKey: async () => {
        await storage.removeItemAsync?.(mod.STORAGE_KEY);
      },
    });
    await mod.flushHistory();
    expect(mod.getHistory()).toMatchObject([
      { key: 'movie:9', title: 'Before init' },
    ]);
    const history = (await store.exportAll()).stores['history'] as HistoryEvent[];
    expect(
      history.filter((row) => row.tmdbId === 9 && row.deleted !== true),
    ).toHaveLength(1);
    expect(await store.countOutbox()).toBe(0);
  });

  it('keeps a removal made during initHistory after a pre-init watch', async () => {
    vi.resetModules();
    const util = await import('./history.testutil');
    const mod = await import('./history');
    mod.recordWatched(record());
    mod.recordWatched(record({ key: 'movie:10', id: 10, title: 'Keep' }));
    const store = await util.openLocalStore(util.createNodeSqliteDriver());
    const init = mod.initHistory({
      storage: util.createMemoryStorage(),
      store,
      now: () => 9000,
      deleteLegacyKey: async () => undefined,
    });
    mod.removeHistory('movie:9');
    await init;
    await mod.flushHistory();
    expect(mod.getHistory().map((item) => item.key)).toEqual(['movie:10']);
    const history = (await store.exportAll()).stores['history'] as HistoryEvent[];
    expect(
      history.filter((row) => row.tmdbId === 9 && row.deleted !== true),
    ).toHaveLength(0);
  });

  it('clears history made during initHistory after a pre-init watch', async () => {
    vi.resetModules();
    const util = await import('./history.testutil');
    const mod = await import('./history');
    mod.recordWatched(record());
    const store = await util.openLocalStore(util.createNodeSqliteDriver());
    const init = mod.initHistory({
      storage: util.createMemoryStorage(),
      store,
      now: () => 9000,
      deleteLegacyKey: async () => undefined,
    });
    mod.clearHistory();
    await init;
    await mod.flushHistory();
    expect(mod.getHistory()).toEqual([]);
    const history = (await store.exportAll()).stores['history'] as HistoryEvent[];
    expect(
      history.filter((row) => row.tmdbId === 9 && row.deleted !== true),
    ).toHaveLength(0);
  });
});
