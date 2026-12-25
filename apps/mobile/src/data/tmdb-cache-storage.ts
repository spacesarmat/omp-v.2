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
import AsyncStorage from '@react-native-async-storage/async-storage';
import { TMDB_CACHE_KEY } from '../../../client/src/tmdb/client';
import type { StorageLike } from '../../../client/src/settings/settings';

export async function loadTmdbCacheStorage(): Promise<StorageLike | null> {
  let blob: string | null;
  try {
    blob = await AsyncStorage.getItem(TMDB_CACHE_KEY);
  } catch (error) {
    void error;
    return null;
  }

  return {
    getItem(key: string): string | null {
      // The client only reads/writes its own blob key; any other key is
      // out of scope for this adapter.
      return key === TMDB_CACHE_KEY ? blob : null;
    },
    setItem(key: string, value: string): void {
      if (key !== TMDB_CACHE_KEY) {
        return;
      }
      blob = value;
      // Fire-and-forget write-back; failures keep the memory layer working.
      void AsyncStorage.setItem(TMDB_CACHE_KEY, value).catch(() => undefined);
    },
  };
}