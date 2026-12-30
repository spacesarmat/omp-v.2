// RN fetch transport for the shared tmdb client (createXhrTransport is the
// Chromium-53 web variant). Same error contract: network failures reject
// with 'tmdb:network' so client-side handling is identical.
import type { TmdbGetResult, TmdbTransport } from '../../../client/src/tmdb/client';

export function createFetchTransport(): TmdbTransport {
  return {
    async get(url: string, headers: Record<string, string>): Promise<TmdbGetResult> {
      let response: Response;
      let body: string;
      try {
        response = await fetch(url, { headers });
        // A connection drop after headers makes response.text() fail too;
        // that is a network failure and must hit the offline cache fallback
        // (Greptile PR #95).
        body = await response.text();
      } catch (error) {
        void error;
        throw new Error('tmdb:network');
      }
      return { status: response.status, body };
    },
  };
}