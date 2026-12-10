// Settings store tests (app shell plan Task 2). The core is pure and takes
// an injected StorageLike, so no DOM/localStorage is needed here (owner
// decision: no new test dependencies). The browser wrapper in settings.ts
// is a thin adapter over the same core.

import { describe, expect, it, vi } from 'vitest';
import { createSettingsStore } from './settings';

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
    expect(store.get()).toEqual({ language: 'ru' });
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
    expect(store.get()).toEqual({ language: 'ru' });
  });

  it('invalid persisted language falls back to the default', () => {
    const storage = fakeStorage({ 'omp.settings.v1': '{"language":"de"}' });
    const store = createSettingsStore({ storage });
    expect(store.get().language).toBe('ru');
  });

  it('persists changes and reads them back on creation', () => {
    const storage = fakeStorage();
    createSettingsStore({ storage }).set({ language: 'en' });
    expect(storage.data['omp.settings.v1']).toBe('{"language":"en"}');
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
    expect(store.get()).toEqual({ language: 'ru' });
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