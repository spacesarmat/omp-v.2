// Page batch helper (Greptile PR #95): a multi-page feed load must not throw
// away the pages that loaded when one page fails (for example an offline
// cache miss). Successful pages are kept, the first missing page is reported
// as nextPage so the next load retries from it, and the batch rejects only
// when NO page could be loaded.
export interface PageBatchResult<T> {
  items: T[];
  stale: boolean;
  hasMore: boolean;
  nextPage: number | null;
  error: unknown;
}

export async function fetchPageBatch<T>(
  count: number,
  startPage: number,
  fetchOne: (pageNo: number) => Promise<{ items: T[]; hasMore: boolean; stale: boolean }>,
): Promise<PageBatchResult<T>> {
  const settled = await Promise.allSettled(
    Array.from({ length: count }, (_, i) => fetchOne(startPage + i)),
  );
  const items: T[] = [];
  let stale = false;
  let lastHasMore = false;
  let firstMissing: number | null = null;
  let firstError: unknown = null;
  let anyFulfilled = false;
  settled.forEach((outcome, index) => {
    if (outcome.status === 'fulfilled') {
      anyFulfilled = true;
      for (const item of outcome.value.items) {
        items.push(item);
      }
      if (outcome.value.stale) {
        stale = true;
      }
      lastHasMore = outcome.value.hasMore;
    } else if (firstMissing === null) {
      firstMissing = startPage + index;
      firstError = outcome.reason;
    }
  });
  if (!anyFulfilled && firstError !== null) {
    throw firstError;
  }
  return {
    items,
    stale,
    hasMore: firstMissing !== null ? true : lastHasMore,
    nextPage: firstMissing,
    error: firstError,
  };
}
