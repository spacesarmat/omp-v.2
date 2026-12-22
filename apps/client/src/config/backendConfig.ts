// Backend config (app-wiring spec Task 4). Persistent base-URL for the
// backend under omp.config.v1; empty string means same-origin.
// Fail-safe read (corrupted JSON -> default), strict write validation.
//
// Chromium 53 baseline: no optional chaining, no nullish coalescing, no
// object spread; Object.assign instead.

import type { StorageLike } from '../settings/settings';
import type { HttpPort, HttpPortRequest, HttpPortResponse } from '@omp/userdata-transport';

export const BACKEND_CONFIG_STORAGE_KEY = 'omp.config.v1';
export const BACKEND_CONFIG_VALUE_MAX_LEN = 2048;

export interface BackendConfig {
  get(): { baseUrl: string };
  // Returns true when the value was accepted and persisted; false when the
  // value is invalid and the stored state is left untouched.
  setBaseUrl(url: string): boolean;
}

export interface CreateBackendConfigOptions {
  storage?: StorageLike;
  key?: string;
}

const BACKEND_URL_RE = /^https?:\/\/[^\s]+$/;

// http:// credentials travel in cleartext, so plain http is only accepted
// on loopback (LAN TV backend over http is the expected dev setup; matches
// the TorrServer transport rule that http credentials are loopback-only).
// https:// is accepted on any host.
const LOOPBACK_HOSTS: string[] = ['localhost', '127.0.0.1', '::1', '[::1]'];

function extractHost(value: string): string | undefined {
  const schemeSep = value.indexOf('://');
  if (schemeSep < 0) {
    return undefined;
  }
  const rest = value.slice(schemeSep + 3);
  let end = rest.length;
  // IPv6 literal in brackets: [::1]:port — the port colon comes after ']'.
  if (rest.startsWith('[')) {
    const bracketEnd = rest.indexOf(']');
    if (bracketEnd !== -1) {
      end = bracketEnd + 1;
    }
  } else {
    const colon = rest.indexOf(':');
    if (colon !== -1 && colon < end) {
      end = colon;
    }
  }
  const slash = rest.indexOf('/');
  if (slash !== -1 && slash < end) {
    end = slash;
  }
  const host = rest.slice(0, end);
  return host === '' ? undefined : host;
}

function isLoopbackHost(host: string): boolean {
  for (let i = 0; i < LOOPBACK_HOSTS.length; i += 1) {
    if (host === LOOPBACK_HOSTS[i]) {
      return true;
    }
  }
  return false;
}

function isValidBaseUrl(value: unknown): value is string {
  if (typeof value !== 'string' || value.length > BACKEND_CONFIG_VALUE_MAX_LEN) {
    return false;
  }
  // Query strings and fragments would swallow the /v1/... path that requests
  // append — reject them at save time (Greptile P2).
  if (value.indexOf('?') !== -1 || value.indexOf('#') !== -1) {
    return false;
  }
  if (!BACKEND_URL_RE.test(value)) {
    return false;
  }
  const host = extractHost(value);
  if (host === undefined) {
    return false;
  }
  if (value.indexOf('https://') === 0) {
    return true;
  }
  return isLoopbackHost(host);
}

function readPersistedBaseUrl(
  storage: StorageLike,
  key: string,
): { baseUrl: string } {
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch (error) {
    void error;
    return { baseUrl: '' };
  }
  if (raw === null || raw === '') {
    return { baseUrl: '' };
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (
      typeof parsed === 'object' &&
      parsed !== null &&
      typeof (parsed as { baseUrl?: unknown }).baseUrl === 'string'
    ) {
      const saved = (parsed as { baseUrl: string }).baseUrl;
      // Apply the same validation to saved values (Greptile P2).
      if (isValidBaseUrl(saved)) {
        return { baseUrl: saved };
      }
    }
  } catch (error) {
    void error;
  }
  return { baseUrl: '' };
}

export function createBackendConfig(
  opts?: CreateBackendConfigOptions,
): BackendConfig {
  const storage = opts && opts.storage ? opts.storage : null;
  const key = (opts && opts.key) || BACKEND_CONFIG_STORAGE_KEY;
  let state: { baseUrl: string } = { baseUrl: '' };
  if (storage) {
    state = readPersistedBaseUrl(storage, key);
  }

  return {
    get() {
      return state;
    },
    setBaseUrl(url: string) {
      const trimmed = url.trim();
      let accepted: string;
      if (trimmed === '') {
        accepted = '';
      } else if (isValidBaseUrl(trimmed)) {
        accepted = trimmed.replace(/\/$/, '');
      } else {
        return false;
      }
      if (storage) {
        try {
          storage.setItem(key, JSON.stringify({ baseUrl: accepted }));
          state = { baseUrl: accepted };
        } catch (error) {
          void error;
          // Persistence failed: in-memory state unchanged, report failure.
          return false;
        }
      } else {
        state = { baseUrl: accepted };
      }
      return true;
    },
  };
}

/**
 * Wraps an HttpPort so every request path is prefixed with `baseUrl`.
 * Used so that auth requests (which createUserDataTransport does not
 * prefix itself) also reach the configured backend. When baseUrl is ''
 * (same-origin) the port is returned unchanged.
 */
export function createPrefixedPort(
  baseUrl: string,
  port: HttpPort,
): HttpPort {
  if (baseUrl === '') {
    return port;
  }
  return {
    request(req: HttpPortRequest): Promise<HttpPortResponse> {
      return port.request({
        method: req.method,
        path: baseUrl + req.path,
        body: req.body,
        headers: req.headers,
      });
    },
  };
}

