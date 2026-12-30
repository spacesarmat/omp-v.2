// Task 2 magnet-handoff tests (plain Node, no RN runtime): the clientFactory
// seam replaces the real TorrServerApiClient (same opts shape), and the
// platform deps are fakes with the same shapes as src/platform/trustFlowPlatform.ts,
// so the assertions cover the real orchestration (findSource -> credentials ->
// trust seeding -> transport construction -> addTorrent outcome mapping) -
// no mocks of the unit under test.
import { describe, expect, it, vi } from 'vitest';
import {
  TorrServerAuthError,
  type FingerprintTrustStore,
  type SecretStore,
} from '@omp/torrserver';

import type { StorageLike } from './backendAuth';
import { addMagnetToSource, type HandoffClientFactory } from './torrentHandoff';
import type { TrustFlowPlatform } from './torrserverTrustFlow';
import { saveBasicCredentials } from './torrserverCredentials';
import { TORRSERVER_SOURCES_STORAGE_KEY } from './torrserverDiscovery';

const FINGERPRINT =
  'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99';
const HOST = '192.168.1.50';
const BASE_URL = 'https://192.168.1.50:5665';
const MAGNET = 'magnet:?xt=urn:btih:' + 'a'.repeat(40);
const PASSWORD = 'S3cr3t!-do-not-persist';
const INFO = { name: 'ubuntu.iso', size: 1234 };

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

function createMemorySecrets(): SecretStore & { dump(): Map<string, string> } {
  const map = new Map<string, string>();
  return {
    put: (ref: string, secret: string) => {
      map.set(ref, secret);
      return Promise.resolve();
    },
    get: (ref: string) => Promise.resolve(map.get(ref)),
    delete: (ref: string) => {
      map.delete(ref);
      return Promise.resolve();
    },
    dump: () => map,
  };
}

function seedSource(
  storage: StorageLike,
  fingerprint?: string,
  baseUrl: string = BASE_URL,
): void {
  storage.setItem(
    TORRSERVER_SOURCES_STORAGE_KEY,
    JSON.stringify([
      {
        sourceId: 'src-1',
        baseUrl,
        instanceName: 'test-instance',
        discovery: 'manual',
        kind: 'lan',
        lastSeenAt: 1,
        ...(fingerprint === undefined ? {} : { tlsFingerprint: fingerprint }),
      },
    ]),
  );
}

interface FakePlatformState {
  transportCalls: number;
  probeCalls: number;
}

/** `observed` overrides the peer fingerprint the platform probe returns
 * (null simulates a probe failure); default matches FINGERPRINT. */
function createFakePlatform(options: { observed?: string | null } = {}): {
  platform: TrustFlowPlatform;
  state: FakePlatformState;
} {
  const observed = options.observed === undefined ? FINGERPRINT : options.observed;
  const state: FakePlatformState = { transportCalls: 0, probeCalls: 0 };
  const platform: TrustFlowPlatform = {
    getPeerFingerprint: async () => {
      state.probeCalls += 1;
      return observed;
    },
    createTransport: () => {
      state.transportCalls += 1;
      return {
        request: async () => ({ status: 200, headers: {}, body: '1.3.2' }),
      };
    },
  };
  return { platform, state };
}

interface FakeFactoryOptions {
  result?: unknown;
  throws?: Error;
}

function createFakeFactory(options: FakeFactoryOptions = {}): {
  factory: HandoffClientFactory;
  calls: string[];
  captured: () => {
    baseUrl: string;
    credentials: { user: string; password: string } | null;
    trust: FingerprintTrustStore;
  } | null;
} {
  const calls: string[] = [];
  let captured: ReturnType<typeof createFakeFactory>['captured'] extends () => infer T
    ? T
    : never = null;
  const factory: HandoffClientFactory = (opts) => {
    captured = {
      baseUrl: opts.baseUrl,
      credentials: opts.credentials,
      trust: opts.trust,
    };
    return {
      addTorrent: async (link: string) => {
        calls.push(link);
        if (options.throws !== undefined) throw options.throws;
        return options.result === undefined ? INFO : options.result;
      },
    };
  };
  return { factory, calls, captured: () => captured };
}

