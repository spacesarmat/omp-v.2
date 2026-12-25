// Sync StorageLike adapter over AsyncStorage for the tmdb cache: the shared
// client cache API is synchronous (apps/client/src/tmdb/client.ts), so the
// persisted record is preloaded once into a Map and written back
// fire-and-forget. Parse/read failures degrade to memory-only (null), never
// throw — the client sanitizes entry shapes itself (PR #18).
import AsyncStorage from '@react-native-async-storage/async-storage';
import { TMDB_CACHE_KEY } from '../../../client/src/tmdb/client';
import type { StorageLike } from '../../../client/src/settings/settings';

export async function loadTmdbCacheStorage(): Promise<StorageLike | null> {
  let entries: Record<string, unknown>;
  try {
    const raw = await AsyncStorage.getItem(TMDB_CACHE_KEY);
    if (raw === null) {
      entries = {};
    } else {
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed !== 'object' || parsed === null) {
        return null;
      }
      entries = parsed as Record<string, unknown>;
    }
  } catch (error) {
    void error;
    return null;
  }

  const map = new Map<string, string>();
  for (const key of Object.keys(entries)) {
    const value = entries[key];
    if (value !== undefined) {
      map.set(key, JSON.stringify(value));
    }
  }

  return {
    getItem(key: string): string | null {
      const value = map.get(key);
      return value === undefined ? null : value;
    },
    setItem(key: string, value: string): void {
      map.set(key, value);
      // Fire-and-forget write-back; failures keep the memory layer working.
      void AsyncStorage.setItem(TMDB_CACHE_KEY, JSON.stringify(Object.fromEntries(map)))
        .catch(() => undefined);
    },
  };
}