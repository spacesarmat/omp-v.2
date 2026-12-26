// NSD provider tests (plan task 9). The NsdManager TurboModule does not exist
// in the plain-Node vitest environment, so 'react-native' is mocked with a
// fake that mirrors exactly the surfaces the wrapper uses: TurboModuleRegistry
// .getEnforcing (returns the fake OmpNsd native module), PermissionsAndroid
// (check/request + RESULTS) and Platform (OS/Version). The fake records calls
// and lets the test push native announcements through the registered
// onInstanceFound handler, so assertions cover real wrapper behavior (payload
// -> DiscoveredInstance mapping, stop detaches the subscription, permission
// denial / non-Android / pre-API-33 gating) - no mocks of the unit under test
// (same pattern as secureStore.test.ts).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DiscoveredInstance, DiscoveryProvider } from '@omp/torrserver';

const fake = vi.hoisted(() => {
  const calls: string[] = [];
  const state = {
    os: 'android' as 'android' | 'ios',
    version: 34,
    granted: true,
    requestStatus: 'granted' as 'granted' | 'denied' | 'never_ask_again',
    /** PR #85 tests: hold the permission prompt pending until released. */
    holdRequest: false,
  };
  let handler: ((payload: Record<string, unknown>) => void) | null = null;
  const releases: Array<() => void> = [];
  return {
    calls,
    state,
    releases,
    register: (h: (payload: Record<string, unknown>) => void) => {
      handler = h;
      calls.push('subscribe');
    },
    unsubscribe: () => {
      handler = null;
      calls.push('unsubscribe');
    },
    /** Mirrors the native emit: delivers only while subscribed. */
    emit: (payload: Record<string, unknown>) => handler?.(payload),
    /** Resolves every held permission prompt (PR #85 race tests). */
    releaseAllRequests: () => {
      const pending = releases.splice(0, releases.length);
      for (const release of pending) release();
    },
    /** Drops held prompts without resolving (beforeEach reset). */
    dropHeldRequests: () => {
      releases.length = 0;
    },
  };
});

vi.mock('react-native', () => {
  const { calls, state, releases } = fake;
  return {
    Platform: {
      get OS() {
        return state.os;
      },
      get Version() {
        return state.version;
      },
    },
    PermissionsAndroid: {
      PERMISSIONS: { NEARBY_WIFI_DEVICES: 'android.permission.NEARBY_WIFI_DEVICES' },
      RESULTS: { GRANTED: 'granted', DENIED: 'denied', NEVER_ASK_AGAIN: 'never_ask_again' },
      check: (permission: string) => {
        calls.push(`check:${permission}`);
        return Promise.resolve(state.granted);
      },
      request: (permission: string) => {
        calls.push(`request:${permission}`);
        if (state.holdRequest) {
          return new Promise((resolve) => {
            releases.push(() => resolve(state.requestStatus));
          });
        }
        return Promise.resolve(state.requestStatus);
      },
    },
    TurboModuleRegistry: {
      getEnforcing: () => ({
        startBrowse: () => {
          calls.push('startBrowse');
        },
        stopBrowse: () => {
          calls.push('stopBrowse');
        },
        onInstanceFound: (handler: (payload: Record<string, unknown>) => void) => {
          fake.register(handler);
          return { remove: () => fake.unsubscribe() };
        },
      }),
    },
  };
});

import { createNsdProvider, ensureNsdPermission } from './nsd';

describe('ensureNsdPermission', () => {
  beforeEach(() => {
    fake.calls.length = 0;
    fake.state.os = 'android';
    fake.state.version = 34;
    fake.state.granted = true;
    fake.state.requestStatus = 'granted';
    fake.state.holdRequest = false;
    fake.dropHeldRequests();
  });

  it('returns true without a prompt when the permission is already granted', async () => {
    await expect(ensureNsdPermission()).resolves.toBe(true);
    expect(fake.calls).toContain('check:android.permission.NEARBY_WIFI_DEVICES');
    expect(fake.calls.some((call) => call.startsWith('request:'))).toBe(false);
  });

  it('prompts once when not granted and reports the dialog result', async () => {
    fake.state.granted = false;
    fake.state.requestStatus = 'granted';
    await expect(ensureNsdPermission()).resolves.toBe(true);
    expect(fake.calls.some((call) => call.startsWith('request:'))).toBe(true);

    fake.calls.length = 0;
    fake.state.requestStatus = 'denied';
    await expect(ensureNsdPermission()).resolves.toBe(false);
  });

  it('never prompts below API 33 (permission does not exist there)', async () => {
    fake.state.version = 32;
    await expect(ensureNsdPermission()).resolves.toBe(true);
    expect(fake.calls).toHaveLength(0);
  });

  it('is a no-op grant on non-Android platforms', async () => {
    fake.state.os = 'ios';
    await expect(ensureNsdPermission()).resolves.toBe(false);
    expect(fake.calls).toHaveLength(0);
  });
});

