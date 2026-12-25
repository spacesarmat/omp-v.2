// TMDB API key resolution for the mobile app (spec 2026-12-25, option A:
// owner-entered device key; built-in key is a future build-config injection).
// The key never enters logs or the cache key (client.ts invariant).
import AsyncStorage from '@react-native-async-storage/async-storage';

export const TMDB_KEY_STORAGE_KEY = 'omp.tmdb.key.v1';
// Same cap as apps/client/src/settings/settings.ts (TMDB_KEY_MAX_LEN).
const TMDB_KEY_MAX_LEN = 1024;

// Built-in key lives in the gitignored tmdb-key.local.ts (test-build-only,
// owner 2026-12-25: must not leak into the repo); fresh clones get undefined
// from tmdb-key.local.example.ts copied over, so storage stays the source.
import { EMBEDDED_KEY } from './tmdb-key.local';

export { EMBEDDED_KEY };

export async function resolveTmdbKey(): Promise<string | undefined> {
  if (EMBEDDED_KEY !== undefined && EMBEDDED_KEY.trim() !== '') {
    return EMBEDDED_KEY.trim();
  }
  const stored = (await AsyncStorage.getItem(TMDB_KEY_STORAGE_KEY))?.trim() ?? '';
  return stored === '' ? undefined : stored;
}

// Returns false for empty (removes the stored key) or over-cap input.
export async function saveTmdbKey(key: string): Promise<boolean> {
  const trimmed = key.trim();
  if (trimmed === '') {
    await AsyncStorage.removeItem(TMDB_KEY_STORAGE_KEY);
    return false;
  }
  if (trimmed.length > TMDB_KEY_MAX_LEN) {
    return false;
  }
  await AsyncStorage.setItem(TMDB_KEY_STORAGE_KEY, trimmed);
  return true;
}