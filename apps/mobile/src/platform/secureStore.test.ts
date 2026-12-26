// Secure store tests (plan task 8). The Keystore TurboModule does not exist
// in the plain-Node vitest environment, so the platform library
// (react-native-keychain) is mocked with a fake that mirrors the library
// contract verified against the installed 11.0.0 sources: entries keyed by
// `service`, getGenericPassword resolves `false` when nothing is stored,
// setGenericPassword resolves `false` on write failure. The fake records the
// calls, so assertions cover real behavior (ref -> service keying, secret
// round-trip, delete, overwrite, failure policy) - no mocks of the unit
// under test (same pattern as backendAuth.test.ts / torrserverDiscovery.test).
import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { SecretStore } from '@omp/torrserver';

const fake = vi.hoisted(() => {
  const entries = new Map<string, { username: string; password: string }>();
  const calls: Array<{
    method: string;
    service?: string;
    username?: string;
    password?: string;
  }> = [];
  const state = { failSet: false };
  return { entries, calls, state };
});

vi.mock('react-native-keychain', () => {
  const { entries, calls, state } = fake;
  return {
    setGenericPassword: (
      username: string,
      password: string,
      options?: { service?: string },
    ) => {
      const service = options?.service ?? 'default';
      calls.push({ method: 'set', service, username, password });
      if (state.failSet) return Promise.resolve(false);
      entries.set(service, { username, password });
      return Promise.resolve({ service, storage: 'mock' });
    },
    getGenericPassword: (options?: { service?: string }) => {
      const service = options?.service ?? 'default';
      calls.push({ method: 'get', service });
      const entry = entries.get(service);
      return Promise.resolve(entry === undefined ? false : entry);
    },
    resetGenericPassword: (options?: { service?: string }) => {
      const service = options?.service ?? 'default';
      calls.push({ method: 'reset', service });
      entries.delete(service);
      return Promise.resolve(true);
    },
  };
});

import { createSecureSecretStore } from './secureStore';

describe('createSecureSecretStore', () => {
  beforeEach(() => {
    fake.entries.clear();
    fake.calls.length = 0;
    fake.state.failSet = false;
  });

  it('put stores the secret and get returns it back', async () => {
    const secrets: SecretStore = await createSecureSecretStore();
    await secrets.put('omp.backend.session', 'tok-123');
    expect(await secrets.get('omp.backend.session')).toBe('tok-123');
    // Real behavior: the ref IS the keychain service key; the secret rides in
    // the password field (username is a fixed constant, not ref-derived).
    const set = fake.calls.find((call) => call.method === 'set');
    expect(set?.service).toBe('omp.backend.session');
    expect(set?.password).toBe('tok-123');
    expect(fake.entries.get('omp.backend.session')?.password).toBe('tok-123');
  });

  it('delete removes the secret; get then returns undefined', async () => {
    const secrets = await createSecureSecretStore();
    await secrets.put('torrserver-source/src-1/password/x', 'pw');
    await secrets.delete('torrserver-source/src-1/password/x');
    expect(await secrets.get('torrserver-source/src-1/password/x')).toBeUndefined();
    expect(fake.entries.has('torrserver-source/src-1/password/x')).toBe(false);
  });

  it('get of an unknown ref returns undefined', async () => {
    const secrets = await createSecureSecretStore();
    expect(await secrets.get('omp.nope')).toBeUndefined();
    expect(fake.entries.size).toBe(0);
  });

  it('put overwrites a previous secret for the same ref', async () => {
    const secrets = await createSecureSecretStore();
    await secrets.put('omp.backend.session', 'first');
    await secrets.put('omp.backend.session', 'second');
    expect(await secrets.get('omp.backend.session')).toBe('second');
    expect(fake.entries.size).toBe(1);
  });

  it('a failed keychain write rejects put (no dangling secretRef)', async () => {
    fake.state.failSet = true;
    const secrets = await createSecureSecretStore();
    await expect(secrets.put('omp.backend.session', 'tok')).rejects.toThrow();
    expect(await secrets.get('omp.backend.session')).toBeUndefined();
  });
});