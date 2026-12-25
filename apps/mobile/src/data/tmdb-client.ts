// Mobile tmdb client factory: shared core (apps/client/src/tmdb/client.ts,
// reused per docs/architecture/react-native-migration-audit.md) wired to RN
// adapters — fetch transport, AsyncStorage-backed sync cache storage.
import { createTmdbClient } from '../../../client/src/tmdb/client';
import type { TmdbClient } from '../../../client/src/tmdb/client';
import { loadTmdbCacheStorage } from './tmdb-cache-storage';
import { createFetchTransport } from './tmdb-transport';

export async function createMobileTmdbClient(apiKey: string): Promise<TmdbClient> {
  const storage = await loadTmdbCacheStorage();
  return createTmdbClient({
    getApiKey: () => apiKey,
    language: () => 'ru',
    storage,
    transport: createFetchTransport(),
  });
}