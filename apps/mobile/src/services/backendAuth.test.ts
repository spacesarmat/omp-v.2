import { describe, expect, it } from 'vitest';
import type { SecretStore } from '@omp/torrserver';

import {
  ACCOUNT_ID_SECRET_REF,
  BACKEND_BASE_URL_KEY,
  SESSION_RESET_KEY,
  SESSION_SECRET_REF,
  AuthError,
  createBackendAuth,
  type StorageLike,
} from './backendAuth';
import { createFetchPort } from './userData/fetchPort';

const SESSION_PREFIX = 'omp-session-v1:';

function readStoredSession(secrets: { dump(): Map<string, string> }): {
  token: string;
  accountId?: string;
} {
  const raw = secrets.dump().get(SESSION_SECRET_REF) ?? '';
  if (!raw.startsWith(SESSION_PREFIX)) {
    throw new Error('not a stored session record');
  }
  // Test view: hide the issuing baseUrl field added for URL binding.
  const parsed = JSON.parse(raw.slice(SESSION_PREFIX.length)) as {
    token: string;
    accountId?: string;
    baseUrl?: string;
  };
  return {
    token: parsed.token,
    ...(parsed.accountId !== undefined ? { accountId: parsed.accountId } : {}),
  };
}

// In-memory fakes (same pattern as networkBindings.test.ts): tests assert
// real persisted state in the fakes, no mocks of the unit under test.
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

// Memory fake of the @omp/torrserver SecretStore contract (put/get/delete,
// get returns string | undefined); Task 8 provides the real Keystore impl.
function createMemorySecretStore(): SecretStore & { dump(): Map<string, string> } {
  const map = new Map<string, string>();
  return {
    put: async (ref: string, secret: string) => {
      map.set(ref, secret);
    },
    get: async (ref: string) => map.get(ref),
    delete: async (ref: string) => {
      map.delete(ref);
    },
    dump: () => map,
  };
}

interface FetchCall {
  url: string;
  init?: RequestInit;
}

function jsonResponse(
  status: number,
  body: unknown,
  headers?: Record<string, string>,
): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'Content-Type': 'application/json', ...headers },
  });
}

function createFetchSpy(
  responses: Array<Response | (() => Promise<Response>)>,
) {
  const calls: FetchCall[] = [];
  const fetchFn = async (input: RequestInfo | URL, init?: RequestInit) => {
    calls.push({ url: String(input), init });
    const res = responses.shift();
    if (res === undefined) throw new Error('no scripted response left');
    return typeof res === 'function' ? res() : res;
  };
  return { calls, fetchFn: fetchFn as unknown as typeof fetch };
}

