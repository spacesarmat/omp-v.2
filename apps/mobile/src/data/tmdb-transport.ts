// RN fetch transport for the shared tmdb client (createXhrTransport is the
// Chromium-53 web variant). Same error contract: network failures reject
// with 'tmdb:network' so client-side handling is identical.
import type { TmdbGetResult, TmdbTransport } from '../../../client/src/tmdb/client';

export function createFetchTransport(): TmdbTransport {
  return {
    async get(url: string, headers: Record<string, string>): Promise<TmdbGetResult> {
      let response: Response;
      try {
        response = await fetch(url, { headers });
      } catch (error) {
        void error;
        throw new Error('tmdb:network');
      }
      const body = await response.text();
      return { status: response.status, body };
    },
  };
}