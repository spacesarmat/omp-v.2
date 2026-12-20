/**
 * Client wire behaviour (design §4-§6): endpoints, Bearer auth, NO_TOKEN
 * fail-fast (owner decision 2026-12-20), X-Client-Version matrix (push-only,
 * bare semver), response shape validation, error delegation.
 */
import { describe, expect, it } from 'vitest';
import { DeviceRegistrationError, UserDataError } from '@omp/userdata';
import { createUserDataTransport, type UserDataTransportOptions } from './client.js';
import { DeviceRegistrationTransportError, UserDataTransportError } from './errors.js';
import type { HttpPort, HttpPortResponse } from './port.js';

interface Call {
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
}

function fakePort(responder: () => HttpPortResponse): { port: HttpPort; calls: Call[] } {
  const calls: Call[] = [];
  const port: HttpPort = {
    request(req) {
      calls.push({ method: req.method, path: req.path, body: req.body, headers: req.headers ?? {} });
      return Promise.resolve(responder());
    },
  };
  return { port, calls };
}

const PUSH_OK: HttpPortResponse = {
  status: 200,
  bodyText: JSON.stringify({ results: [], cursor: 5, generation: 2 }),
  headers: {},
};

const PULL_OK: HttpPortResponse = {
  status: 200,
  bodyText: JSON.stringify({ changes: [], nextCursor: 9, hasMore: false }),
  headers: {},
};

const REG_OK: HttpPortResponse = {
  status: 200,
  bodyText: JSON.stringify({ status: 'registered', deviceId: 'dev-x' }),
  headers: {},
};

const PUSH_REQ = { deviceId: 'dev-1', cursor: 0, generation: 0, ops: [] };

function client(
  port: HttpPort,
  getToken: UserDataTransportOptions['getToken'] = () => 'sess-token',
  clientVersion?: string,
  extra?: Partial<UserDataTransportOptions>,
) {
  return createUserDataTransport({ port, getToken, clientVersion, ...extra });
}

function pushVersionHeader(factoryVersion: string | undefined, optsVersion?: string): Promise<unknown> {
  const { port, calls } = fakePort(() => PUSH_OK);
  return client(port, undefined, factoryVersion)
    .push(PUSH_REQ, optsVersion !== undefined ? { clientVersion: optsVersion } : undefined)
    .then(() => calls[0]?.headers['X-Client-Version']);
}

describe('auth', () => {
  it('sends Bearer token from the provider', () => {
    const { port, calls } = fakePort(() => PUSH_OK);
    return client(port).push(PUSH_REQ).then(() => {
      expect(calls[0]?.headers.Authorization).toBe('Bearer sess-token');
    });
  });

  it('rejects NO_TOKEN without touching the port (owner fail-fast decision)', () => {
    const { port, calls } = fakePort(() => PUSH_OK);
    return client(port, () => null).push(PUSH_REQ).then(
      () => { throw new Error('unreachable: must reject'); },
      (err: unknown) => {
        expect(err).toBeInstanceOf(UserDataTransportError);
        expect((err as UserDataTransportError).code).toBe('NO_TOKEN');
        expect(calls).toHaveLength(0);
      },
    );
  });

  it('accepts async token providers', () => {
    const { port, calls } = fakePort(() => PUSH_OK);
    return client(port, async () => 'async-token').push(PUSH_REQ).then(() => {
      expect(calls[0]?.headers.Authorization).toBe('Bearer async-token');
    });
  });
});

describe('push', () => {
  it('POSTs the PushRequest verbatim with Content-Type json', () => {
    const { port, calls } = fakePort(() => PUSH_OK);
    const req = { deviceId: 'dev-1', cursor: 3, generation: 1, ops: [] };
    return client(port).push(req).then((res) => {
      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.path).toBe('/v1/sync/push');
      expect(calls[0]?.body).toEqual(req);
      expect(calls[0]?.headers['Content-Type']).toBe('application/json');
      expect(res).toEqual({ results: [], cursor: 5, generation: 2 });
    });
  });
});

