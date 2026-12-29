// Synchronous StorageLike adapter over AsyncStorage for the app's own keys
// (task 13 seam; the task 16 composition root may replace it with the wired
// stores). StorageLike is synchronous (services/backendAuth.ts contract) while
// AsyncStorage is async, so the adapter preloads the requested keys into memory
// at creation and writes back fire-and-forget — the tmdb-cache-storage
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
import AsyncStorage from '@react-native-async-storage/async-storage';
import type { StorageLike } from '../services/backendAuth';

export interface AppStorage extends StorageLike {
  // True for keys whose preload read failed: getItem returns null for them,
  // but "nothing stored" is NOT proven - callers must not persist over an
  // empty seed until a trusted read hydrates them (services/favorites.ts).
  preFailures?: (key: string) => boolean;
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
    preFailures: (key: string) => failedKeys.has(key),
  };
}