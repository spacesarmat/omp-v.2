// Sync StorageLike adapter over AsyncStorage for the tmdb cache. The shared
// client cache API is synchronous (apps/client/src/tmdb/client.ts treats
// StorageLike as a generic string key-value store: it persists its whole
// entries blob under TMDB_CACHE_KEY), so the adapter preloads that one key
// into memory and writes back fire-and-forget. PASS-THROUGH (Greptile PR
// #79): the stored blob is the client's own JSON string, stored verbatim
// under TMDB_CACHE_KEY - no re-keying, no double stringify (the previous
// version mapped cache ENTRY keys and wrapped the blob, so getItem for the
// blob key returned null and the persisted cache never hit). Parse/read
// failures degrade to memory-only (null), never throw.
// SHARED STATE (CodeRabbit PR #79): every adapter instance reads/writes ONE
// module-level hydrated blob, so a late response from an older Catalog
// instance merges with the entries a newer instance already persisted
// instead of overwriting them with its own stale snapshot; write-backs are
// serialized through a promise chain so persisted order matches setItem
// order (serializing writes alone would not fix the stale snapshots).
// RETRY (Greptile PR #79): a failed read resets hydrationFailed so a later
// loadTmdbCacheStorage() retries instead of caching-disabled until restart.
import AsyncStorage from '@react-native-async-storage/async-storage';
import { TMDB_CACHE_KEY } from '../../../client/src/tmdb/client';
import type { StorageLike } from '../../../client/src/settings/settings';

let hydratedBlob: string | null = null;
let hydrationFailed = false;
let hydration: Promise<void> | null = null;
let writeChain: Promise<void> = Promise.resolve();

function hydrate(): Promise<void> {
  // Greptile PR #79 (round 4): a failed read resets the flag so the NEXT
  // caller retries the read instead of disabling persistent caching for the
  // whole app session (reopening the catalog / retry recovers). While a read
  // is in flight the shared promise is reused, so concurrent callers do not
  // duplicate requests.
  if (hydration === null || hydrationFailed) {
    hydrationFailed = false;
    hydration = AsyncStorage.getItem(TMDB_CACHE_KEY)
      .then((blob) => {
        hydratedBlob = blob;
      })
      .catch(() => {
        hydratedBlob = null;
        hydrationFailed = true;
      });
  }
  return hydration;
}

export async function loadTmdbCacheStorage(): Promise<StorageLike | null> {
  await hydrate();
  if (hydrationFailed) {
    return null;
  }

  return {
    getItem(key: string): string | null {
      // The client only reads/writes its own blob key; any other key is
      // out of scope for this adapter. Shared across instances: returns the
      // latest merged blob, never a per-instance snapshot.
      return key === TMDB_CACHE_KEY ? hydratedBlob : null;
    },
    setItem(key: string, value: string): void {
      if (key !== TMDB_CACHE_KEY) {
        return;
      }
      hydratedBlob = value;
      // Ordered write-back: chained onto the previous write so persisted
      // order matches setItem order; failures keep the memory layer working.
      writeChain = writeChain
        .then(() => AsyncStorage.setItem(TMDB_CACHE_KEY, value))
        .catch(() => undefined);
    },
  };
}