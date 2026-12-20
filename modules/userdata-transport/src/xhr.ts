/**
 * XHR port adapter (design §7): Promise-wrapped XMLHttpRequest for the
 * Chromium 53 baseline (Tizen 4+/webOS 4+). No fetch, no async/await.
 * Dumb port: non-2xx resolves as-is — error mapping is the client's job.
 */
import type { HttpPort, HttpPortRequest, HttpPortResponse } from './port.js';

export interface XhrPortOptions {
  /** Milliseconds; 0/absent = no timeout. */
  timeoutMs?: number;
  /** Injection for tests (defaults to globalThis.XMLHttpRequest). */
  factory?: () => XMLHttpRequest;
}

/**
 * Parse raw getAllResponseHeaders() output ("Key: Value\r\n..." lines):
 * lower-case keys, last duplicate wins, blank/malformed lines skipped.
 */
function parseHeaders(raw: string): Record<string, string> {
  const headers: Record<string, string> = {};
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    if (line === '') {
      continue;
    }
    const sep = line.indexOf(':');
    if (sep < 0) {
      continue;
    }
    const key = line.slice(0, sep).trim().toLowerCase();
    if (key === '') {
      continue;
    }
    headers[key] = line.slice(sep + 1).trim();
  }
  return headers;
}

/** True when the caller already provided a Content-Type header (any case). */
function hasContentType(headers: Record<string, string> | undefined): boolean {
  if (headers === undefined) {
    return false;
  }
  return Object.keys(headers).some((name) => name.toLowerCase() === 'content-type');
}

/** Create an HttpPort backed by XMLHttpRequest (Chromium 53 compatible). */
export function createXhrPort(options?: XhrPortOptions): HttpPort {
  const factory = options?.factory ?? (() => new XMLHttpRequest());
  const timeoutMs = options?.timeoutMs ?? 0;

  return {
    request(req: HttpPortRequest): Promise<HttpPortResponse> {
      return new Promise<HttpPortResponse>((resolve, reject) => {
        const xhr = factory();
        xhr.open(req.method, req.path);
        xhr.responseType = 'text';
        if (timeoutMs > 0) {
          xhr.timeout = timeoutMs;
        }
        if (req.body !== undefined && !hasContentType(req.headers)) {
          xhr.setRequestHeader('Content-Type', 'application/json');
        }
        if (req.headers !== undefined) {
          const names = Object.keys(req.headers);
          for (const name of names) {
            xhr.setRequestHeader(name, req.headers[name] ?? '');
          }
        }
        xhr.onload = () => {
          resolve({
            status: xhr.status,
            bodyText: xhr.responseText,
            headers: parseHeaders(xhr.getAllResponseHeaders()),
          });
        };
        xhr.onerror = () => reject(new Error('xhr: network error'));
        xhr.ontimeout = () => reject(new Error('xhr: timeout'));
        xhr.onabort = () => reject(new Error('xhr: aborted'));
        if (req.body !== undefined) {
          xhr.send(JSON.stringify(req.body));
        } else {
          xhr.send();
        }
      });
    },
  };
}