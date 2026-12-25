// Backend services tests (app-wiring spec Task 6).
import { describe, expect, it } from 'vitest';
import type { HttpPortRequest, HttpPortResponse } from '@omp/userdata-transport';
import { APP_VERSION } from '../version';
import {
  BACKEND_TIMEOUT_MS,
  createBackendServices,
} from './backend';

function makeStorage(): {
  data: Map<string, string>;
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
} {
  const data = new Map<string, string>();
  return {
    data,
    getItem(key: string): string | null {
      return data.get(key) ?? null;
    },
    setItem(key: string, value: string): void {
      data.set(key, value);
    },
  };
}

// Storage whose writes always throw (quota-exceeded / restricted WebView):
// the session still lives in memory, but a persisted clear cannot stick —
// the shared-TV logout hazard (spec section 2). Parameters are omitted: a
// function with fewer params is assignable to StorageLike.
function makeThrowingStorage() {
  return {
    getItem(): string | null {
      return null;
    },
    setItem(): void {
      throw new Error('storage: quota exceeded');
    },
  };
}

interface ControllablePort {
  request: (req: HttpPortRequest) => Promise<HttpPortResponse>;
  calls: HttpPortRequest[];
  setResponse(res: HttpPortResponse): void;
  setReject(err: Error): void;
}

function makePort(): ControllablePort {
  const calls: HttpPortRequest[] = [];
  let response: HttpPortResponse = { status: 200, bodyText: '', headers: {} };
  let rejectWith: Error | null = null;
  return {
    request(req: HttpPortRequest): Promise<HttpPortResponse> {
      calls.push(req);
      if (rejectWith !== null) {
        return Promise.reject(rejectWith);
      }
      return Promise.resolve(response);
    },
    calls,
    setResponse(res: HttpPortResponse): void {
      response = res;
      rejectWith = null;
    },
    setReject(err: Error): void {
      rejectWith = err;
      response = { status: 0, bodyText: '', headers: {} } as HttpPortResponse;
    },
  };
}

const VERIFY_OK: HttpPortResponse = {
  status: 200,
  bodyText: '{"token":"t1","accountId":"a1"}',
  headers: {},
};
const REGISTER_OK: HttpPortResponse = {
  status: 200,
  bodyText: '{"status":"registered","deviceId":"dev-1"}',
  headers: {},
};

