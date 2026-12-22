// Session store (app-wiring spec Task 2). Fail-safe persistent auth session
// in localStorage under omp.session.v1. Mirrors the settings.ts pattern:
// injected StorageLike, untrusted persisted state degrades to defaults
// without throwing (private-mode WebViews, corrupted keys).
//
// Chromium 53 baseline: no optional chaining, no nullish coalescing, no
// object spread; Object.assign instead (repo rule, settings.ts precedent).

import type { StorageLike } from '../settings/settings';

export interface Session {
  token: string;
  accountId: string;
}

export const SESSION_STORAGE_KEY = 'omp.session.v1';

export interface SessionStore {
  get(): Session | null;
  set(session: Session): void;
  clear(): void;
  subscribe(listener: (state: Session | null) => void): () => void;
}

export interface CreateSessionStoreOptions {
  storage?: StorageLike;
  key?: string;
}

function isSession(value: unknown): value is Session {
  return (
    typeof value === 'object' &&
    value !== null &&
    typeof (value as Session).token === 'string' &&
    (value as Session).token !== '' &&
    typeof (value as Session).accountId === 'string' &&
    (value as Session).accountId !== ''
  );
}

function readPersistedSession(
  storage: StorageLike,
  key: string,
): Session | null {
  let raw: string | null;
  try {
    raw = storage.getItem(key);
  } catch (error) {
    void error;
    return null;
  }
  if (raw === null || raw === '') {
    return null;
  }
  try {
    const parsed: unknown = JSON.parse(raw);
    if (isSession(parsed)) {
      return parsed;
    }
  } catch (error) {
    void error;
  }
  return null;
}

export function createSessionStore(
  opts?: CreateSessionStoreOptions,
): SessionStore {
  const storage = opts && opts.storage ? opts.storage : null;
  const key = (opts && opts.key) || SESSION_STORAGE_KEY;
  let state: Session | null = storage
    ? readPersistedSession(storage, key)
    : null;
  const listeners: Array<(state: Session | null) => void> = [];

  function emit(): void {
    for (let i = 0; i < listeners.length; i += 1) {
      const listener = listeners[i];
      if (listener) {
        listener(state);
      }
    }
  }

  return {
    get() {
      return state;
    },
    set(session: Session) {
      if (!isSession(session)) {
        return;
      }
      state = session;
      if (storage) {
        try {
          storage.setItem(key, JSON.stringify(session));
        } catch (error) {
          void error;
        }
      }
      emit();
    },
    clear() {
      state = null;
      if (storage) {
        // StorageLike has no removeItem in the shared type (settings.ts);
        // an empty value is treated as "no session" by readPersistedSession.
        try {
          storage.setItem(key, '');
        } catch (error) {
          void error;
        }
      }
      emit();
    },
    subscribe(listener: (state: Session | null) => void): () => void {
      listeners.push(listener);
      let removed = false;
      return () => {
        if (removed) {
          return;
        }
        removed = true;
        const index = listeners.indexOf(listener);
        if (index !== -1) {
          listeners.splice(index, 1);
        }
      };
    },
  };
}

// Browser wrapper: mirrors createBrowserSettingsStore (settings.ts:166-182)
// — the typeof guard lives INSIDE the try because restricted WebViews throw
// when evaluating the localStorage getter itself.
export function createBrowserStorage(): StorageLike | null {
  try {
    if (typeof localStorage === 'undefined') {
      return null;
    }
    return localStorage as StorageLike;
  } catch (error) {
    void error;
    return null;
  }
}