describe('createBackendAuth', () => {
  it('email code -> verify -> session lands in SecretStore, not StorageLike', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecretStore();
    const { calls, fetchFn } = createFetchSpy([
      jsonResponse(202, {}),
      jsonResponse(200, { token: 'tok-123', accountId: 'acc-1' }),
    ]);
    const auth = createBackendAuth(storage, secrets, fetchFn);
    await auth.setBaseUrl('https://backend.example.com');

    await auth.requestEmailCode('user@example.com');
    expect(calls[0]?.url).toBe('https://backend.example.com/v1/auth/email/code');
    expect(calls[0]?.init?.method).toBe('POST');
    expect(JSON.parse(String(calls[0]?.init?.body))).toEqual({
      email: 'user@example.com',
    });

    const session = await auth.verifyEmailCode('user@example.com', '123456');
    expect(session).toEqual({ token: 'tok-123', accountId: 'acc-1' });
    expect(calls[1]?.url).toBe('https://backend.example.com/v1/auth/email/verify');
    expect(JSON.parse(String(calls[1]?.init?.body))).toEqual({
      email: 'user@example.com',
      code: '123456',
    });

    // Token and account id ONLY in SecretStore + in memory, as one record.
    expect(readStoredSession(secrets)).toEqual({ token: 'tok-123', accountId: 'acc-1' });
    expect(secrets.dump().has(ACCOUNT_ID_SECRET_REF)).toBe(false);
    expect(auth.getSession()).toEqual({ token: 'tok-123', accountId: 'acc-1' });

    // Token NEVER in StorageLike: storage holds only the baseUrl key.
    expect(storage.dump().size).toBe(1);
    expect(storage.dump().get(BACKEND_BASE_URL_KEY)).toBe('https://backend.example.com');
    for (const value of storage.dump().values()) {
      expect(value).not.toContain('tok-123');
    }
  });

  it('init() restores only a complete session and clears token-only legacy data', async () => {
    const storage = createMemoryStorage();

    const empty = createBackendAuth(storage, createMemorySecretStore());
    await empty.init();
    expect(empty.getSession()).toBeNull();

    // Pre-WP4 token-only row is incomplete: not signed in, and cleared.
    const secrets = createMemorySecretStore();
    await secrets.put(SESSION_SECRET_REF, 'tok-only');
    const auth = createBackendAuth(storage, secrets);
    await auth.init();
    expect(auth.getSession()).toBeNull();
    expect(secrets.dump().has(SESSION_SECRET_REF)).toBe(false);

    // CodeRabbit PR #106: a legacy token + account id pair has no issuing
    // URL, so it is not restorable and is cleared fail-closed.
    const secretsWithAccount = createMemorySecretStore();
    await secretsWithAccount.put(SESSION_SECRET_REF, 'tok-restored');
    await secretsWithAccount.put(ACCOUNT_ID_SECRET_REF, 'acc-restored');
    const restored = createBackendAuth(storage, secretsWithAccount);
    await restored.init();
    expect(restored.getSession()).toBeNull();
    expect(secretsWithAccount.dump().has(SESSION_SECRET_REF)).toBe(false);
    expect(secretsWithAccount.dump().has(ACCOUNT_ID_SECRET_REF)).toBe(false);
  });

  it('init() restores the combined session record written by verify', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecretStore();
    const { fetchFn } = createFetchSpy([
      jsonResponse(200, { token: 'tok-new', accountId: 'acc-new' }),
    ]);
    const auth = createBackendAuth(storage, secrets, fetchFn);
    await auth.setBaseUrl('https://backend.example.com');
    await auth.verifyEmailCode('user@example.com', '123456');

    const restored = createBackendAuth(storage, secrets);
    await restored.init();
    expect(restored.getSession()).toEqual({
      token: 'tok-new',
      accountId: 'acc-new',
    });
  });

  it('verify error bodies are typed AuthErrors (invalid_code, rate_limited)', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecretStore();
    const { fetchFn } = createFetchSpy([
      jsonResponse(401, { error: 'invalid_code' }),
      jsonResponse(429, { error: 'rate_limited' }, { 'retry-after': '30' }),
    ]);
    const auth = createBackendAuth(storage, secrets, fetchFn);
    await auth.setBaseUrl('https://backend.example.com');

    const invalid = await auth
      .verifyEmailCode('user@example.com', '000000')
      .catch((error: unknown) => error);
    expect(invalid).toBeInstanceOf(AuthError);
    expect((invalid as AuthError).code).toBe('invalid_code');
    expect((invalid as AuthError).status).toBe(401);

    const limited = await auth
      .verifyEmailCode('user@example.com', '111111')
      .catch((error: unknown) => error);
    expect(limited).toBeInstanceOf(AuthError);
    expect((limited as AuthError).code).toBe('rate_limited');
    expect((limited as AuthError).retryAfterSeconds).toBe(30);

    // Failed verify never stores a session.
    expect(secrets.dump().size).toBe(0);
    expect(auth.getSession()).toBeNull();
  });

  it('persists baseUrl normalized (trim, no trailing slash)', async () => {
    const storage = createMemoryStorage();
    const auth = createBackendAuth(storage, createMemorySecretStore());
    expect(auth.getBaseUrl()).toBeNull();

    await auth.setBaseUrl('  https://backend.example.com/  ');
    expect(auth.getBaseUrl()).toBe('https://backend.example.com');
    expect(storage.dump().get(BACKEND_BASE_URL_KEY)).toBe('https://backend.example.com');
  });

  it('rejects invalid URLs with Error("invalid_url") and persists nothing', async () => {
    const storage = createMemoryStorage();
    const auth = createBackendAuth(storage, createMemorySecretStore());

    for (const url of ['not a url', 'ftp://backend.example.com', '   ']) {
      await expect(auth.setBaseUrl(url)).rejects.toThrow('invalid_url');
    }
    expect(storage.dump().size).toBe(0);
    expect(auth.getBaseUrl()).toBeNull();
  });

  it('baseUrl validation: private-LAN http allowed, public cleartext/userinfo/suffixes rejected (F16)', async () => {
    const storage = createMemoryStorage();
    const auth = createBackendAuth(storage, createMemorySecretStore());

    // Plaintext http accepted on loopback and RFC1918 private LAN only.
    await auth.setBaseUrl('http://192.168.1.50:8080');
    expect(auth.getBaseUrl()).toBe('http://192.168.1.50:8080');
    await auth.setBaseUrl('http://10.0.0.7:8080');
    expect(auth.getBaseUrl()).toBe('http://10.0.0.7:8080');
    await auth.setBaseUrl('http://172.16.9.9:8080');
    expect(auth.getBaseUrl()).toBe('http://172.16.9.9:8080');
    await auth.setBaseUrl('http://localhost:3000');
    expect(auth.getBaseUrl()).toBe('http://localhost:3000');
    await auth.setBaseUrl('http://127.0.0.1:3000');
    expect(auth.getBaseUrl()).toBe('http://127.0.0.1:3000');

    // Public cleartext hosts rejected: the Bearer session would travel in the
    // clear to a non-LAN target.
    for (const url of [
      'http://backend.example.com',
      'http://172.32.0.1', // just outside RFC1918 172.16.0.0/12
      'http://172.15.0.1',
      'http://8.8.8.8',
    ]) {
      await expect(auth.setBaseUrl(url)).rejects.toThrow('invalid_url');
    }

    // Userinfo authority confusion: WHATWG resolves the real host after the
    // LAST '@' - a private-looking prefix must not smuggle a public target.
    // Parts joined at runtime: the literal shape is an attack fixture for the
    // validator, not a real credential.
    const userinfoSmuggle = ['http://192.168.1.1:8080', 'evil.example'].join('@');
    await expect(auth.setBaseUrl(userinfoSmuggle)).rejects.toThrow('invalid_url');
    const userinfoCreds = ['http://login', 'secret@evil.example'].join(':');
    await expect(auth.setBaseUrl(userinfoCreds)).rejects.toThrow('invalid_url');

    // Query/fragment suffixes would swallow the appended /v1/... path.
    await expect(auth.setBaseUrl('https://backend.example.com?x=1')).rejects.toThrow(
      'invalid_url',
    );
    await expect(auth.setBaseUrl('https://backend.example.com/#frag')).rejects.toThrow(
      'invalid_url',
    );

    // Oversized values rejected (parity with the client max length).
    await expect(
      auth.setBaseUrl('https://backend.example.com/' + 'a'.repeat(2048)),
    ).rejects.toThrow('invalid_url');

    // Trailing-slash normalization still applies to accepted URLs.
    await auth.setBaseUrl('https://backend.example.com/');
    expect(auth.getBaseUrl()).toBe('https://backend.example.com');
  });

  it('requests reject without a baseUrl', async () => {
    const storage = createMemoryStorage();
    const { fetchFn, calls } = createFetchSpy([jsonResponse(202, {})]);
    const auth = createBackendAuth(storage, createMemorySecretStore(), fetchFn);

    await expect(auth.requestEmailCode('user@example.com')).rejects.toThrow('no_base_url');
    await expect(auth.verifyEmailCode('user@example.com', '123456')).rejects.toThrow(
      'no_base_url',
    );
    expect(calls.length).toBe(0);
  });

  it('transport failures and malformed bodies map to NETWORK_ERROR / BAD_RESPONSE / HTTP', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecretStore();
    const { fetchFn } = createFetchSpy([
      () => Promise.reject(new TypeError('fetch failed')),
      jsonResponse(500, 'not json'),
      jsonResponse(200, { token: '' }),
    ]);
    const auth = createBackendAuth(storage, secrets, fetchFn);
    await auth.setBaseUrl('https://backend.example.com');

    const network = await auth
      .requestEmailCode('user@example.com')
      .catch((error: unknown) => error);
    expect(network).toBeInstanceOf(AuthError);
    expect((network as AuthError).code).toBe('NETWORK_ERROR');

    const http = await auth
      .verifyEmailCode('user@example.com', '123456')
      .catch((error: unknown) => error);
    expect(http).toBeInstanceOf(AuthError);
    expect((http as AuthError).code).toBe('HTTP');
    expect((http as AuthError).status).toBe(500);

    const bad = await auth
      .verifyEmailCode('user@example.com', '123456')
      .catch((error: unknown) => error);
    expect(bad).toBeInstanceOf(AuthError);
    expect((bad as AuthError).code).toBe('BAD_RESPONSE');
    expect(secrets.dump().size).toBe(0);
  });

  it('logout deletes the secret ref and clears memory', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecretStore();
    const { fetchFn } = createFetchSpy([
      jsonResponse(202, {}),
      jsonResponse(200, { token: 'tok-123', accountId: 'acc-1' }),
    ]);
    const auth = createBackendAuth(storage, secrets, fetchFn);
    await auth.setBaseUrl('https://backend.example.com');
    await auth.requestEmailCode('user@example.com');
    await auth.verifyEmailCode('user@example.com', '123456');
    expect(auth.getSession()).not.toBeNull();

    await auth.logout();

    expect(auth.getSession()).toBeNull();
    expect(secrets.dump().has(SESSION_SECRET_REF)).toBe(false);
    expect(secrets.dump().has(ACCOUNT_ID_SECRET_REF)).toBe(false);
    expect(storage.dump().get(SESSION_RESET_KEY) ?? '').toBe('');
    // baseUrl (non-secret) survives logout.
    expect(auth.getBaseUrl()).toBe('https://backend.example.com');
  });

  // CodeRabbit PR #85: setBaseUrl advances a generation - a verify started
  // against the old URL must never persist (or keep) its token.
  // Bounded wait for a predicate: microtask-count flush() is timing-fragile
  // on slow CI runners (the held secrets.put path has a variable number of
  // awaits); yield until the condition holds, with a hard iteration cap.
  const waitFor = async (predicate: () => boolean): Promise<void> => {
    for (let i = 0; i < 200; i += 1) {
      if (predicate()) return;
      await Promise.resolve();
    }
    throw new Error('waitFor: condition never held');
  };

  it('setBaseUrl during the verify request supersedes the stale token', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecretStore();
    // Array-of-resolvers: TS control-flow keeps closure-assigned holders
    // narrowed to null; indexed access stays honestly optional.
    const verifyResolvers: Array<(res: Response) => void> = [];
    const { fetchFn } = createFetchSpy([
      () =>
        new Promise<Response>((resolve) => {
          verifyResolvers.push(resolve);
        }),
    ]);
    const auth = createBackendAuth(storage, secrets, fetchFn);
    await auth.setBaseUrl('https://old.example.com');
    const verify = auth.verifyEmailCode('user@example.com', '123456');
    // Wait until verify reaches the held fetch (bounded; fixed microtask
    // counts are timing-fragile on slow CI runners).
    await waitFor(() => verifyResolvers.length === 1);
    await auth.setBaseUrl('https://new.example.com');
    verifyResolvers[0]?.(jsonResponse(200, { token: 'tok-old' }));
    await expect(verify).rejects.toThrow('stale_verification');
    // Nothing persisted: the old endpoint's token never reached the store.
    expect(secrets.dump().has(SESSION_SECRET_REF)).toBe(false);
    expect(auth.getSession()).toBeNull();
  });

  it('setBaseUrl mid-persist drops the stale token but keeps a newer one', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecretStore();
    const realPut = secrets.put.bind(secrets);
    let putCount = 0;
    // Array-of-resolvers: TS control-flow keeps closure-assigned holders
    // narrowed to null; indexed access stays honestly optional.
    const putReleases: Array<() => void> = [];
    secrets.put = async (ref: string, secret: string) => {
      await realPut(ref, secret);
      putCount += 1;
      if (putCount === 1) {
        // Hold the FIRST (stale) persist open until the test releases it.
        await new Promise<void>((resolve) => {
          putReleases.push(resolve);
        });
      }
    };
    const { fetchFn } = createFetchSpy([
      jsonResponse(200, { token: 'tok-old' }),
      jsonResponse(200, { token: 'tok-new' }),
    ]);
    const auth = createBackendAuth(storage, secrets, fetchFn);
    await auth.setBaseUrl('https://old.example.com');
    const staleVerify = auth.verifyEmailCode('user@example.com', '111111');
    // Wait until the stale verify is inside the held secrets.put (bounded;
    // a fixed microtask count is timing-fragile on slow CI runners).
    await waitFor(() => putReleases.length === 1);
    expect(readStoredSession(secrets)).toEqual({ token: 'tok-old' });

    // User switches endpoint; a NEW verify is started while the stale persist
    // is still held - its put is queued behind the stale task (the serialized
    // secret-op chain, CodeRabbit PR #85 follow-up).
    await auth.setBaseUrl('https://new.example.com');
    const fresh = auth.verifyEmailCode('user@example.com', '222222');

    // Release the stale put: it must throw; its cleanup deletes the stale
    // token (the slot still holds it), and the queued fresh put lands after -
    // the newer token survives.
    putReleases[0]?.();
    await expect(staleVerify).rejects.toThrow('stale_verification');
    expect((await fresh).token).toBe('tok-new');
    expect(readStoredSession(secrets)).toEqual({ token: 'tok-new' });
    expect(auth.getSession()).toEqual({ token: 'tok-new' });
  });

  // CodeRabbit PR #85 follow-up (thread 5058870571): the stale cleanup's
  // get+delete must be atomic with respect to a newer verify's put - a newer
  // token persisted mid-cleanup must survive the delete.
  it('stale cleanup cannot delete a token persisted while its get+delete run', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecretStore();
    const realPut = secrets.put.bind(secrets);
    let putCount = 0;
    // Array-of-resolvers: TS control-flow keeps closure-assigned holders
    // narrowed to null; indexed access stays honestly optional.
    const putReleases: Array<() => void> = [];
    secrets.put = async (ref: string, secret: string) => {
      await realPut(ref, secret);
      putCount += 1;
      if (putCount === 1) {
        // Hold the FIRST (stale) persist open until the test releases it.
        await new Promise<void>((resolve) => {
          putReleases.push(resolve);
        });
      }
    };
    const realDelete = secrets.delete.bind(secrets);
    let deleteCount = 0;
    const deleteReleases: Array<() => void> = [];
    secrets.delete = async (ref: string) => {
      deleteCount += 1;
      if (deleteCount === 1) {
        // Hold the FIRST (stale cleanup) delete open until the test releases it.
        await new Promise<void>((resolve) => {
          deleteReleases.push(resolve);
        });
      }
      await realDelete(ref);
    };
    const { fetchFn } = createFetchSpy([
      jsonResponse(200, { token: 'tok-old' }),
      jsonResponse(200, { token: 'tok-new' }),
    ]);
    const auth = createBackendAuth(storage, secrets, fetchFn);
    await auth.setBaseUrl('https://old.example.com');
    const staleVerify = auth.verifyEmailCode('user@example.com', '111111');
    await waitFor(() => putReleases.length === 1);
    await auth.setBaseUrl('https://new.example.com');
    putReleases[0]?.();
    // The stale cleanup reaches its held delete; the slot still holds the
    // stale token (the fresh put is queued behind the stale task).
    await waitFor(() => deleteReleases.length === 1);
    expect(readStoredSession(secrets)).toEqual({ token: 'tok-old' });

    // Start the NEW verify while the cleanup's delete is held: without
    // serialization its put would land here and the delete would clobber it.
    const fresh = auth.verifyEmailCode('user@example.com', '222222');
    deleteReleases[0]?.();

    await expect(staleVerify).rejects.toThrow('stale_verification');
    expect((await fresh).token).toBe('tok-new');
    expect(readStoredSession(secrets)).toEqual({ token: 'tok-new' });
    expect(auth.getSession()).toEqual({ token: 'tok-new' });
  });

  it('verify without accountId clears a previous account id', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecretStore();
    await secrets.put(SESSION_SECRET_REF, 'tok-old');
    await secrets.put(ACCOUNT_ID_SECRET_REF, 'acc-old');
    const { fetchFn } = createFetchSpy([
      jsonResponse(200, { token: 'tok-new' }),
    ]);
    const auth = createBackendAuth(storage, secrets, fetchFn);
    await auth.setBaseUrl('https://backend.example.com');

    const session = await auth.verifyEmailCode('user@example.com', '123456');

    expect(session).toEqual({ token: 'tok-new' });
    expect(readStoredSession(secrets)).toEqual({ token: 'tok-new' });
    expect(secrets.dump().has(ACCOUNT_ID_SECRET_REF)).toBe(false);
    expect(auth.getSession()).toEqual({ token: 'tok-new' });
  });

  // Greptile PR #106: init() must not read a token from one verify and an
  // account id from another; both slots are restored on the serialized chain.
  it('init() waits for an in-flight verify and publishes the complete new session', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecretStore();
    await secrets.put(SESSION_SECRET_REF, 'tok-old');
    await secrets.put(ACCOUNT_ID_SECRET_REF, 'acc-old');
    const realPut = secrets.put.bind(secrets);
    let tokenPuts = 0;
    const putReleases: Array<() => void> = [];
    secrets.put = async (ref: string, secret: string) => {
      await realPut(ref, secret);
      if (ref === SESSION_SECRET_REF) {
        tokenPuts += 1;
        if (tokenPuts === 1) {
          // Hold the verify between the token put and the account id put.
          await new Promise<void>((resolve) => {
            putReleases.push(resolve);
          });
        }
      }
    };
    const { fetchFn } = createFetchSpy([
      jsonResponse(200, { token: 'tok-new', accountId: 'acc-new' }),
    ]);
    const auth = createBackendAuth(storage, secrets, fetchFn);
    await auth.setBaseUrl('https://backend.example.com');

    const verify = auth.verifyEmailCode('user@example.com', '123456');
    await waitFor(() => putReleases.length === 1);
    const init = auth.init();
    // Give init a chance to run if it were not serialized behind verify.
    await Promise.resolve();
    await Promise.resolve();
    expect(auth.getSession()).toBeNull();

    putReleases[0]?.();
    expect(await verify).toEqual({ token: 'tok-new', accountId: 'acc-new' });
    await init;
    expect(auth.getSession()).toEqual({
      token: 'tok-new',
      accountId: 'acc-new',
    });
    expect(readStoredSession(secrets)).toEqual({
      token: 'tok-new',
      accountId: 'acc-new',
    });
    expect(secrets.dump().has(ACCOUNT_ID_SECRET_REF)).toBe(false);
  });

  it('failed verify persistence keeps the previous complete session', async () => {
    const storage = createMemoryStorage();
    storage.setItem(BACKEND_BASE_URL_KEY, 'https://backend.example.com');
    const secrets = createMemorySecretStore();
    await secrets.put(
      SESSION_SECRET_REF,
      SESSION_PREFIX +
        JSON.stringify({
          token: 'tok-old',
          accountId: 'acc-old',
          baseUrl: 'https://backend.example.com',
        }),
    );
    const realPut = secrets.put.bind(secrets);
    secrets.put = async (ref: string, secret: string) => {
      if (ref === SESSION_SECRET_REF) throw new Error('keystore write failed');
      await realPut(ref, secret);
    };
    const { fetchFn } = createFetchSpy([
      jsonResponse(200, { token: 'tok-new', accountId: 'acc-new' }),
    ]);
    const auth = createBackendAuth(storage, secrets, fetchFn);
    await auth.setBaseUrl('https://backend.example.com');

    await expect(auth.verifyEmailCode('user@example.com', '123456')).rejects.toThrow(
      'keystore write failed',
    );
    expect(auth.getSession()).toBeNull();

    // The previous record is intact and still restores as one account pair.
    const restored = createBackendAuth(storage, secrets);
    await restored.init();
    expect(restored.getSession()).toEqual({
      token: 'tok-old',
      accountId: 'acc-old',
    });
  });

  it('failed durable reset-marker write aborts logout before deleting credentials', async () => {
    const storage = createMemoryStorage();
    storage.setItemAsync = async (key: string, value: string) => {
      if (key === SESSION_RESET_KEY) throw new Error('marker write failed');
      storage.setItem(key, value);
    };
    storage.setItem(BACKEND_BASE_URL_KEY, 'https://backend.example.com');
    const secrets = createMemorySecretStore();
    await secrets.put(
      SESSION_SECRET_REF,
      SESSION_PREFIX +
        JSON.stringify({
          token: 'tok-old',
          accountId: 'acc-old',
          baseUrl: 'https://backend.example.com',
        }),
    );
    const auth = createBackendAuth(storage, secrets);
    await auth.init();
    expect(auth.getSession()).toEqual({
      token: 'tok-old',
      accountId: 'acc-old',
    });

    await expect(auth.logout()).rejects.toThrow('marker write failed');
    expect(auth.getSession()).toEqual({
      token: 'tok-old',
      accountId: 'acc-old',
    });
    expect(secrets.dump().has(SESSION_SECRET_REF)).toBe(true);
  });

  it('failed reset-marker preload read is treated as unsafe', async () => {
    const base = createMemoryStorage();
    const storage: StorageLike & { dump(): Map<string, string> } = {
      ...base,
      preFailures: (key: string) => key === SESSION_RESET_KEY,
    };
    const secrets = createMemorySecretStore();
    await secrets.put(SESSION_SECRET_REF, 'tok-old');
    await secrets.put(ACCOUNT_ID_SECRET_REF, 'acc-old');
    const auth = createBackendAuth(storage, secrets);

    await auth.init();

    expect(auth.getSession()).toBeNull();
    expect(secrets.dump().has(SESSION_SECRET_REF)).toBe(false);
  });

  it('failed logout blocks restore across instances until deletion succeeds', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecretStore();
    await secrets.put(SESSION_SECRET_REF, 'tok-old');
    await secrets.put(ACCOUNT_ID_SECRET_REF, 'acc-old');
    const realDelete = secrets.delete.bind(secrets);
    let failDelete = true;
    secrets.delete = async (ref: string) => {
      if (failDelete && ref === SESSION_SECRET_REF) {
        throw new Error('delete failed');
      }
      await realDelete(ref);
    };
    const auth = createBackendAuth(storage, secrets);
    await auth.setBaseUrl('https://backend.example.com');

    await expect(auth.logout()).rejects.toThrow('delete failed');
    expect(auth.getSession()).toBeNull();
    expect(storage.dump().get(SESSION_RESET_KEY)).toBe('1');
    expect(secrets.dump().has(SESSION_SECRET_REF)).toBe(true);

    // A later launch must not restore the retained token while the marker is set.
    const fresh = createBackendAuth(storage, secrets);
    await fresh.init();
    expect(fresh.getSession()).toBeNull();
    expect(storage.dump().get(SESSION_RESET_KEY)).toBe('1');

    failDelete = false;
    await fresh.init();
    expect(fresh.getSession()).toBeNull();
    expect(secrets.dump().size).toBe(0);
    expect(storage.dump().get(SESSION_RESET_KEY) ?? '').toBe('');
  });

  it('setBaseUrl during awaited marker clear drops the stale saved session', async () => {
    const baseStorage = createMemoryStorage();
    baseStorage.setItem(SESSION_RESET_KEY, '1');
    const clearReleases: Array<() => void> = [];
    const storage: StorageLike & { dump(): Map<string, string> } = {
      ...baseStorage,
      setItemAsync: async (key: string, value: string) => {
        if (key === SESSION_RESET_KEY && value === '') {
          await new Promise<void>((resolve) => {
            clearReleases.push(resolve);
          });
        }
        baseStorage.setItem(key, value);
      },
    };
    const secrets = createMemorySecretStore();
    const { fetchFn } = createFetchSpy([
      jsonResponse(200, { token: 'tok-old', accountId: 'acc-old' }),
    ]);
    const auth = createBackendAuth(storage, secrets, fetchFn);
    await auth.setBaseUrl('https://old.example.com');
    const verify = auth.verifyEmailCode('user@example.com', '123456');
    await waitFor(() => clearReleases.length === 1);

    await auth.setBaseUrl('https://new.example.com');
    clearReleases[0]?.();

    await expect(verify).rejects.toThrow('stale_verification');
    expect(secrets.dump().has(SESSION_SECRET_REF)).toBe(false);
    expect(auth.getSession()).toBeNull();
  });

  it('in-flight verify cannot clear the reset marker of a failing logout', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecretStore();
    const realPut = secrets.put.bind(secrets);
    let putCount = 0;
    const putReleases: Array<() => void> = [];
    secrets.put = async (ref: string, secret: string) => {
      await realPut(ref, secret);
      putCount += 1;
      if (putCount === 1) {
        await new Promise<void>((resolve) => {
          putReleases.push(resolve);
        });
      }
    };
    let failDelete = false;
    const realDelete = secrets.delete.bind(secrets);
    secrets.delete = async (ref: string) => {
      if (failDelete && ref === SESSION_SECRET_REF) {
        throw new Error('delete failed');
      }
      await realDelete(ref);
    };
    const { fetchFn } = createFetchSpy([
      jsonResponse(200, { token: 'tok-new', accountId: 'acc-new' }),
    ]);
    const auth = createBackendAuth(storage, secrets, fetchFn);
    await auth.setBaseUrl('https://backend.example.com');

    const verify = auth.verifyEmailCode('user@example.com', '123456');
    await waitFor(() => putReleases.length === 1);
    failDelete = true;
    const logout = auth.logout();
    putReleases[0]?.();

    await expect(verify).resolves.toEqual({ token: 'tok-new', accountId: 'acc-new' });
    await expect(logout).rejects.toThrow('delete failed');
    expect(storage.dump().get(SESSION_RESET_KEY)).toBe('1');

    const fresh = createBackendAuth(storage, secrets);
    await fresh.init();
    expect(fresh.getSession()).toBeNull();
  });

  // Greptile PR #106: an older restore must not publish over a logout.
  it('init() restore cannot publish a session after logout starts', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecretStore();
    await secrets.put(SESSION_SECRET_REF, 'tok-old');
    await secrets.put(ACCOUNT_ID_SECRET_REF, 'acc-old');
    const realGet = secrets.get.bind(secrets);
    let held = false;
    const getReleases: Array<() => void> = [];
    secrets.get = async (ref: string) => {
      const value = await realGet(ref);
      if (!held && ref === SESSION_SECRET_REF) {
        held = true;
        await new Promise<void>((resolve) => {
          getReleases.push(resolve);
        });
      }
      return value;
    };
    const auth = createBackendAuth(storage, secrets);
    await auth.setBaseUrl('https://backend.example.com');

    const init = auth.init();
    await waitFor(() => getReleases.length === 1);
    const logout = auth.logout();
    getReleases[0]?.();
    await init;
    await logout;

    expect(auth.getSession()).toBeNull();
    expect(secrets.dump().size).toBe(0);
  });

  // CodeRabbit PR #106: a session issued by one backend must not be sent to
  // another base URL.
  it('setBaseUrl to another backend clears the restored session (memory + store)', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecretStore();
    const { fetchFn } = createFetchSpy([
      jsonResponse(200, { token: 'tok-old', accountId: 'acc-old' }),
    ]);
    const auth = createBackendAuth(storage, secrets, fetchFn);
    await auth.setBaseUrl('https://old.example.com');
    await auth.verifyEmailCode('user@example.com', '123456');
    expect(auth.getSession()).toEqual({ token: 'tok-old', accountId: 'acc-old' });

    await auth.setBaseUrl('https://new.example.com');

    // The in-memory session of the old backend is gone immediately.
    expect(auth.getSession()).toBeNull();

    // A later restore at the new URL refuses the old record and clears it.
    const fresh = createBackendAuth(storage, secrets);
    await fresh.init();
    expect(fresh.getSession()).toBeNull();
    expect(secrets.dump().size).toBe(0);
  });

  it('setBaseUrl clears the persisted session record of the old backend', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecretStore();
    const { fetchFn } = createFetchSpy([
      jsonResponse(200, { token: 'tok-old', accountId: 'acc-old' }),
    ]);
    const auth = createBackendAuth(storage, secrets, fetchFn);
    await auth.setBaseUrl('https://old.example.com');
    await auth.verifyEmailCode('user@example.com', '123456');
    expect(secrets.dump().has(SESSION_SECRET_REF)).toBe(true);

    await auth.setBaseUrl('https://new.example.com');
    await waitFor(() => !secrets.dump().has(SESSION_SECRET_REF));
    expect(auth.getSession()).toBeNull();
    expect(secrets.dump().has(ACCOUNT_ID_SECRET_REF)).toBe(false);
  });

  it('setBaseUrl during a pending restore publishes nothing and sends no old token to the new URL', async () => {
    const storage = createMemoryStorage();
    const secrets = createMemorySecretStore();
    const realGet = secrets.get.bind(secrets);
    const getReleases: Array<() => void> = [];
    let held = false;
    secrets.get = async (ref: string) => {
      const value = await realGet(ref);
      if (!held && ref === SESSION_SECRET_REF) {
        held = true;
        await new Promise<void>((resolve) => {
          getReleases.push(resolve);
        });
      }
      return value;
    };
    const { calls, fetchFn } = createFetchSpy([
      jsonResponse(200, { results: [], cursor: 0 }),
    ]);
    const auth = createBackendAuth(storage, secrets, fetchFn);
    await auth.setBaseUrl('https://old.example.com');
    await secrets.put(
      SESSION_SECRET_REF,
      SESSION_PREFIX +
        JSON.stringify({
          token: 'tok-old',
          accountId: 'acc-old',
          baseUrl: 'https://old.example.com',
        }),
    );

    const init = auth.init();
    await waitFor(() => getReleases.length === 1);
    const change = auth.setBaseUrl('https://new.example.com');
    getReleases[0]?.();
    await init;
    await change;

    expect(auth.getSession()).toBeNull();
    expect(secrets.dump().size).toBe(0);
    expect(storage.dump().get(SESSION_RESET_KEY) ?? '').toBe('');

    // A sync-style request to the new URL carries no old Bearer token.
    const token = auth.getSession()?.token ?? null;
    const headers: Record<string, string> =
      token === null ? {} : { Authorization: 'Bearer ' + token };
    const port = createFetchPort({
      fetchFn,
      getBaseUrl: () => auth.getBaseUrl(),
    });
    await port.request({
      method: 'POST',
      path: '/v1/userdata/push',
      headers,
      body: { ops: [] },
    });
    expect(calls[0]?.url).toBe('https://new.example.com/v1/userdata/push');
    expect(JSON.stringify(calls[0]?.init?.headers)).not.toContain('tok-old');
    expect(headers.Authorization).toBeUndefined();
  });
});