describe('createBackendServices', () => {
  it('pins BACKEND_TIMEOUT_MS to 15000', () => {
    expect(BACKEND_TIMEOUT_MS).toBe(15000);
  });

  it('login verifies, saves the session, then registers the device (registration not awaited by login)', async () => {
    const port = makePort();
    const storage = makeStorage();
    const services = createBackendServices({
      storage,
      platform: 'tv',
      port,
      uuid: () => 'test-device-id',
    });
    port.setResponse(VERIFY_OK);
    await expect(services.login('a@b.c', '123456')).resolves.toBeUndefined();
    // session saved immediately after verify (login does NOT await registration)
    expect(services.session.get()).toEqual({
      token: 't1',
      accountId: 'a1',
    });
    // wait for the fire-and-forget registration to complete
    await services.waitForLoginRegistration();
    expect(port.calls).toHaveLength(2);
    expect(port.calls[1]!.method).toBe('POST');
    expect(port.calls[1]!.path).toBe('/v1/devices/register');
    expect(JSON.stringify(port.calls[1]!.body)).toBe(
      JSON.stringify({
        deviceId: 'test-device-id',
        name: 'OMP tv',
        platform: 'tv',
      }),
    );
    // second login re-uses the same persisted device id
    port.setResponse(VERIFY_OK);
    await expect(services.login('a@b.c', '123456')).resolves.toBeUndefined();
    await services.waitForLoginRegistration();
    expect(port.calls[3]!.body).toEqual({
      deviceId: 'test-device-id',
      name: 'OMP tv',
      platform: 'tv',
    });
  });

  it('registration failure does not break login; error is retrievable', async () => {
    const port = makePort();
    const services = createBackendServices({
      storage: makeStorage(),
      platform: 'desktop',
      port,
      uuid: () => 'dev-id-2',
    });
    port.setResponse(VERIFY_OK);
    await expect(services.login('a@b.c', '123456')).resolves.toBeUndefined();
    expect(services.session.get()).not.toBeNull();
    port.setResponse({
      status: 409,
      bodyText: '{"error":"device_account_conflict"}',
      headers: {},
    });
    await services.waitForLoginRegistration();
    expect(services.getRegistrationError()).not.toBeNull();
    await expect(services.waitForLoginRegistration()).resolves.toBeUndefined();
    // retry clears the error
    port.setResponse(REGISTER_OK);
    await services.ensureDeviceRegistered();
    expect(services.getRegistrationError()).toBeNull();
  });

  it('registration network failure does not break login', async () => {
    const port = makePort();
    const services = createBackendServices({
      storage: makeStorage(),
      platform: 'mobile',
      port,
      uuid: () => 'dev-id-3',
    });
    port.setResponse(VERIFY_OK);
    await expect(services.login('a@b.c', '123456')).resolves.toBeUndefined();
    port.setReject(new Error('xhr: network error'));
    await services.waitForLoginRegistration();
    expect(services.getRegistrationError()).not.toBeNull();
    await expect(services.waitForLoginRegistration()).resolves.toBeUndefined();
  });

  it('device-token sessions (QR pairing) skip session-only registration', async () => {
    // Greptile PR #79: a QR-paired session carries a DEVICE token; the
    // startup registration route rejects device tokens with 403, so
    // ensureDeviceRegistered must resolve without a round-trip (the
    // device row was created by approve) - otherwise registrationError
    // blocks sync.start() after every restart.
    const port = makePort();
    const services = createBackendServices({
      storage: makeStorage(),
      platform: 'tv',
      port,
      uuid: () => 'dev-qr-1',
    });
    services.session.set({
      token: 'device-tok',
      accountId: 'a-qr',
      tokenKind: 'device',
    });
    await expect(services.ensureDeviceRegistered()).resolves.toBeUndefined();
    expect(port.calls).toHaveLength(0);
    expect(services.getRegistrationError()).toBeNull();
  });

  it('verify failure throws AuthError and starts neither session nor registration', async () => {
    const port = makePort();
    const services = createBackendServices({
      storage: makeStorage(),
      platform: 'tv',
      port,
      uuid: () => 'dev-id-4',
    });
    port.setResponse({
      status: 401,
      bodyText: '{"error":"invalid_code"}',
      headers: {},
    });
    await expect(
      services.login('a@b.c', 'bad'),
    ).rejects.toMatchObject({ code: 'invalid_code', status: 401 });
    expect(services.session.get()).toBeNull();
    expect(port.calls).toHaveLength(1); // verify only, no register
  });

  it('transport pull uses Bearer token from session and baseUrl prefix', async () => {
    const storage = makeStorage();
    const port = makePort();
    const services = createBackendServices({
      storage,
      platform: 'desktop',
      port,
      uuid: () => 'dev-id-5',
    });
    // seed a session directly through the public store API
    services.session.set({ token: 'seed-token', accountId: 'acc-1' });
    port.setResponse({
      status: 200,
      bodyText: '{"changes":[],"nextCursor":0,"hasMore":false}',
      headers: {},
    });
    await services.transport.pull(0, 10, 0);
    expect(port.calls).toHaveLength(1);
    expect(port.calls[0]!.path).toBe('/v1/sync/pull?cursor=0&limit=10&generation=0');
    expect(port.calls[0]!.headers!.Authorization).toBe('Bearer seed-token');
  });

  it('transport push sends X-Client-Version 0.1.0 (bare semver from APP_VERSION)', async () => {
    const storage = makeStorage();
    const port = makePort();
    const services = createBackendServices({
      storage,
      platform: 'desktop',
      port,
      uuid: () => 'dev-id-6',
    });
    services.session.set({ token: 't2', accountId: 'acc-2' });
    port.setResponse({
      status: 200,
      bodyText: '{"results":[],"cursor":1}',
      headers: {},
    });
    await services.transport.push({ deviceId: 'dev-id-6', cursor: 0, generation: 0, ops: [] });
    expect(port.calls[0]!.headers!['X-Client-Version']).toBe('0.1.0');
    expect(APP_VERSION).toBe('v0.1.0');
  });

  it('push does NOT send X-Client-Version on pull/bootstrap/register (transport contract)', async () => {
    const port = makePort();
    const services = createBackendServices({
      storage: makeStorage(),
      platform: 'desktop',
      port,
      uuid: () => 'dev-id-7',
    });
    services.session.set({ token: 't5', accountId: 'acc-5' });
    port.setResponse({
      status: 200,
      bodyText: '{"changes":[],"nextCursor":0,"hasMore":false}',
      headers: {},
    });
    await services.transport.pull(0, 10, 0);
    expect(port.calls[0]!.headers!['X-Client-Version']).toBeUndefined();
  });

  it('baseUrl is prefixed to transport paths', async () => {
    const storage = makeStorage();
    storage.setItem(
      'omp.config.v1',
      JSON.stringify({ baseUrl: 'http://localhost:8080' }),
    );
    const port = makePort();
    const services = createBackendServices({
      storage,
      platform: 'desktop',
      port,
      uuid: () => 'dev-id-8',
    });
    services.session.set({ token: 't3', accountId: 'acc-3' });
    port.setResponse({
      status: 200,
      bodyText: '{"changes":[],"nextCursor":0,"hasMore":false}',
      headers: {},
    });
    await services.transport.pull(0, 10, 0);
    expect(port.calls[0]!.path).toBe(
      'http://localhost:8080/v1/sync/pull?cursor=0&limit=10&generation=0',
    );
  });

  it('logout with backend calls auth logout (Bearer) and clears session', async () => {
    const port = makePort();
    const storage = makeStorage();
    const services = createBackendServices({
      storage,
      platform: 'desktop',
      port,
      uuid: () => 'dev-id-9',
    });
    services.session.set({ token: 'logout-token', accountId: 'acc-logout' });
    port.setResponse({ status: 204, bodyText: '', headers: {} });
    await expect(services.logout()).resolves.toBeUndefined();
    expect(services.session.get()).toBeNull();
    expect(port.calls).toHaveLength(1);
    expect(port.calls[0]!.path).toBe('/v1/auth/logout');
    expect(port.calls[0]!.headers!.Authorization).toBe('Bearer logout-token');
  });

  it('logout on network failure does not throw and still clears the session', async () => {
    const port = makePort();
    const storage = makeStorage();
    const services = createBackendServices({
      storage,
      platform: 'desktop',
      port,
      uuid: () => 'dev-id-10',
    });
    services.session.set({ token: 't4', accountId: 'acc-4' });
    port.setReject(new Error('xhr: network error'));
    await expect(services.logout()).resolves.toBeUndefined();
    expect(services.session.get()).toBeNull();
  });

  it('logout without session resolves without touching the port', async () => {
    const port = makePort();
    const services = createBackendServices({
      storage: makeStorage(),
      platform: 'desktop',
      port,
      uuid: () => 'dev-id-11',
    });
    await expect(services.logout()).resolves.toBeUndefined();
    expect(port.calls).toHaveLength(0);
  });

  it('logout records the server-revoke failure for the caller to log', async () => {
    const port = makePort();
    const storage = makeStorage();
    const services = createBackendServices({
      storage,
      platform: 'desktop',
      port,
      uuid: () => 'dev-id-12',
    });
    services.session.set({ token: 't5', accountId: 'acc-5' });
    port.setReject(new Error('xhr: network error'));
    await services.logout();
    // spec §2: the fail-safe local clear happened, and the revoke failure is
    // recorded so the UI can log it (getLogoutError is no longer dead code).
    expect(services.session.get()).toBeNull();
    expect(services.getLogoutError()).not.toBeNull();
  });

  it('logout resets the recorded error on a subsequent successful logout', async () => {
    const port = makePort();
    const storage = makeStorage();
    const services = createBackendServices({
      storage,
      platform: 'desktop',
      port,
      uuid: () => 'dev-id-13',
    });
    services.session.set({ token: 't6', accountId: 'acc-6' });
    port.setReject(new Error('xhr: network error'));
    await services.logout();
    expect(services.getLogoutError()).not.toBeNull();
    // A fresh session + a healthy backend: the next logout resets the record.
    services.session.set({ token: 't7', accountId: 'acc-7' });
    port.setResponse({ status: 204, bodyText: '', headers: {} });
    await services.logout();
    expect(services.getLogoutError()).toBeNull();
  });

  it('logout records the storage-clear failure over the server error and still clears the in-memory session', async () => {
    const port = makePort();
    const services = createBackendServices({
      storage: makeThrowingStorage(),
      platform: 'desktop',
      port,
      uuid: () => 'dev-id-14',
    });
    services.session.set({ token: 't8', accountId: 'acc-8' });
    port.setReject(new Error('xhr: network error'));
    await services.logout();
    // The in-memory session is cleared even though the persisted clear failed
    // (sessionStore.clear() nulls the state before attempting the storage
    // write), and the more severe storage failure replaces the recorded
    // server error — the token would otherwise remain on disk (shared-TV).
    expect(services.session.get()).toBeNull();
    const err = services.getLogoutError();
    expect(err).not.toBeNull();
    expect((err as Error).message).toContain('could not be erased');
  });
});
