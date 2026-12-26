// Synchronous StorageLike adapter over AsyncStorage for the app's own keys
// (task 13 seam; the task 16 composition root may replace it with the wired
// stores). StorageLike is synchronous (services/backendAuth.ts contract) while
// AsyncStorage is async, so the adapter preloads the requested keys into memory
// at creation and writes back fire-and-forget — the tmdb-cache-storage
// precedent (data/tmdb-cache-storage.ts) with the same degradation policy:
// reads never throw (missing keys read as "nothing stored"), writes are
// best-effort. Passwords never pass through here (SecretStore only).
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { StorageLike } from '../services/backendAuth';

export async function createAppStorage(keys: string[]): Promise<StorageLike> {
  const memory = new Map<string, string>();
  try {
    // Per-key getItem (the repo precedent's API surface) instead of multiGet,
    // which the installed AsyncStorage typings do not expose.
    const values = await Promise.all(
      keys.map(async (key) => [key, await AsyncStorage.getItem(key)] as const),
    );
    for (const [key, value] of values) {
      if (value !== null) memory.set(key, value);
    }
  } catch {
    // Degrade to empty: callers treat missing keys as "nothing stored".
  }
  return {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => {
      memory.set(key, value);
      void AsyncStorage.setItem(key, value).catch(() => undefined);
    },
  };
}