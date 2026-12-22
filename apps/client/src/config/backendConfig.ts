// Backend config (app-wiring spec Task 4). Persistent base-URL for the
// backend under omp.config.v1; empty string means same-origin.
// Fail-safe read (corrupted JSON -> default), strict write validation.
//
// Chromium 53 baseline: no optional chaining, no nullish coalescing, no
// object spread; Object.assign instead.

import type { StorageLike } from '../settings/settings';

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

function isValidBaseUrl(value: unknown): value is string {
  return (
    typeof value === 'string' &&
    value.length <= BACKEND_CONFIG_VALUE_MAX_LEN &&
    BACKEND_URL_RE.test(value)
  );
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
      return { baseUrl: (parsed as { baseUrl: string }).baseUrl };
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
      state = { baseUrl: accepted };
      if (storage) {
        try {
          storage.setItem(key, JSON.stringify(state));
        } catch (error) {
          void error;
        }
      }
      return true;
    },
  };
}
