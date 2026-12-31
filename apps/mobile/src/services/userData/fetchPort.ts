// Mobile HttpPort over fetch for @omp/userdata-transport (WP4).
// Dumb port: non-2xx resolves as-is (the transport maps error codes). The
// base URL is read per request from the caller's auth client, so changing
// the backend address takes effect without rebuilding the transport.

import type {
  HttpPort,
  HttpPortRequest,
  HttpPortResponse,
} from '@omp/userdata-transport';

export const DEFAULT_TIMEOUT_MS = 15_000;

export interface CreateFetchPortOptions {
  /** Injectable fetch for tests; defaults to globalThis.fetch. */
  fetchFn?: typeof fetch;
  /** Request timeout in milliseconds; default DEFAULT_TIMEOUT_MS. */
  timeoutMs?: number;
  /** Current backend base URL ('' or null = no backend configured). */
  getBaseUrl?: () => string | null;
  /**
   * CodeRabbit PR #106: current session token. When set, a request whose
   * Authorization header still carries a different (old) token is rejected
   * before fetch. The check reads the current token and base URL in the same
   * synchronous turn, so a token resolved just before a backend URL change
   * cannot travel to the new URL with old outbox data.
   */
  getToken?: () => string | null;
}

function toHeaders(res: Response): Record<string, string> {
  const headers: Record<string, string> = {};
  res.headers.forEach((value, key) => {
    headers[key.toLowerCase()] = value;
  });
  return headers;
}

export function createFetchPort(
  options: CreateFetchPortOptions = {},
): HttpPort {
  const fetchFn = options.fetchFn ?? (globalThis.fetch as typeof fetch);
  const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
  const getBaseUrl = options.getBaseUrl ?? (() => '');

  return {
    async request(req: HttpPortRequest): Promise<HttpPortResponse> {
      const base = getBaseUrl();
      if (base === null) {
        throw new Error('userdata fetch port: no backend base URL');
      }
      if (options.getToken !== undefined && req.headers !== undefined) {
        let authHeader: string | undefined;
        for (const key of Object.keys(req.headers)) {
          if (key.toLowerCase() === 'authorization') {
            authHeader = req.headers[key];
          }
        }
        if (authHeader !== undefined) {
          const liveToken = options.getToken();
          if (
            liveToken === null ||
            liveToken === '' ||
            authHeader !== 'Bearer ' + liveToken
          ) {
            throw new Error('userdata fetch port: session token changed');
          }
        }
      }
      const controller =
        typeof AbortController !== 'undefined' ? new AbortController() : undefined;
      const timer =
        controller !== undefined && timeoutMs > 0
          ? setTimeout(() => controller.abort(), timeoutMs)
          : undefined;
      try {
        const res = await fetchFn(base + req.path, {
          method: req.method,
          headers: req.headers,
          body: req.body === undefined ? undefined : JSON.stringify(req.body),
          signal: controller?.signal,
        });
        const bodyText = await res.text();
        return {
          status: res.status,
          bodyText,
          headers: toHeaders(res),
        };
      } finally {
        if (timer !== undefined) clearTimeout(timer);
      }
    },
  };
}
