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
// on loopback or on private-LAN (RFC1918) hosts — the self-hosted omp-server
// runs on the user's home network and the TV (a first-class packaged
// platform) cannot point at loopback; LAN is not an "external connection"
// per ADR-032. Public hosts and bare hostnames stay https-only / rejected:
// a hostname (e.g. "mypc") must not pass as private based on DNS guessing.
// https:// is accepted on any host.
const LOOPBACK_HOSTS: string[] = ['localhost', '127.0.0.1', '::1', '[::1]'];

// Strict dotted-quad IPv4: exactly 4 decimal octets, each 0..255, no leading
// zeros (avoids browser-dependent URL normalization divergence), digits only.
function isPrivateLanHost(host: string): boolean {
  const parts = host.split('.');
  if (parts.length !== 4) {
    return false;
  }
  const octets: number[] = [];
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (part === undefined || part.length === 0 || part.length > 3) {
      return false;
    }
    for (let c = 0; c < part.length; c += 1) {
      const ch = part.charAt(c);
      if (ch < '0' || ch > '9') {
        return false;
      }
    }
    if (part.length > 1 && part.charAt(0) === '0') {
      return false;
    }
    const value = Number(part);
    if (value > 255) {
      return false;
    }
    octets.push(value);
  }
  const a = octets[0];
  const b = octets[1];
  if (a === 10) {
    return true;
  }
  if (a === 192 && b === 168) {
    return true;
  }
  if (a === 172 && b !== undefined && b >= 16 && b <= 31) {
    return true;
  }
  return false;
}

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
  // Userinfo (`@`) authority confusion and `\` authority tricks: WHATWG
  // resolves the REAL host after the LAST `@`, so `http://192.168.1.1:8080@
  // evil.com` would validate as "private" but send the Bearer session to a
  // public/hostnamed target in plaintext. Base URLs never legitimately
  // carry userinfo (final-review Critical; Greptile PR #77 P2).
  if (value.indexOf('@') !== -1 || value.indexOf('\\') !== -1) {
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
  // ADR-032: plaintext http is loopback-only PLUS RFC1918 private LAN
  // (the self-hosted backend's home network). TorrServer keeps its own,
  // narrower credentials rule — the two are intentionally different now.
  return isLoopbackHost(host) || isPrivateLanHost(host);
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