describe('createNsdProvider', () => {
  beforeEach(() => {
    fake.calls.length = 0;
    fake.state.os = 'android';
    fake.state.version = 34;
    fake.state.granted = true;
    fake.state.requestStatus = 'granted';
    fake.state.holdRequest = false;
    fake.dropHeldRequests();
  });

  it('start subscribes and browses; announcements map to DiscoveredInstance', async () => {
    const provider: DiscoveryProvider = createNsdProvider();
    const found: DiscoveredInstance[] = [];
    await provider.start((candidate) => found.push(candidate));
    expect(fake.calls).toContain('subscribe');
    expect(fake.calls).toContain('startBrowse');
    fake.emit({ instanceName: 'TorrServer', host: '192.168.1.50', port: 8090, version: '3.20', path: '/' });
    expect(found).toEqual([
      {
        instanceName: 'TorrServer',
        host: '192.168.1.50',
        port: 8090,
        https: false,
        txt: { version: '3.20', path: '/' },
        source: 'mdns',
      },
    ]);
  });

  it('announced https port maps https=true and txt.httpsPort', async () => {
    const provider = createNsdProvider();
    const found: DiscoveredInstance[] = [];
    await provider.start((candidate) => found.push(candidate));
    fake.emit({ instanceName: 'TorrServer', host: '192.168.1.51', port: 8090, httpsPort: '8443' });
    expect(found).toEqual([
      {
        instanceName: 'TorrServer',
        host: '192.168.1.51',
        port: 8090,
        https: true,
        txt: { httpsPort: '8443' },
        source: 'mdns',
      },
    ]);
  });

  it('malformed announcements (empty host, port out of range) are dropped', async () => {
    const provider = createNsdProvider();
    const found: DiscoveredInstance[] = [];
    await provider.start((candidate) => found.push(candidate));
    fake.emit({ instanceName: 'x', host: '', port: 8090 });
    fake.emit({ instanceName: 'x', host: '192.168.1.52', port: 0 });
    fake.emit({ instanceName: 'x', host: '192.168.1.52', port: 70000 });
    expect(found).toEqual([]);
  });

  it('stop unsubscribes, stops browsing and drops later announcements', async () => {
    const provider = createNsdProvider();
    const found: DiscoveredInstance[] = [];
    await provider.start((candidate) => found.push(candidate));
    fake.emit({ instanceName: 'TorrServer', host: '192.168.1.50', port: 8090 });
    expect(found).toHaveLength(1);
    await provider.stop();
    expect(fake.calls).toContain('unsubscribe');
    expect(fake.calls).toContain('stopBrowse');
    fake.emit({ instanceName: 'TorrServer', host: '192.168.1.53', port: 8090 });
    expect(found).toHaveLength(1);
  });

  it('permission denial makes the provider a no-op', async () => {
    fake.state.granted = false;
    fake.state.requestStatus = 'denied';
    const provider = createNsdProvider();
    const found: DiscoveredInstance[] = [];
    await provider.start((candidate) => found.push(candidate));
    expect(fake.calls).not.toContain('startBrowse');
    expect(fake.calls).not.toContain('subscribe');
    fake.emit({ instanceName: 'TorrServer', host: '192.168.1.50', port: 8090 });
    expect(found).toEqual([]);
  });

  // CodeRabbit PR #85: the permission prompt is awaitable - a stop() landing
  // while the prompt is pending must supersede the start, and concurrent
  // starts must collapse into a single subscribe/startBrowse pair.
  // Flush the pending permission microtasks (no Node globals: tsconfig
  // "types": [] - a bounded await loop drains the check/request chain).
  const flush = async () => {
    for (let i = 0; i < 8; i += 1) await Promise.resolve();
  };

  it('stop during the permission prompt supersedes the start', async () => {
    fake.state.granted = false;
    fake.state.holdRequest = true;
    const provider = createNsdProvider();
    const start = provider.start(() => undefined);
    await flush();
    expect(fake.calls.some((call) => call.startsWith('request:'))).toBe(true);
    await provider.stop();
    fake.releaseAllRequests();
    await start;
    expect(fake.calls).not.toContain('subscribe');
    expect(fake.calls).not.toContain('startBrowse');
  });

  it('concurrent starts subscribe and browse exactly once', async () => {
    fake.state.granted = false;
    fake.state.holdRequest = true;
    const provider = createNsdProvider();
    const first = provider.start(() => undefined);
    const second = provider.start(() => undefined);
    await flush();
    fake.releaseAllRequests();
    await Promise.all([first, second]);
    expect(fake.calls.filter((call) => call === 'subscribe')).toHaveLength(1);
    expect(fake.calls.filter((call) => call === 'startBrowse')).toHaveLength(1);
  });
});