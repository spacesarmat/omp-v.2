// Session store tests (app-wiring spec Task 2).
import { describe, expect, it } from 'vitest';
import type { StorageLike } from '../settings/settings';
import { createSessionStore, SESSION_STORAGE_KEY } from './sessionStore';

class FakeStorage implements StorageLike {
  data: Map<string, string>;
  throwsGet: boolean;
  throwsSet: boolean;
  constructor(throwsGet = false, throwsSet = throwsGet) {
    this.data = new Map<string, string>();
    this.throwsGet = throwsGet;
    this.throwsSet = throwsSet;
  }
  getItem(key: string): string | null {
    if (this.throwsGet) {
      throw new Error('storage read boom');
    }
    return this.data.get(key) ?? null;
  }
  setItem(key: string, value: string): void {
    if (this.throwsSet) {
      throw new Error('storage write boom');
    }
    this.data.set(key, value);
  }
}

function makeStorage(throwsGet = false, throwsSet = throwsGet): FakeStorage {
  return new FakeStorage(throwsGet, throwsSet);
}

describe('createSessionStore', () => {
  it('stores and reads a session back', () => {
    const storage = makeStorage();
    const store = createSessionStore({ storage });
    store.set({ token: 't1', accountId: 'a1' });
    expect(store.get()).toEqual({ token: 't1', accountId: 'a1' });
  });

  it('clear removes the session in memory and in storage', () => {
    const storage = makeStorage();
    const store = createSessionStore({ storage });
    store.set({ token: 't1', accountId: 'a1' });
    expect(store.clear()).toBe(true);
    expect(store.get()).toBeNull();
    expect(storage.data.get(SESSION_STORAGE_KEY)).toBe('');
  });

  it('clear without storage returns true (in-memory only)', () => {
    const store = createSessionStore();
    store.set({ token: 't1', accountId: 'a1' });
    expect(store.clear()).toBe(true);
    expect(store.get()).toBeNull();
  });

  it('clear with throwing setItem returns false, session gone in memory only', () => {
    const storage = makeStorage(false, true);
    const store = createSessionStore({ storage });
    store.set({ token: 't1', accountId: 'a1' });
    expect(store.clear()).toBe(false);
    expect(store.get()).toBeNull();
    // setItem threw, so nothing was persisted (data map untouched).
    expect(storage.data.get(SESSION_STORAGE_KEY)).toBeUndefined();
  });

  it('clear with throwing getItem returns false (read-back failure)', () => {
    const storage = makeStorage(true, false);
    const store = createSessionStore({ storage });
    store.set({ token: 't1', accountId: 'a1' });
    // write succeeds, read throws -> clear returns false instead of throwing
    expect(store.clear()).toBe(false);
    expect(store.get()).toBeNull();
  });

  it('persists across stores on the same storage', () => {
    const storage = makeStorage();
    createSessionStore({ storage }).set({ token: 't1', accountId: 'a1' });
    expect(createSessionStore({ storage }).get()).toEqual({
      token: 't1',
      accountId: 'a1',
    });
  });

  it('corrupted JSON -> no session, no throw', () => {
    const storage = makeStorage();
    storage.data.set(SESSION_STORAGE_KEY, '{');
    expect(createSessionStore({ storage }).get()).toBeNull();
  });

  it('non-object payload -> no session', () => {
    const storage = makeStorage();
    storage.data.set(SESSION_STORAGE_KEY, '[]');
    expect(createSessionStore({ storage }).get()).toBeNull();
  });

  it('incomplete payload -> no session', () => {
    const storage = makeStorage();
    storage.data.set(SESSION_STORAGE_KEY, '{"token":"t"}');
    expect(createSessionStore({ storage }).get()).toBeNull();
  });

  it('non-string / empty fields -> no session', () => {
    const storage = makeStorage();
    storage.data.set(SESSION_STORAGE_KEY, JSON.stringify({ token: '', accountId: 'a1' }));
    expect(createSessionStore({ storage }).get()).toBeNull();
    storage.data.set(
      SESSION_STORAGE_KEY,
      JSON.stringify({ token: 't1', accountId: 123 }),
    );
    expect(createSessionStore({ storage }).get()).toBeNull();
  });

  it('set with invalid session keeps get() null', () => {
    const storage = makeStorage();
    const store = createSessionStore({ storage });
    store.set(null as unknown as { token: string; accountId: string });
    expect(store.get()).toBeNull();
  });

  it('storage setItem throwing -> no throw, session kept in memory only (settings.ts pattern)', () => {
    const storage = makeStorage(true);
    const store = createSessionStore({ storage });
    expect(() => store.set({ token: 't1', accountId: 'a1' })).not.toThrow();
    // Persistence failed, but in-memory state still works (settings.ts precedent).
    expect(store.get()).toEqual({ token: 't1', accountId: 'a1' });
  });

  it('createBrowserStorage falls back to null without localStorage', async () => {
    const mod = await import('./sessionStore');
    const original = globalThis.localStorage;
    try {
      // @ts-expect-error testing unavailability guard
      globalThis.localStorage = undefined;
      expect(mod.createBrowserStorage()).toBeNull();
    } finally {
      globalThis.localStorage = original;
    }
  });
});
