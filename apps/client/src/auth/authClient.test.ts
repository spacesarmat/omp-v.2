// Auth client tests (app-wiring spec Task 5).
import { describe, expect, it } from 'vitest';
import type { HttpPortRequest, HttpPortResponse } from '@omp/userdata-transport';
import {
  AuthError,
  createAuthClient,
} from './authClient';

type AuthCode = 'invalid_email' | 'invalid_code' | 'code_expired' | 'rate_limited';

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

function jsonBody(value: unknown): string {
  return JSON.stringify(value);
}

describe('createAuthClient', () => {
  it('requestEmailCode: POST /v1/auth/email/code with {email}, 202 -> resolve', async () => {
    const port = makePort();
    port.setResponse({ status: 202, bodyText: '', headers: {} });
    const client = createAuthClient({ port, getToken: () => null });
    await expect(client.requestEmailCode('a@b.c')).resolves.toBeUndefined();
    expect(port.calls).toHaveLength(1);
    expect(port.calls[0]!.method).toBe('POST');
    expect(port.calls[0]!.path).toBe('/v1/auth/email/code');
    expect(jsonBody(port.calls[0]!.body)).toBe(jsonBody({ email: 'a@b.c' }));
  });

  it('requestEmailCode: 400 invalid_email -> AuthError with code and status', async () => {
    const port = makePort();
    port.setResponse({ status: 400, bodyText: '{"error":"invalid_email"}', headers: {} });
    const client = createAuthClient({ port, getToken: () => null });
    await expect(client.requestEmailCode('a@b.c')).rejects.toMatchObject({
      code: 'invalid_email',
      status: 400,
      name: 'AuthError',
    });
  });

  it('requestEmailCode: 429 rate_limited with Retry-After -> retryAfterSeconds', async () => {
    const port = makePort();
    port.setResponse({
      status: 429,
      bodyText: '{"error":"rate_limited"}',
      headers: { 'retry-after': '30' },
    });
    const client = createAuthClient({ port, getToken: () => null });
    await expect(client.requestEmailCode('a@b.c')).rejects.toMatchObject({
      code: 'rate_limited',
      status: 429,
      retryAfterSeconds: 30,
    });
  });

  it('verifyEmailCode: 200 {token, accountId} -> resolve Session', async () => {
    const port = makePort();
    port.setResponse({ status: 200, bodyText: '{"token":"t1","accountId":"a1"}', headers: {} });
    const client = createAuthClient({ port, getToken: () => null });
    const session = await client.verifyEmailCode('a@b.c', '123456');
    expect(session).toEqual({ token: 't1', accountId: 'a1' });
    expect(port.calls[0]!.path).toBe('/v1/auth/email/verify');
    expect(jsonBody(port.calls[0]!.body)).toBe(jsonBody({ email: 'a@b.c', code: '123456' }));
    // Bearer header is NOT sent for unauthenticated verify (no token yet);
    // Content-Type is still set for the JSON body.
    expect(port.calls[0]!.headers).toEqual({ 'Content-Type': 'application/json' });
  });

  it('verifyEmailCode: 401 invalid_code / code_expired', async () => {
    const port = makePort();
    const client = createAuthClient({ port, getToken: () => null });
    port.setResponse({ status: 401, bodyText: '{"error":"invalid_code"}', headers: {} });
    await expect(client.verifyEmailCode('a@b.c', 'bad')).rejects.toMatchObject({
      code: 'invalid_code',
      status: 401,
    });
    port.setResponse({ status: 401, bodyText: '{"error":"code_expired"}', headers: {} });
    await expect(client.verifyEmailCode('a@b.c', 'old')).rejects.toMatchObject({
      code: 'code_expired',
      status: 401,
    });
  });

  it('verifyEmailCode: 200 with invalid body -> BAD_RESPONSE', async () => {
    const port = makePort();
    const client = createAuthClient({ port, getToken: () => null });
    port.setResponse({ status: 200, bodyText: '{}', headers: {} });
    await expect(client.verifyEmailCode('a@b.c', '123456')).rejects.toMatchObject({
      code: 'BAD_RESPONSE',
      status: 200,
    });
    port.setResponse({ status: 200, bodyText: 'not json', headers: {} });
    await expect(client.verifyEmailCode('a@b.c', '123456')).rejects.toMatchObject({
      code: 'BAD_RESPONSE',
      status: 200,
    });
  });

  it('network error -> NETWORK_ERROR (not a raw Error)', async () => {
    const port = makePort();
    port.setReject(new Error('xhr: network error'));
    const client = createAuthClient({ port, getToken: () => null });
    await expect(client.requestEmailCode('a@b.c')).rejects.toMatchObject({
      code: 'NETWORK_ERROR',
      name: 'AuthError',
    });
  });

  it('logout: with token -> POST /v1/auth/logout Bearer, 204 -> resolve', async () => {
    const port = makePort();
    port.setResponse({ status: 204, bodyText: '', headers: {} });
    const client = createAuthClient({ port, getToken: () => 'sess-token-1' });
    await expect(client.logout()).resolves.toBeUndefined();
    expect(port.calls).toHaveLength(1);
    expect(port.calls[0]!.path).toBe('/v1/auth/logout');
    expect(port.calls[0]!.headers!.Authorization).toBe('Bearer sess-token-1');
  });

  it('logout: no token -> resolve without touching the port', async () => {
    const port = makePort();
    const client = createAuthClient({ port, getToken: () => null });
    await expect(client.logout()).resolves.toBeUndefined();
    expect(port.calls).toHaveLength(0);
  });

  it('logout: 500 -> HTTP error with status', async () => {
    const port = makePort();
    port.setResponse({ status: 500, bodyText: '{"error":"internal"}', headers: {} });
    const client = createAuthClient({ port, getToken: () => 'sess-token-1' });
    await expect(client.logout()).rejects.toMatchObject({
      code: 'HTTP',
      status: 500,
    });
  });

  it('unknown wire error code -> HTTP with status', async () => {
    const port = makePort();
    port.setResponse({ status: 400, bodyText: '{"error":"weird_unknown_code"}', headers: {} });
    const client = createAuthClient({ port, getToken: () => null });
    await expect(client.requestEmailCode('a@b.c')).rejects.toMatchObject({
      code: 'HTTP',
      status: 400,
    });
  });
});
