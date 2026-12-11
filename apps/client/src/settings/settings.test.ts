// Settings store tests (app shell plan Task 2). The core is pure and takes
// an injected StorageLike, so no DOM/localStorage is needed here (owner
// decision: no new test dependencies). The browser wrapper in settings.ts
// is a thin adapter over the same core.

import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  createBrowserSettingsStore,
  createSettingsStore,
} from './settings';

function fakeStorage(initial?: Record<string, string>) {
  const data: Record<string, string> = Object.assign({}, initial || {});
  return {
    data,
    getItem(key: string) {
      const value = data[key];
      return value === undefined ? null : value;
    },
    setItem(key: string, value: string) {
      data[key] = value;
    },
  };
}

describe('createSettingsStore', () => {
  it('defaults to Russian when nothing is persisted', () => {
    const store = createSettingsStore();
    expect(store.get()).toEqual({ language: 'ru', tmdbApiKey: '' });
  });

  it('set updates state and notifies subscribers', () => {
    const store = createSettingsStore();
    const seen: string[] = [];
    store.subscribe((state) => seen.push(JSON.stringify(state)));
    store.set({ language: 'en' });
    expect(store.get().language).toBe('en');
    expect(seen).toHaveLength(1);
  });

  it('set with an unchanged value does not notify', () => {
    const store = createSettingsStore();
    const fn = vi.fn();
    store.subscribe(fn);
    store.set({ language: 'ru' });
    expect(fn).not.toHaveBeenCalled();
    store.set({ language: 'en' });
    expect(fn).toHaveBeenCalledTimes(1);
    store.set({ language: 'en' });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('notifies every subscriber once and stops after unsubscribe', () => {
    const store = createSettingsStore();
    const a = vi.fn();
    const b = vi.fn();
    const unsubscribe = store.subscribe(a);
    store.subscribe(b);
    store.set({ language: 'en' });
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(1);
    unsubscribe();
    store.set({ language: 'ru' });
    expect(a).toHaveBeenCalledTimes(1);
    expect(b).toHaveBeenCalledTimes(2);
  });

  it('corrupt JSON in storage falls back to defaults without throwing', () => {
    const storage = fakeStorage({ 'omp.settings.v1': '{not json' });
    const store = createSettingsStore({ storage });
    expect(store.get()).toEqual({ language: 'ru', tmdbApiKey: '' });
  });

  it('invalid persisted language falls back to the default', () => {
    const storage = fakeStorage({ 'omp.settings.v1': '{"language":"de"}' });
    const store = createSettingsStore({ storage });
    expect(store.get().language).toBe('ru');
  });

  it('persists changes and reads them back on creation', () => {
    const storage = fakeStorage();
    createSettingsStore({ storage }).set({ language: 'en' });
    expect(storage.data['omp.settings.v1']).toBe(
      '{"language":"en","tmdbApiKey":""}',
    );
    expect(createSettingsStore({ storage }).get().language).toBe('en');
  });

  it('does not rewrite storage when the value is unchanged', () => {
    // Review finding (app shell): a no-op set must not touch localStorage.
    const storage = fakeStorage();
    let writes = 0;
    const counting = {
      getItem(key: string) {
        return storage.getItem(key);
      },
      setItem(key: string, value: string) {
        writes += 1;
        storage.setItem(key, value);
      },
    };
    const store = createSettingsStore({ storage: counting });
    store.set({ language: 'ru' });
    expect(writes).toBe(0);
    store.set({ language: 'en' });
    expect(writes).toBe(1);
    store.set({ language: 'en' });
    expect(writes).toBe(1);
  });

  it('a throwing storage never breaks the store', () => {
    const throwing = {
      getItem() {
        throw new Error('storage unavailable');
      },
      setItem() {
        throw new Error('storage unavailable');
      },
    };
    const store = createSettingsStore({ storage: throwing });
    expect(store.get()).toEqual({ language: 'ru', tmdbApiKey: '' });
    store.set({ language: 'en' });
    expect(store.get().language).toBe('en');
  });

  it('initial option overrides defaults but not valid storage', () => {
    const withInitial = createSettingsStore({ initial: { language: 'en' } });
    expect(withInitial.get().language).toBe('en');
    const storage = fakeStorage({ 'omp.settings.v1': '{"language":"en"}' });
    const both = createSettingsStore({
      storage,
      initial: { language: 'ru' },
    });
    expect(both.get().language).toBe('en');
  });
});

// Browser wrapper tests (CodeRabbit finding on PR #14). The localStorage
// global getter itself can throw SecurityError in restricted WebViews
// (sandboxed iframes, locked-down TV/WebView policies) - not just getItem /
// setItem. `typeof localStorage` evaluates that getter, so the availability
// guard must live inside the try or the throw aborts the caller before the
// memory fallback runs. These cases pin all three paths.
describe('createBrowserSettingsStore', () => {
  const originalDescriptor = Reflect.getOwnPropertyDescriptor(
    globalThis,
    'localStorage',
  );

  afterEach(() => {
    Reflect.deleteProperty(globalThis, 'localStorage');
    if (originalDescriptor !== undefined) {
      Object.defineProperty(globalThis, 'localStorage', originalDescriptor);
    }
  });

  it('returns null when localStorage is absent (non-browser context)', () => {
    Reflect.deleteProperty(globalThis, 'localStorage');
    expect(createBrowserSettingsStore()).toBeNull();
  });

  it('returns null when the localStorage getter throws (restricted WebView)', () => {
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        throw new DOMException('denied', 'SecurityError');
      },
    });
    // Must not throw: the guard is inside the try, so the SecurityError is
    // caught and the memory fallback (null) is returned.
    expect(createBrowserSettingsStore()).toBeNull();
  });

  it('returns a working store that persists when localStorage is readable', () => {
    const storage = fakeStorage();
    Object.defineProperty(globalThis, 'localStorage', {
      configurable: true,
      get() {
        return storage;
      },
    });
    const store = createBrowserSettingsStore();
    expect(store).not.toBeNull();
    // Narrow without optional chaining: the repo keeps ES2020 optional
    // chaining and nullish coalescing out of apps/client/src (Chromium 53
    // baseline). Tests are not shipped, but the source-wide grep invariant
    // stays at zero.
    if (store === null) {
      throw new Error('unreachable: store must exist when storage works');
    }
    store.set({ language: 'en' });
    expect(store.get().language).toBe('en');
    expect(storage.data['omp.settings.v1']).toBe(
      '{"language":"en","tmdbApiKey":""}',
    );
  });
});

