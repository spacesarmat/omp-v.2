import { describe, expect, it } from 'vitest';

import type { TorrServerSource } from '@omp/torrserver';

import type { NetworkBindings } from './networkBindings';
import { createNetworkBindings, type StorageLike } from './networkBindings';
import { createSwitchDebouncer, resolveNetworkSwitch } from './networkSwitch';
import type { MobileDiscovery, ProbeResult } from './torrserverDiscovery';

// Fakes mirror the real contracts (no mocks of the unit under test): real
// createNetworkBindings over an in-memory storage, and a hand-built discovery
// Pick<MobileDiscovery,'getActive'|'probeAll'> with call counters.
function createMemoryStorage(): StorageLike {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
  };
}

function fakeSource(sourceId: string): TorrServerSource {
  return {
    sourceId,
    kind: 'lan',
    instanceName: 'test-instance',
    baseUrl: 'http://192.168.1.50:8090',
    discovery: 'manual',
    lastSeenAt: 1700000000000,
  };
}

interface FakeDiscoveryOptions {
  active?: TorrServerSource;
  probes?: Record<string, ProbeResult>;
  getActiveThrows?: boolean;
  probeAllThrows?: boolean;
}

type FakeDiscovery = Pick<MobileDiscovery, 'getActive' | 'probeAll'> & {
  getActiveCalls: () => number;
  probeAllCalls: () => number;
};

function createFakeDiscovery(options: FakeDiscoveryOptions = {}): FakeDiscovery {
  const state = { getActiveCalls: 0, probeAllCalls: 0 };
  return {
    getActive: () => {
      state.getActiveCalls += 1;
      if (options.getActiveThrows === true) return Promise.reject(new Error('active boom'));
      return Promise.resolve(options.active);
    },
    probeAll: () => {
      state.probeAllCalls += 1;
      if (options.probeAllThrows === true) return Promise.reject(new Error('probe boom'));
      return Promise.resolve(options.probes ?? {});
    },
    getActiveCalls: () => state.getActiveCalls,
    probeAllCalls: () => state.probeAllCalls,
  };
}

function rejectingBindings(): NetworkBindings {
  return {
    bind: () => Promise.reject(new Error('unused')),
    unbind: () => Promise.reject(new Error('unused')),
    getForSsid: () => Promise.reject(new Error('binding boom')),
    list: () => Promise.reject(new Error('unused')),
  };
}

const sleep = (ms: number) => new Promise<void>((done) => setTimeout(done, ms));

