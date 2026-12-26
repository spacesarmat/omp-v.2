// Task 13 trust-flow tests (plain Node, no RN runtime): the platform deps
// (native fingerprint probe + native HTTPS transport) are fakes with the same
// shapes as src/platform/tlsFingerprint.ts, so the assertions cover the real
// orchestration (record mutation, trust seeding, credential pass-through via
// SecureTransport, ping outcome mapping) — no mocks of the unit under test.
import { describe, expect, it } from 'vitest';
import {
  createBasicAuthHeader,
  TorrServerNetworkError,
  type FingerprintTrustStore,
  type SecretStore,
  type TransportRequest,
} from '@omp/torrserver';

import type { StorageLike } from './backendAuth';
import {
  probePeerFingerprint,
  saveCredentialsAndRetry,
  trustFingerprintAndRetry,
  type TrustFlowPlatform,
} from './torrserverTrustFlow';
import { findSource, saveBasicCredentials } from './torrserverCredentials';
import { TORRSERVER_SOURCES_STORAGE_KEY } from './torrserverDiscovery';

const FINGERPRINT =
  'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99';
const HOST = '192.168.1.50';
const BASE_URL = 'https://192.168.1.50:5665';
const PASSWORD = 'S3cr3t!-do-not-persist';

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

function seedSource(storage: StorageLike): void {
  storage.setItem(
    TORRSERVER_SOURCES_STORAGE_KEY,
    JSON.stringify([
      {
        sourceId: 'src-1',
        baseUrl: BASE_URL,
        instanceName: 'test-instance',
        discovery: 'manual',
        kind: 'lan',
        lastSeenAt: 1,
      },
    ]),
  );
}

interface FakePlatformOptions {
  fingerprint?: string | null;
  probeThrows?: boolean;
  requestThrows?: boolean;
}

function createFakePlatform(options: FakePlatformOptions = {}): {
  platform: TrustFlowPlatform;
  requests: TransportRequest[];
  trust: () => FingerprintTrustStore | null;
} {
  const requests: TransportRequest[] = [];
  let capturedTrust: FingerprintTrustStore | null = null;
  const platform: TrustFlowPlatform = {
    getPeerFingerprint: async () => {
      if (options.probeThrows === true) throw new Error('probe failed');
      return options.fingerprint === undefined ? FINGERPRINT : options.fingerprint;
    },
    createTransport: (trust) => {
      capturedTrust = trust;
      return {
        request: async (req) => {
          requests.push(req);
          if (options.requestThrows === true) {
            throw new TorrServerNetworkError('TorrServer request failed');
          }
          return { status: 200, headers: {}, body: '1.3.2' };
        },
      };
    },
  };
  return { platform, requests, trust: () => capturedTrust };
}

describe('probePeerFingerprint', () => {
  it('returns the fingerprint and degrades probe errors to null', async () => {
    const ok = createFakePlatform();
    expect(await probePeerFingerprint(ok.platform, BASE_URL)).toBe(FINGERPRINT);

    const broken = createFakePlatform({ probeThrows: true });
    expect(await probePeerFingerprint(broken.platform, BASE_URL)).toBeNull();

    const plaintext = createFakePlatform({ fingerprint: null });
    expect(await probePeerFingerprint(plaintext.platform, BASE_URL)).toBeNull();
  });
});

describe('trustFingerprintAndRetry', () => {
  it('writes the fingerprint, seeds the trust store and reconnects via the transport', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    seedSource(storage);
    const fake = createFakePlatform();

    const outcome = await trustFingerprintAndRetry(
      { storage, secrets, platform: fake.platform },
      'src-1',
      FINGERPRINT,
    );

    expect(outcome).toEqual({ status: 'connected', version: '1.3.2' });
    // «Доверять» persisted the confirmation on the source record.
    expect(findSource(storage, 'src-1')?.tlsFingerprint).toBe(FINGERPRINT);
    // The retry transport carries the confirmed fingerprint for this host.
    expect(fake.trust()?.isTrusted(HOST, FINGERPRINT)).toBe(true);
    // The ping went through the injected transport (GET /echo).
    expect(fake.requests).toHaveLength(1);
    expect(fake.requests[0]?.method).toBe('GET');
    expect(fake.requests[0]?.url).toContain('/echo');
  });

  it('rides stored credentials as Authorization and keeps the password out of persistence', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    seedSource(storage);
    await saveBasicCredentials(secrets, storage, 'src-1', 'admin', PASSWORD);
    const fake = createFakePlatform();

    const outcome = await trustFingerprintAndRetry(
      { storage, secrets, platform: fake.platform },
      'src-1',
      FINGERPRINT,
    );

    expect(outcome.status).toBe('connected');
    expect(fake.requests[0]?.headers?.['Authorization']).toBe(
      createBasicAuthHeader({ user: 'admin', password: PASSWORD }),
    );
    // Persistence sees user + secretRef only (task 13 step 1 invariant).
    for (const value of storage.dump().values()) {
      expect(value).not.toContain(PASSWORD);
    }
    expect(secrets.dump().size).toBe(1);
  });

  it('maps transport failures to a failed outcome', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    seedSource(storage);
    const fake = createFakePlatform({ requestThrows: true });

    const outcome = await trustFingerprintAndRetry(
      { storage, secrets, platform: fake.platform },
      'src-1',
      FINGERPRINT,
    );

    expect(outcome.status).toBe('failed');
  });
});

describe('saveCredentialsAndRetry', () => {
  it('stores credentials through SecretStore and reconnects', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    seedSource(storage);
    const fake = createFakePlatform();

    const outcome = await saveCredentialsAndRetry(
      { storage, secrets, platform: fake.platform },
      'src-1',
      'admin',
      PASSWORD,
    );

    expect(outcome).toEqual({ status: 'connected', version: '1.3.2' });
    expect(secrets.dump().size).toBe(1);
    expect(findSource(storage, 'src-1')?.basicUser).toBe('admin');
    expect(fake.requests[0]?.headers?.['Authorization']).toBe(
      createBasicAuthHeader({ user: 'admin', password: PASSWORD }),
    );
    for (const value of storage.dump().values()) {
      expect(value).not.toContain(PASSWORD);
    }
  });

  it('seeds the trust store from a previously stored fingerprint', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecrets();
    seedSource(storage);
    storage.setItem(
      TORRSERVER_SOURCES_STORAGE_KEY,
      JSON.stringify([
        {
          sourceId: 'src-1',
          baseUrl: BASE_URL,
          instanceName: 'test-instance',
          discovery: 'manual',
          kind: 'lan',
          lastSeenAt: 1,
          tlsFingerprint: FINGERPRINT,
        },
      ]),
    );
    const fake = createFakePlatform();

    const outcome = await saveCredentialsAndRetry(
      { storage, secrets, platform: fake.platform },
      'src-1',
      'admin',
      PASSWORD,
    );

    expect(outcome.status).toBe('connected');
    expect(fake.trust()?.isTrusted(HOST, FINGERPRINT)).toBe(true);
  });
});