describe('addMagnetToSource', () => {
  it('adds the magnet through the trust-flow construction (added outcome)', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    // CodeRabbit PR #91 Major: an https handoff requires the stored confirmed
    // fingerprint (the fake probe returns the same one), with no credentials.
    seedSource(storage, FINGERPRINT);
    const { platform, state } = createFakePlatform();
    const fake = createFakeFactory({ result: INFO });

    const outcome = await addMagnetToSource(
      { storage, secrets, platform },
      'src-1',
      MAGNET,
      fake.factory,
    );

    expect(outcome).toEqual({ status: 'added', info: INFO });
    // The factory saw the source URL and the magnet, over a built transport.
    expect(fake.calls).toEqual([MAGNET]);
    expect(fake.captured()?.baseUrl).toBe(BASE_URL);
    expect(state.transportCalls).toBe(1);
    // No stored credentials; the fingerprint was stored and probe-confirmed.
    expect(fake.captured()?.credentials).toBeNull();
    expect(fake.captured()?.trust?.isTrusted(HOST, FINGERPRINT)).toBe(true);
  });

  it('passes stored credentials and seeds the trust store from the fingerprint', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    seedSource(storage, FINGERPRINT);
    await saveBasicCredentials(secrets, storage, 'src-1', 'admin', PASSWORD);
    const { platform } = createFakePlatform();
    const fake = createFakeFactory();

    const outcome = await addMagnetToSource(
      { storage, secrets, platform },
      'src-1',
      MAGNET,
      fake.factory,
    );

    expect(outcome.status).toBe('added');
    expect(fake.captured()?.credentials).toEqual({ user: 'admin', password: PASSWORD });
    expect(fake.captured()?.trust?.isTrusted(HOST, FINGERPRINT)).toBe(true);
    // Persistence still holds no password (credentials hygiene invariant).
    for (const value of storage.dump().values()) {
      expect(value).not.toContain(PASSWORD);
    }
  });

  it('returns no_source without any network call for an unknown sourceId', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    seedSource(storage);
    const { platform, state } = createFakePlatform();
    const fake = createFakeFactory();
    // Task-2 review (Minor): silence the expected warn tag (test 6 pattern).
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const outcome = await addMagnetToSource(
        { storage, secrets, platform },
        'src-unknown',
        MAGNET,
        fake.factory,
      );

      expect(outcome).toEqual({ status: 'no_source' });
      expect(fake.calls).toEqual([]);
      expect(state.transportCalls).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('maps TorrServerAuthError to auth_failed (UI opens the credentials modal)', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    // Stored fingerprint so the https trust gate passes and the factory's
    // throw is what gets mapped (CodeRabbit PR #91 enforcement).
    seedSource(storage, FINGERPRINT);
    const { platform } = createFakePlatform();
    const fake = createFakeFactory({ throws: new TorrServerAuthError() });
    // Task-2 review (Minor): silence the expected warn tag (test 6 pattern).
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const outcome = await addMagnetToSource(
        { storage, secrets, platform },
        'src-1',
        MAGNET,
        fake.factory,
      );

      expect(outcome).toEqual({ status: 'auth_failed' });
      expect(fake.calls).toEqual([MAGNET]);
    } finally {
      warn.mockRestore();
    }
  });

  it('maps a plain error to failed with its message', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    // Stored fingerprint so the https trust gate passes and the factory's
    // throw is what gets mapped (CodeRabbit PR #91 enforcement).
    seedSource(storage, FINGERPRINT);
    const { platform } = createFakePlatform();
    const fake = createFakeFactory({ throws: new Error('upstream boom') });
    // Task-2 review (Minor): silence the expected warn tag (test 6 pattern).
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const outcome = await addMagnetToSource(
        { storage, secrets, platform },
        'src-1',
        MAGNET,
        fake.factory,
      );

      expect(outcome).toEqual({ status: 'failed', message: 'upstream boom' });
    } finally {
      warn.mockRestore();
    }
  });

  it('rejects an empty magnet without any network call', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    seedSource(storage);
    const { platform, state } = createFakePlatform();
    const fake = createFakeFactory();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const outcome = await addMagnetToSource(
        { storage, secrets, platform },
        'src-1',
        '   ',
        fake.factory,
      );

      expect(outcome.status).toBe('failed');
      expect(fake.calls).toEqual([]);
      expect(state.transportCalls).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  // CodeRabbit PR #91 Major (ADR-018): the https fingerprint trust is enforced
  // BEFORE dispatch, with or without credentials - a substituted peer must
  // never receive the magnet.
  it('rejects an https handoff without a stored fingerprint (no dispatch)', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    seedSource(storage); // https, no tlsFingerprint
    const { platform, state } = createFakePlatform();
    const fake = createFakeFactory();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const outcome = await addMagnetToSource(
        { storage, secrets, platform },
        'src-1',
        MAGNET,
        fake.factory,
      );

      expect(outcome.status).toBe('failed');
      expect(fake.calls).toEqual([]);
      expect(state.transportCalls).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('rejects an https handoff when the observed fingerprint mismatches (no dispatch)', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    seedSource(storage, FINGERPRINT);
    const { platform, state } = createFakePlatform({ observed: 'FF:EE' });
    const fake = createFakeFactory();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const outcome = await addMagnetToSource(
        { storage, secrets, platform },
        'src-1',
        MAGNET,
        fake.factory,
      );

      expect(outcome.status).toBe('failed');
      expect(fake.calls).toEqual([]);
      expect(state.transportCalls).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('rejects an https handoff when the fingerprint probe fails (no dispatch)', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    seedSource(storage, FINGERPRINT);
    const { platform, state } = createFakePlatform({ observed: null });
    const fake = createFakeFactory();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const outcome = await addMagnetToSource(
        { storage, secrets, platform },
        'src-1',
        MAGNET,
        fake.factory,
      );

      expect(outcome.status).toBe('failed');
      expect(fake.calls).toEqual([]);
      expect(state.transportCalls).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  it('hands off a plaintext http source without fingerprint enforcement', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    seedSource(storage, undefined, 'http://192.168.1.50:5665');
    const { platform, state } = createFakePlatform();
    const fake = createFakeFactory({ result: INFO });

    const outcome = await addMagnetToSource(
      { storage, secrets, platform },
      'src-1',
      MAGNET,
      fake.factory,
    );

    expect(outcome).toEqual({ status: 'added', info: INFO });
    expect(fake.calls).toEqual([MAGNET]);
    expect(state.transportCalls).toBe(1);
    // No TLS to trust: the fingerprint probe is not consulted for http.
    expect(state.probeCalls).toBe(0);
  });

  // CodeRabbit PR #91 Minor: a rejecting SecretStore must map to the
  // documented `failed` outcome, not reject addMagnetToSource itself.
  it('maps a rejecting SecretStore to failed without dispatch', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    seedSource(storage, FINGERPRINT);
    await saveBasicCredentials(secrets, storage, 'src-1', 'admin', PASSWORD);
    const brokenSecrets = {
      ...secrets,
      get: () => Promise.reject(new Error('keystore down')),
    };
    const { platform, state } = createFakePlatform();
    const fake = createFakeFactory();
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

    try {
      const outcome = await addMagnetToSource(
        { storage, secrets: brokenSecrets, platform },
        'src-1',
        MAGNET,
        fake.factory,
      );

      expect(outcome).toEqual({ status: 'failed', message: 'keystore down' });
      expect(fake.calls).toEqual([]);
      expect(state.transportCalls).toBe(0);
    } finally {
      warn.mockRestore();
    }
  });

  // CodeRabbit PR #92 (Minor): the cancellation token is honored at the FINAL
  // dispatch - after every await inside the service (TLS fingerprint probe,
  // credential read). A superseded attempt (overlay closed / target changed
  // while the waits were pending) must never send the magnet.
  describe('cancellation', () => {
    it('does not dispatch when the attempt is cancelled during the TLS fingerprint wait', async () => {
      const storage = createMemoryStorage();
      const secrets = createMemorySecrets();
      seedSource(storage, FINGERPRINT); // https + stored fingerprint -> probe path
      let cancelled = false;
      const state: FakePlatformState = { transportCalls: 0, probeCalls: 0 };
      const platform: TrustFlowPlatform = {
        getPeerFingerprint: async () => {
          state.probeCalls += 1;
          // The screen closed / the target changed WHILE the probe was
          // pending: the probe still returns a matching fingerprint, but the
          // final dispatch must be blocked by the token.
          cancelled = true;
          return FINGERPRINT;
        },
        createTransport: () => {
          state.transportCalls += 1;
          return {
            request: async () => ({ status: 200, headers: {}, body: '1.3.2' }),
          };
        },
      };
      const fake = createFakeFactory();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      try {
        const outcome = await addMagnetToSource(
          { storage, secrets, platform },
          'src-1',
          MAGNET,
          fake.factory,
          { isCancelled: () => cancelled },
        );

        expect(outcome).toEqual({ status: 'failed', message: 'superseded' });
        expect(fake.calls).toEqual([]);
        expect(state.transportCalls).toBe(0);
        expect(state.probeCalls).toBe(1);
      } finally {
        warn.mockRestore();
      }
    });

    it('skips all work when the attempt is already cancelled at start', async () => {
      const storage = createMemoryStorage();
      const secrets = createMemorySecrets();
      seedSource(storage, FINGERPRINT);
      const { platform, state } = createFakePlatform();
      const fake = createFakeFactory();
      const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);

      try {
        const outcome = await addMagnetToSource(
          { storage, secrets, platform },
          'src-1',
          MAGNET,
          fake.factory,
          { isCancelled: () => true },
        );

        expect(outcome).toEqual({ status: 'failed', message: 'superseded' });
        expect(fake.calls).toEqual([]);
        expect(state.transportCalls).toBe(0);
        expect(state.probeCalls).toBe(0);
      } finally {
        warn.mockRestore();
      }
    });

    it('dispatches normally when the cancellation never fires', async () => {
      const storage = createMemoryStorage();
      const secrets = createMemorySecrets();
      seedSource(storage, FINGERPRINT);
      const { platform } = createFakePlatform();
      const fake = createFakeFactory({ result: INFO });

      const outcome = await addMagnetToSource(
        { storage, secrets, platform },
        'src-1',
        MAGNET,
        fake.factory,
        { isCancelled: () => false },
      );

      expect(outcome).toEqual({ status: 'added', info: INFO });
      expect(fake.calls).toEqual([MAGNET]);
    });
  });
});