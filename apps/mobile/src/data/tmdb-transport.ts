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
      // A known HTTP error does not need a readable body: the client decides
      // by status, and a failed body read must not turn 401/404 into a network
      // fallback over stale cache (CodeRabbit PR #95).
      if (response.status !== 200) {
        return { status: response.status, body: '' };
      }
      let body: string;
      try {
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