describe('resolveNetworkSwitch', () => {
  it('ssid null returns show-screen without touching bindings or discovery', async () => {
    const bindings = createNetworkBindings(createMemoryStorage());
    const discovery = createFakeDiscovery({ probes: { 'src-1': 'ok' } });

    const action = await resolveNetworkSwitch({ ssid: null, bindings, discovery });

    expect(action).toEqual({ kind: 'show-screen' });
    expect(discovery.getActiveCalls()).toBe(0);
    expect(discovery.probeAllCalls()).toBe(0);
  });

  it('unknown SSID (no binding) returns show-screen', async () => {
    const bindings = createNetworkBindings(createMemoryStorage());
    await bindings.bind('home-wifi', 'src-1');
    const discovery = createFakeDiscovery({ probes: { 'src-1': 'ok' } });

    const action = await resolveNetworkSwitch({ ssid: 'office-wifi', bindings, discovery });

    expect(action).toEqual({ kind: 'show-screen' });
  });

  it('binding with ok probe and no active source returns auto-switch', async () => {
    const bindings = createNetworkBindings(createMemoryStorage());
    await bindings.bind('home-wifi', 'src-1');
    const discovery = createFakeDiscovery({ active: undefined, probes: { 'src-1': 'ok' } });

    const action = await resolveNetworkSwitch({ ssid: 'home-wifi', bindings, discovery });

    expect(action).toEqual({ kind: 'auto-switch', sourceId: 'src-1' });
    expect(discovery.probeAllCalls()).toBe(1);
  });

  it('binding equal to the active source returns keep without probing', async () => {
    const bindings = createNetworkBindings(createMemoryStorage());
    await bindings.bind('home-wifi', 'src-1');
    const discovery = createFakeDiscovery({ active: fakeSource('src-1'), probes: { 'src-1': 'ok' } });

    const action = await resolveNetworkSwitch({ ssid: 'home-wifi', bindings, discovery });

    expect(action).toEqual({ kind: 'keep' });
    // No extra network scanning when nothing needs to change (ADR-018 battery).
    expect(discovery.probeAllCalls()).toBe(0);
  });

  it('binding to a different source than active returns auto-switch when ok', async () => {
    const bindings = createNetworkBindings(createMemoryStorage());
    await bindings.bind('home-wifi', 'src-1');
    const discovery = createFakeDiscovery({ active: fakeSource('src-2'), probes: { 'src-1': 'ok' } });

    const action = await resolveNetworkSwitch({ ssid: 'home-wifi', bindings, discovery });

    expect(action).toEqual({ kind: 'auto-switch', sourceId: 'src-1' });
  });

  it.each([
    { kind: 'auth_required', note: 'creds are never auto-connected (ADR-018 security)' },
    { kind: 'self_signed', note: 'self-signed needs explicit fingerprint confirmation' },
    { kind: 'unreachable', note: 'probe failure fails closed' },
  ] as const)('binding with $kind probe returns show-screen ($note)', async ({ kind }) => {
    const bindings = createNetworkBindings(createMemoryStorage());
    await bindings.bind('home-wifi', 'src-1');
    const discovery = createFakeDiscovery({ probes: { 'src-1': kind } });

    const action = await resolveNetworkSwitch({ ssid: 'home-wifi', bindings, discovery });

    expect(action).toEqual({ kind: 'show-screen' });
  });

  it('missing probe entry for the bound source returns show-screen', async () => {
    const bindings = createNetworkBindings(createMemoryStorage());
    await bindings.bind('home-wifi', 'src-1');
    const discovery = createFakeDiscovery({ probes: { 'src-2': 'ok' } });

    const action = await resolveNetworkSwitch({ ssid: 'home-wifi', bindings, discovery });

    expect(action).toEqual({ kind: 'show-screen' });
  });

  it('probeAll rejection returns show-screen (fail-closed)', async () => {
    const bindings = createNetworkBindings(createMemoryStorage());
    await bindings.bind('home-wifi', 'src-1');
    const discovery = createFakeDiscovery({ probeAllThrows: true });

    const action = await resolveNetworkSwitch({ ssid: 'home-wifi', bindings, discovery });

    expect(action).toEqual({ kind: 'show-screen' });
  });

  it('getActive rejection returns show-screen (fail-closed)', async () => {
    const bindings = createNetworkBindings(createMemoryStorage());
    await bindings.bind('home-wifi', 'src-1');
    const discovery = createFakeDiscovery({ getActiveThrows: true });

    const action = await resolveNetworkSwitch({ ssid: 'home-wifi', bindings, discovery });

    expect(action).toEqual({ kind: 'show-screen' });
  });

  it('bindings lookup rejection returns show-screen (fail-closed)', async () => {
    const discovery = createFakeDiscovery({ probes: { 'src-1': 'ok' } });

    const action = await resolveNetworkSwitch({ ssid: 'home-wifi', bindings: rejectingBindings(), discovery });

    expect(action).toEqual({ kind: 'show-screen' });
  });
});

describe('createSwitchDebouncer', () => {
  it('three calls within the window execute once, with the last call (trailing edge)', async () => {
    const calls: string[] = [];
    const debounced = createSwitchDebouncer(30);
    debounced(() => {
      calls.push('a');
      return Promise.resolve();
    });
    debounced(() => {
      calls.push('b');
      return Promise.resolve();
    });
    // Nothing may run before the window elapses (leading edge would fail here).
    expect(calls).toEqual([]);
    debounced(() => {
      calls.push('c');
      return Promise.resolve();
    });

    await sleep(120);

    expect(calls).toEqual(['c']);
  });

  it('calls in separate windows each execute once, in order', async () => {
    const calls: string[] = [];
    const debounced = createSwitchDebouncer(30);
    debounced(() => {
      calls.push('first');
      return Promise.resolve();
    });
    await sleep(120);
    debounced(() => {
      calls.push('second');
      return Promise.resolve();
    });
    await sleep(120);

    expect(calls).toEqual(['first', 'second']);
  });

  it('a single call executes once after the window', async () => {
    const calls: string[] = [];
    const debounced = createSwitchDebouncer(30);
    debounced(() => {
      calls.push('only');
      return Promise.resolve();
    });

    await sleep(120);

    expect(calls).toEqual(['only']);
  });

  it('dispose clears a pending run (task 14 carry: teardown leaves no timer)', async () => {
    const calls: string[] = [];
    const debounced = createSwitchDebouncer(30);
    debounced(() => {
      calls.push('pending');
      return Promise.resolve();
    });
    debounced.dispose();

    await sleep(120);

    expect(calls).toEqual([]);
  });

  it('a rejected run is swallowed, not an unhandled rejection (task 14 carry)', async () => {
    // vitest fails the run on unhandled rejections; if the debouncer did not
    // catch, this test would surface the error.
    const debounced = createSwitchDebouncer(30);
    debounced(() => Promise.reject(new Error('switch boom')));

    await sleep(120);

    expect(true).toBe(true);
  });
});