describe('X-Client-Version', () => {
  it('sends bare semver unchanged', async () => {
    expect(await pushVersionHeader('1.2.3')).toBe('1.2.3');
  });

  it('strips leading v/V', async () => {
    expect(await pushVersionHeader('v1.2.3')).toBe('1.2.3');
    expect(await pushVersionHeader('V1.2.3')).toBe('1.2.3');
  });

  it('lets push opts override the factory default', async () => {
    expect(await pushVersionHeader('1.0.0', '2.0.0')).toBe('2.0.0');
  });

  it('drops invalid versions (fail-safe, no header, push does not fail)', async () => {
    expect(await pushVersionHeader(undefined, '1.2')).toBeUndefined();
    expect(await pushVersionHeader(undefined, 'vabc')).toBeUndefined();
    expect(await pushVersionHeader(undefined, '')).toBeUndefined();
  });

  it('sends no header when no version anywhere', async () => {
    expect(await pushVersionHeader(undefined)).toBeUndefined();
  });

  it('lets an empty-string opts win over the factory default and drop the header', async () => {
    expect(await pushVersionHeader('1.0.0', '')).toBeUndefined();
  });
});

describe('pull', () => {
  it('GETs with cursor/limit/generation query and no body', () => {
    const { port, calls } = fakePort(() => PULL_OK);
    return client(port).pull(7, 200, 3).then(() => {
      expect(calls[0]?.method).toBe('GET');
      expect(calls[0]?.path).toBe('/v1/sync/pull?cursor=7&limit=200&generation=3');
      expect(calls[0]?.body).toBeUndefined();
    });
  });

  it('validates shape and tolerates missing generation', () => {
    const { port } = fakePort(() => PULL_OK);
    return client(port).pull(0, 10, 0).then((res) => {
      expect(res).toEqual({ changes: [], nextCursor: 9, hasMore: false });
      expect(res.generation).toBeUndefined();
    });
  });

  it('rejects BAD_RESPONSE on missing hasMore', async () => {
    const { port } = fakePort(() => ({
      status: 200,
      bodyText: JSON.stringify({ changes: [], nextCursor: 9 }),
      headers: {},
    }));
    let caught: unknown;
    try {
      await client(port).pull(0, 10, 0);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(UserDataTransportError);
    expect((caught as UserDataTransportError).code).toBe('BAD_RESPONSE');
  });

  it('rejects BAD_RESPONSE when changes is not an array', async () => {
    const { port } = fakePort(() => ({
      status: 200,
      bodyText: JSON.stringify({ changes: {}, nextCursor: 9, hasMore: false }),
      headers: {},
    }));
    let caught: unknown;
    try {
      await client(port).pull(0, 10, 0);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(UserDataTransportError);
    expect((caught as UserDataTransportError).code).toBe('BAD_RESPONSE');
  });

  it('never sends X-Client-Version even with a factory default', () => {
    const { port, calls } = fakePort(() => PULL_OK);
    return client(port, undefined, '1.2.3').pull(0, 10, 0).then(() => {
      expect(calls[0]?.headers['X-Client-Version']).toBeUndefined();
    });
  });
});

describe('bootstrap', () => {
  it('POSTs empty object body and validates snapshot/cursor', () => {
    const { port, calls } = fakePort(() => ({
      status: 200,
      bodyText: JSON.stringify({ snapshot: {}, cursor: 0 }),
      headers: {},
    }));
    return client(port).bootstrap().then((res) => {
      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.path).toBe('/v1/sync/bootstrap');
      expect(calls[0]?.body).toEqual({});
      expect(res).toEqual({ snapshot: {}, cursor: 0 });
    });
  });

  it('rejects BAD_RESPONSE when snapshot is an array', async () => {
    const { port } = fakePort(() => ({
      status: 200,
      bodyText: JSON.stringify({ snapshot: [], cursor: 0 }),
      headers: {},
    }));
    let caught: unknown;
    try {
      await client(port).bootstrap();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(UserDataTransportError);
    expect((caught as UserDataTransportError).code).toBe('BAD_RESPONSE');
  });

  it('never sends X-Client-Version even with a factory default', () => {
    const { port, calls } = fakePort(() => ({
      status: 200,
      bodyText: JSON.stringify({ snapshot: {}, cursor: 0 }),
      headers: {},
    }));
    return client(port, undefined, '1.2.3').bootstrap().then(() => {
      expect(calls[0]?.headers['X-Client-Version']).toBeUndefined();
    });
  });
});

describe('baseUrl', () => {
  it('defaults to empty string (same-origin behavior unchanged)', () => {
    const { port, calls } = fakePort(() => PULL_OK);
    return client(port).pull(0, 100, 0).then(() => {
      expect(calls[0]?.path).toBe('/v1/sync/pull?cursor=0&limit=100&generation=0');
    });
  });

  it('prefixes every method path with baseUrl', () => {
    const push = fakePort(() => PUSH_OK);
    const pull = fakePort(() => PULL_OK);
    const bootstrap = fakePort(() => ({
      status: 200,
      bodyText: JSON.stringify({ snapshot: {}, cursor: 0 }),
      headers: {},
    }));
    const register = fakePort(() => REG_OK);
    const opts = { baseUrl: '/gw' };
    return Promise.all([
      client(push.port, undefined, undefined, opts).push(PUSH_REQ).then(() => push.calls[0]?.path),
      client(pull.port, undefined, undefined, opts).pull(0, 100, 0).then(() => pull.calls[0]?.path),
      client(bootstrap.port, undefined, undefined, opts).bootstrap().then(() => bootstrap.calls[0]?.path),
      client(register.port, undefined, undefined, opts)
        .registerDevice({ deviceId: 'd', name: 'n', platform: 'webos' })
        .then(() => register.calls[0]?.path),
    ]).then((paths) => {
      expect(paths).toEqual([
        '/gw/v1/sync/push',
        '/gw/v1/sync/pull?cursor=0&limit=100&generation=0',
        '/gw/v1/sync/bootstrap',
        '/gw/v1/devices/register',
      ]);
    });
  });
});

describe('generation validation (CR Major: string generation must not trip the wipe logic)', () => {
  it('rejects BAD_RESPONSE when a push response carries a non-numeric generation', async () => {
    const { port } = fakePort(() => ({
      status: 200,
      bodyText: JSON.stringify({ results: [], cursor: 1, generation: '0' }),
      headers: {},
    }));
    let caught: unknown;
    try {
      await client(port).push(PUSH_REQ);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(UserDataTransportError);
    expect((caught as UserDataTransportError).code).toBe('BAD_RESPONSE');
  });

  it('rejects BAD_RESPONSE when a pull response carries a non-numeric generation', async () => {
    const { port } = fakePort(() => ({
      status: 200,
      bodyText: JSON.stringify({ changes: [], nextCursor: 0, hasMore: false, generation: '7' }),
      headers: {},
    }));
    let caught: unknown;
    try {
      await client(port).pull(0, 100, 0);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(UserDataTransportError);
    expect((caught as UserDataTransportError).code).toBe('BAD_RESPONSE');
  });

  it('rejects BAD_RESPONSE when a bootstrap response carries a non-numeric generation', async () => {
    const { port } = fakePort(() => ({
      status: 200,
      bodyText: JSON.stringify({ snapshot: {}, cursor: 0, generation: '2' }),
      headers: {},
    }));
    let caught: unknown;
    try {
      await client(port).bootstrap();
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(UserDataTransportError);
    expect((caught as UserDataTransportError).code).toBe('BAD_RESPONSE');
  });

  it('accepts a numeric generation (and a missing one) unchanged', async () => {
    const { port } = fakePort(() => ({
      status: 200,
      bodyText: JSON.stringify({ changes: [], nextCursor: 0, hasMore: false, generation: 7 }),
      headers: {},
    }));
    await expect(client(port).pull(0, 100, 0)).resolves.toEqual({
      changes: [], nextCursor: 0, hasMore: false, generation: 7,
    });
  });
});

describe('register', () => {
  it('POSTs the three wire fields and passes the success response through', () => {
    const { port, calls } = fakePort(() => REG_OK);
    return client(port)
      .registerDevice({ deviceId: 'dev-1', name: 'Гостиная TV', platform: 'webos' })
      .then((res) => {
        expect(calls[0]?.method).toBe('POST');
        expect(calls[0]?.path).toBe('/v1/devices/register');
        expect(calls[0]?.body).toEqual({ deviceId: 'dev-1', name: 'Гостиная TV', platform: 'webos' });
        expect(res).toEqual({ status: 'registered', deviceId: 'dev-x' });
      });
  });

  it('maps server codes to DeviceRegistrationTransportError', async () => {
    const { port } = fakePort(() => ({
      status: 409,
      bodyText: '{"error":"device_account_conflict"}',
      headers: {},
    }));
    let caught: unknown;
    try {
      await client(port).registerDevice({ deviceId: 'dev-1', name: 'TV', platform: 'webos' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DeviceRegistrationTransportError);
    expect(caught).toBeInstanceOf(DeviceRegistrationError);
    expect((caught as DeviceRegistrationTransportError).status).toBe(409);
    expect((caught as DeviceRegistrationTransportError).code).toBe('device_account_conflict');
  });

  it('carries retryAfterSeconds on 429', async () => {
    const { port } = fakePort(() => ({
      status: 429,
      bodyText: '{"error":"rate_limited"}',
      headers: { 'retry-after': '5' },
    }));
    let caught: unknown;
    try {
      await client(port).registerDevice({ deviceId: 'dev-1', name: 'TV', platform: 'webos' });
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(DeviceRegistrationTransportError);
    expect((caught as DeviceRegistrationTransportError).retryAfterSeconds).toBe(5);
  });

  it('never sends X-Client-Version even with a factory default', () => {
    const { port, calls } = fakePort(() => REG_OK);
    return client(port, undefined, '1.2.3')
      .registerDevice({ deviceId: 'dev-1', name: 'TV', platform: 'webos' })
      .then(() => {
        expect(calls[0]?.headers['X-Client-Version']).toBeUndefined();
      });
  });
});

describe('errors', () => {
  it('surfaces 409 FULL_RESYNC_REQUIRED as UserDataError on push', async () => {
    const { port } = fakePort(() => ({
      status: 409,
      bodyText: '{"error":"FULL_RESYNC_REQUIRED"}',
      headers: {},
    }));
    let caught: unknown;
    try {
      await client(port).push(PUSH_REQ);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(UserDataError);
    expect((caught as UserDataError).code).toBe('FULL_RESYNC_REQUIRED');
  });

  it('surfaces 409 FULL_RESYNC_REQUIRED as UserDataError on pull', async () => {
    const { port } = fakePort(() => ({
      status: 409,
      bodyText: '{"error":"FULL_RESYNC_REQUIRED"}',
      headers: {},
    }));
    let caught: unknown;
    try {
      await client(port).pull(0, 10, 0);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(UserDataError);
    expect((caught as UserDataError).code).toBe('FULL_RESYNC_REQUIRED');
  });

  it('carries status/wireCode/retryAfterSeconds on 429 (sync path)', async () => {
    const { port } = fakePort(() => ({
      status: 429,
      bodyText: '{"error":"rate_limited"}',
      headers: { 'retry-after': '3' },
    }));
    let caught: unknown;
    try {
      await client(port).push(PUSH_REQ);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(UserDataTransportError);
    expect((caught as UserDataTransportError).code).toBe('HTTP');
    expect((caught as UserDataTransportError).status).toBe(429);
    expect((caught as UserDataTransportError).wireCode).toBe('rate_limited');
    expect((caught as UserDataTransportError).retryAfterSeconds).toBe(3);
  });

  it('wraps port rejection into NETWORK_ERROR with cause', async () => {
    const boom = new Error('boom');
    const port: HttpPort = { request: () => Promise.reject(boom) };
    let caught: unknown;
    try {
      await client(port).push(PUSH_REQ);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(UserDataTransportError);
    expect((caught as UserDataTransportError).code).toBe('NETWORK_ERROR');
    expect((caught as UserDataTransportError).status).toBeUndefined();
    expect((caught as UserDataTransportError).cause).toBe(boom);
  });

  it('rejects BAD_RESPONSE on non-JSON 2xx body', async () => {
    const { port } = fakePort(() => ({ status: 200, bodyText: '<html>', headers: {} }));
    let caught: unknown;
    try {
      await client(port).push(PUSH_REQ);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(UserDataTransportError);
    expect((caught as UserDataTransportError).code).toBe('BAD_RESPONSE');
  });

  it('propagates a getToken throw unchanged and never calls the port', async () => {
    const providerBoom = new Error('provider boom');
    const { port, calls } = fakePort(() => PUSH_OK);
    let caught: unknown;
    try {
      await client(port, () => { throw providerBoom; }).push(PUSH_REQ);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBe(providerBoom);
    expect(calls).toHaveLength(0);
  });

  it('routes a SYNC getToken throw through the returned promise (.catch), not a sync throw', () => {
    // Greptile P2: a getToken that throws synchronously must not bypass
    // promise semantics; the client factory must still return a promise.
    const providerBoom = new Error('provider boom');
    const { port, calls } = fakePort(() => PUSH_OK);
    const promise = client(port, () => { throw providerBoom; }).push(PUSH_REQ);
    expect(typeof promise.then).toBe('function');
    return promise.then(
      () => { throw new Error('unreachable: must reject'); },
      (err: unknown) => {
        expect(err).toBe(providerBoom);
        expect(calls).toHaveLength(0);
      },
    );
  });

  it('maps 4xx without JSON body with status and no wireCode', async () => {
    const { port } = fakePort(() => ({ status: 400, bodyText: 'bad', headers: {} }));
    let caught: unknown;
    try {
      await client(port).push(PUSH_REQ);
    } catch (err) {
      caught = err;
    }
    expect(caught).toBeInstanceOf(UserDataTransportError);
    expect((caught as UserDataTransportError).code).toBe('HTTP');
    expect((caught as UserDataTransportError).status).toBe(400);
    expect((caught as UserDataTransportError).wireCode).toBeUndefined();
  });
});