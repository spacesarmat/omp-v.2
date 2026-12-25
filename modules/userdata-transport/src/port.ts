/**
 * HTTP port for the user-data transport (design §3): the injected
 * transport primitive, following the TMDB `TmdbTransport` precedent —
 * the client knows nothing about XHR/fetch.
 *
 * Chromium 53 baseline (Tizen 4+/webOS 4+): adapters must work with
 * XHR + Promise only (no fetch, no async/await).
 */

export interface HttpPortRequest {
  // DELETE added for QR device-token self-revocation (CodeRabbit PR #79:
  // DELETE /v1/devices/{deviceId}); XHR passes the method through, so no
  // adapter change is needed for Chromium 53.
  method: 'GET' | 'POST' | 'DELETE';
  /** Path with query, e.g. '/v1/sync/pull?cursor=0&limit=200&generation=3'. */
  path: string;
  /** JSON-serializable body object (adapters serialize it); absent for GET. */
  body?: unknown;
  headers?: Record<string, string>;
}

export interface HttpPortResponse {
  status: number;
  /** Raw body text ('' for empty bodies). */
  bodyText: string;
  /** Response headers; keys normalized to lower case by adapters. */
  headers: Record<string, string>;
}

export interface HttpPort {
  request(req: HttpPortRequest): Promise<HttpPortResponse>;
}