// tmdbApiKey (mechanics TZ 2.1): additive field - old records without the
// key keep working, wrong types and oversized values fall back to empty.
describe('tmdbApiKey', () => {
  it('defaults to empty, persists and reads back', () => {
    const storage = fakeStorage();
    const store = createSettingsStore({ storage });
    expect(store.get().tmdbApiKey).toBe('');
    store.set({ tmdbApiKey: 'abc' });
    expect(storage.data['omp.settings.v1']).toBe(
      '{"language":"ru","tmdbApiKey":"abc"}',
    );
    expect(createSettingsStore({ storage }).get().tmdbApiKey).toBe('abc');
  });

  it('notifies subscribers only on an actual key change', () => {
    const store = createSettingsStore();
    const fn = vi.fn();
    store.subscribe(fn);
    store.set({ tmdbApiKey: 'x' });
    expect(fn).toHaveBeenCalledTimes(1);
    store.set({ tmdbApiKey: 'x' });
    expect(fn).toHaveBeenCalledTimes(1);
  });

  it('falls back to empty for a non-string persisted key', () => {
    const bad = fakeStorage({
      'omp.settings.v1': '{"language":"ru","tmdbApiKey":42}',
    });
    expect(createSettingsStore({ storage: bad }).get().tmdbApiKey).toBe('');
  });

  it('caps an oversized persisted key at 1024 chars', () => {
    const long = fakeStorage({
      'omp.settings.v1': JSON.stringify({
        language: 'ru',
        tmdbApiKey: 'k'.repeat(2000),
      }),
    });
    expect(createSettingsStore({ storage: long }).get().tmdbApiKey).toBe(
      'k'.repeat(1024),
    );
  });

  it('reads old records without the key (additive field)', () => {
    const old = fakeStorage({ 'omp.settings.v1': '{"language":"en"}' });
    const store = createSettingsStore({ storage: old });
    expect(store.get()).toEqual({ language: 'en', tmdbApiKey: '' });
  });
});
