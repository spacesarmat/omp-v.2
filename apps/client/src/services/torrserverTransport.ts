// XHR-based HttpTransport for TorrServer candidate probing (ADR-033
// discovery settings slice, plan task 2). Wraps the module's HttpTransport
// contract (modules/torrserver/src/transport.ts) so HttpCandidateProber can
// run unauthenticated GET /echo probes from the TV/web runtime.
//
// Security: NEVER attaches credentials - probes carry no Authorization (the
// user's explicit selection attaches credentials later, via SecureTransport).
// Network failures reject; the prober classifies them.
//
// Chromium 53 baseline: no optional chaining, no nullish coalescing, no
// async/await (repo rule).

import { DEFAULT_PROBE_TIMEOUT_MS, type HttpTransport, type TransportRequest, type TransportResponse } from '@omp/torrserver';

export interface TorrServerHttpTransportOptions {
  /** Per-request deadline; default DEFAULT_PROBE_TIMEOUT_MS (3000). */
  timeoutMs?: number;
  /** Test seam: fake XMLHttpRequest factory. */
  xhrFactory?: () => XMLHttpRequest;
}

function parseHeaders(raw: string): Record<string, string> {
  const headers: Record<string, string> = {};
  const lines = raw.split('\n');
  for (const line of lines) {
    const trimmed = line.trim();
    if (trimmed === '') continue;
    const separator = trimmed.indexOf(':');
    if (separator === -1) continue;
    const name = trimmed.slice(0, separator).trim().toLowerCase();
    headers[name] = trimmed.slice(separator + 1).trim();
  }
  return headers;
}

export function createTorrServerHttpTransport(
  options: TorrServerHttpTransportOptions,
): HttpTransport {
  const timeoutMs =
    options.timeoutMs === undefined ? DEFAULT_PROBE_TIMEOUT_MS : options.timeoutMs;
  const factory =
    options.xhrFactory === undefined ? () => new XMLHttpRequest() : options.xhrFactory;

  return {
    request(req: TransportRequest): Promise<TransportResponse> {
      return new Promise<TransportResponse>((resolve, reject) => {
        const xhr = factory();
        xhr.open(req.method, req.url);
        xhr.timeout = timeoutMs;
        const headers = req.headers;
        if (headers !== undefined) {
          const names = Object.keys(headers);
          for (const name of names) {
            if (name.toLowerCase() === 'authorization') continue; // never creds
            const value = headers[name];
            if (value === undefined) continue;
            xhr.setRequestHeader(name, value);
          }
        }
        xhr.onload = () => {
          resolve({
            status: xhr.status,
            headers: parseHeaders(xhr.getAllResponseHeaders()),
            body: xhr.responseText,
          });
        };
        xhr.onerror = () => {
          reject(new Error('torrserver transport: network error'));
        };
        xhr.ontimeout = () => {
          reject(new Error('torrserver transport: timeout'));
        };
        try {
          xhr.send(req.body);
        } catch (error) {
          reject(error instanceof Error ? error : new Error('torrserver transport: send failed'));
        }
      });
    },
  };
}