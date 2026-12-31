// Synchronous StorageLike adapter over AsyncStorage for the app's own keys
// (task 13 seam; the task 16 composition root may replace it with the wired
// stores). StorageLike is synchronous (services/backendAuth.ts contract) while
// AsyncStorage is async, so the adapter preloads the requested keys into memory
// at creation and writes back fire-and-forget - the tmdb-cache-storage
// precedent (data/tmdb-cache-storage.ts) with the same degradation policy:
// reads never throw (missing keys read as "nothing stored"), writes are
// best-effort. Passwords never pass through here (SecretStore only).
//
// CodeRabbit PR #94 (Major): a FAILED read must not be mistaken for a
// genuinely empty key - for the favorites key that mistake let a failed
// preload seed an empty collection whose next toggle overwrote the saved
// list. Per-key reads are therefore isolated (one bad key no longer degrades
// the whole preload) and failed keys are tracked and exposed via the optional
// `preFailures` accessor below; callers that ignore it keep the old
// best-effort degradation for their keys.
//
// Greptile PR #94 (P1): the failed preload mark was session-permanent, so a
// recovered storage never re-hydrated the store. The optional `retryRead`
// accessor re-reads a marked key on demand: success clears the mark and
// refreshes memory, failure keeps it - callers decide what a null means.
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { StorageLike } from '../services/backendAuth';

export interface AppStorage extends StorageLike {
  // True for keys whose preload read failed: getItem returns null for them,
  // but "nothing stored" is NOT proven - callers must not persist over an
  // empty seed until a trusted read hydrates them (services/favorites.ts).
  preFailures?: (key: string) => boolean;
  // Re-read a key after a failed preload: on success the memory map is
  // refreshed, the failed mark is cleared and the fresh value returned; on
  // failure the mark stays and null is returned. Silent by design (same
  // degradation policy as the preload above) - callers decide what a null
  // means (services/favorites.ts re-checks preFailures).
  retryRead?: (key: string) => Promise<string | null>;
}

export async function createAppStorage(keys: string[]): Promise<AppStorage> {
  const memory = new Map<string, string>();
  const failedKeys = new Set<string>();
  // Per-key getItem (the repo precedent's API surface) instead of multiGet,
  // which the installed AsyncStorage typings do not expose. Each read fails
  // independently: a rejection degrades only its own key, recorded below.
  await Promise.all(
    keys.map(async (key) => {
      try {
        const value = await AsyncStorage.getItem(key);
        if (value !== null) memory.set(key, value);
      } catch {
        failedKeys.add(key);
      }
    }),
  );
  return {
    getItem: (key: string) => memory.get(key) ?? null,
    setItem: (key: string, value: string) => {
      memory.set(key, value);
      void AsyncStorage.setItem(key, value).catch(() => undefined);
    },
    setItemAsync: async (key: string, value: string) => {
      await AsyncStorage.setItem(key, value);
      memory.set(key, value);
      failedKeys.delete(key);
    },
    removeItemAsync: async (key: string) => {
      await AsyncStorage.removeItem(key);
      memory.delete(key);
      failedKeys.delete(key);
    },
    preFailures: (key: string) => failedKeys.has(key),
    retryRead: async (key: string) => {
      try {
        const value = await AsyncStorage.getItem(key);
        if (value !== null) memory.set(key, value);
        // Trusted read: clear the mark so preFailures stops flagging this key
        // (a null here means the key is genuinely empty, not failed).
        failedKeys.delete(key);
        return value;
      } catch {
        // Read failed again: keep the mark, signal "no trusted value".
        return null;
      }
    },
  };
}