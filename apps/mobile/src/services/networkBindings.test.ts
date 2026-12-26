import { describe, expect, it } from 'vitest';

import {
  NETWORK_BINDINGS_KEY,
  createNetworkBindings,
  type StorageLike,
} from './networkBindings';

// In-memory StorageLike (same shape as apps/client StorageLike): tests assert
// real persisted state in the fake storage, no mocks of the unit under test.
function createMemoryStorage(): StorageLike & { dump(): Map<string, string> } {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    dump: () => map,
  };
}

describe('createNetworkBindings', () => {
  it('bind persists SSID -> sourceId and getForSsid returns it', async () => {
    const storage = createMemoryStorage();
    const bindings = createNetworkBindings(storage);

    await bindings.bind('home-wifi', 'source-1');

    expect(await bindings.getForSsid('home-wifi')).toBe('source-1');
    expect(storage.dump().get(NETWORK_BINDINGS_KEY)).toBe(
      JSON.stringify({ 'home-wifi': 'source-1' }),
    );
  });

  it('replaces the sourceId when binding the same SSID again', async () => {
    const storage = createMemoryStorage();
    const bindings = createNetworkBindings(storage);

    await bindings.bind('home-wifi', 'source-1');
    await bindings.bind('home-wifi', 'source-2');

    expect(await bindings.getForSsid('home-wifi')).toBe('source-2');
    expect(storage.dump().get(NETWORK_BINDINGS_KEY)).toBe(
      JSON.stringify({ 'home-wifi': 'source-2' }),
    );
  });

  it('unbind removes only the given SSID', async () => {
    const storage = createMemoryStorage();
    const bindings = createNetworkBindings(storage);

    await bindings.bind('home-wifi', 'source-1');
    await bindings.bind('office-wifi', 'source-2');
    await bindings.unbind('home-wifi');

    expect(await bindings.getForSsid('home-wifi')).toBeUndefined();
    expect(await bindings.getForSsid('office-wifi')).toBe('source-2');
    expect(JSON.parse(storage.dump().get(NETWORK_BINDINGS_KEY) ?? '{}')).toEqual({
      'office-wifi': 'source-2',
    });
  });

  it('list returns all bindings sorted by ssid', async () => {
    const storage = createMemoryStorage();
    const bindings = createNetworkBindings(storage);

    await bindings.bind('zebra-net', 'source-3');
    await bindings.bind('alpha-net', 'source-1');
    await bindings.bind('mike-net', 'source-2');

    expect(await bindings.list()).toEqual([
      { ssid: 'alpha-net', sourceId: 'source-1' },
      { ssid: 'mike-net', sourceId: 'source-2' },
      { ssid: 'zebra-net', sourceId: 'source-3' },
    ]);
  });

  it('treats corrupt stored JSON as empty and never throws', async () => {
    const storage = createMemoryStorage();
    storage.setItem(NETWORK_BINDINGS_KEY, '{not json');
    const bindings = createNetworkBindings(storage);

    expect(await bindings.list()).toEqual([]);
    expect(await bindings.getForSsid('home-wifi')).toBeUndefined();

    // A fresh bind still works and overwrites the corrupt value.
    await bindings.bind('home-wifi', 'source-1');
    expect(await bindings.getForSsid('home-wifi')).toBe('source-1');
    expect(storage.dump().get(NETWORK_BINDINGS_KEY)).toBe(
      JSON.stringify({ 'home-wifi': 'source-1' }),
    );
  });

  it('prototype-named keys stay plain data (PR #85)', async () => {
    const storage = createMemoryStorage();
    // Hand-crafted persisted JSON with dangerous keys (JSON.parse creates own
    // properties; an object literal would set the prototype instead). On a
    // normal object literal map `bindings['__proto__'] = value` hits the
    // inherited setter (reads then return Object.prototype, not the stored
    // value); the null-prototype map keeps every key as a plain data entry.
    storage.setItem(
      NETWORK_BINDINGS_KEY,
      '{"__proto__":"evil-1","constructor":"evil-2","home-wifi":"source-1"}',
    );
    const bindings = createNetworkBindings(storage);

    expect(await bindings.getForSsid('__proto__')).toBe('evil-1');
    expect(await bindings.getForSsid('home-wifi')).toBe('source-1');
    // No prototype pollution: the stored values never leak onto
    // Object.prototype (a polluted read would return them on any object).
    expect(({} as Record<string, unknown>)['evil-1']).toBeUndefined();
    expect(({} as Record<string, unknown>)['evil-2']).toBeUndefined();
    const list = await bindings.list();
    expect(
      list.some((binding) => binding.ssid === '__proto__' && binding.sourceId === 'evil-1'),
    ).toBe(true);
  });
});