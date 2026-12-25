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
  // Token kind (Greptile PR #79): a QR-paired session carries a DEVICE
  // token (ADR-031 authority), not an email-login session token. The
  // session-only routes (POST /v1/devices/register) reject device tokens
  // with 403, so backend.performRegistration skips registration for
  // tokenKind === 'device' - the device row already exists (created by
  // approve). Optional and unvalidated: the store persists the whole
  // object, so the field survives the JSON round-trip; absent = a plain
  // email-login session.
  tokenKind?: 'session' | 'device';
  // Server-assigned devices.id of the QR-approved device (CodeRabbit PR
  // #79): the self-revocation target for device-token sign-out
  // (DELETE /v1/devices/{deviceId}) and the sync identity the TV runs
  // under. Absent for email sessions and for device sessions paired
  // before this field existed.
  deviceId?: string;
}

export const SESSION_STORAGE_KEY = 'omp.session.v1';

export interface SessionStore {
  get(): Session | null;
  set(session: Session): void;
  // Returns true when the session is cleared in storage (or no storage:
  // in-memory only). Returns false when the persisted write did not stick
  // (throwing setItem / quota-exceeded) — the caller should surface it
  // instead of silently showing "logged out" while the token remains.
  clear(): boolean;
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
    clear(): boolean {
      state = null;
      if (!storage) {
        // No persistent storage: in-memory clear is sufficient for this
        // session; nothing can leak to disk.
        emit();
        return true;
      }
      // StorageLike has no removeItem in the shared type (settings.ts);
      // an empty value is treated as "no session" by readPersistedSession.
      // Verify the write stuck: a throwing setItem or a read-back that still
      // contains data means the logout did not persist (shared-TV hazard).
      try {
        storage.setItem(key, '');
      } catch (error) {
        void error;
        emit();
        return false;
      }
      let remaining: string | null;
      try {
        remaining = storage.getItem(key);
      } catch (error) {
        void error;
        emit();
        return false;
      }
      const cleared = remaining === null || remaining === '';
      emit();
      return cleared;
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
