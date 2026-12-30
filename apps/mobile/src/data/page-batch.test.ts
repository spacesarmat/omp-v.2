import { describe, expect, it } from 'vitest';
import { fetchPageBatch } from './page-batch';

describe('fetchPageBatch', () => {
  it('keeps successful pages and reports the first missing page', async () => {
    const batch = await fetchPageBatch<number>(3, 1, async (pageNo) => {
      if (pageNo === 2) throw new Error('tmdb:network');
      return { items: [pageNo], hasMore: pageNo < 5, stale: pageNo === 3 };
    });
    expect(batch.items).toEqual([1, 3]);
    expect(batch.pages).toEqual([
      { page: 1, items: [1], stale: false },
      { page: 3, items: [3], stale: true },
    ]);
    expect(batch.nextPage).toBe(2);
    expect(batch.error).toBeInstanceOf(Error);
    expect(batch.stale).toBe(true);
    expect(batch.hasMore).toBe(true);
  });

  it('returns all pages when none fail', async () => {
    const batch = await fetchPageBatch<number>(2, 3, async (pageNo) => ({
      items: [pageNo],
      hasMore: true,
      stale: false,
    }));
    expect(batch.items).toEqual([3, 4]);
    expect(batch.nextPage).toBeNull();
    expect(batch.error).toBeNull();
    expect(batch.hasMore).toBe(true);
  });

  it('ignores failures after a page that reports the end', async () => {
    const batch = await fetchPageBatch<number>(2, 1, async (pageNo) => {
      if (pageNo === 2) throw new Error('tmdb:network');
      return { items: [pageNo], hasMore: false, stale: false };
    });
    expect(batch.items).toEqual([1]);
    expect(batch.nextPage).toBeNull();
    expect(batch.error).toBeNull();
    expect(batch.hasMore).toBe(false);
  });

  it('keeps a missing page retryable when a later page reports the end', async () => {
    const batch = await fetchPageBatch<number>(2, 1, async (pageNo) => {
      if (pageNo === 1) throw new Error('tmdb:network');
      return { items: [pageNo], hasMore: false, stale: false };
    });
    expect(batch.items).toEqual([2]);
    expect(batch.nextPage).toBe(1);
    expect(batch.error).toBeInstanceOf(Error);
    expect(batch.hasMore).toBe(true);
  });

  it('rejects only when no page loads', async () => {
    await expect(
      fetchPageBatch<number>(2, 1, async () => {
        throw new Error('tmdb:network');
      }),
    ).rejects.toThrow('tmdb:network');
  });
});
