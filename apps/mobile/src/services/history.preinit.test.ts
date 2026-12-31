/// <reference types="node" />
// WP5: watches recorded before the first initHistory call must survive the
// failed/slow local store open and persist once initHistory runs.

import { describe, expect, it } from 'vitest';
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
});
