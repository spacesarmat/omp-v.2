/**
 * Transport error contract (design §5): wire-body parsing, Retry-After
 * parsing, 409 FULL_RESYNC_REQUIRED -> UserDataError, register 8 codes ->
 * DeviceRegistrationTransportError (typed status/retryAfterSeconds — NOT
 * cause: cause is a no-op on Chromium 53).
 */
import { describe, expect, it } from 'vitest';
import { UserDataError } from '@omp/userdata';
import {
  DeviceRegistrationTransportError,
  UserDataTransportError,
  mapRegisterResponseError,
  mapSyncResponseError,
  parseRetryAfterSeconds,
  parseWireErrorCode,
} from './errors.js';
import type { HttpPortResponse } from './port.js';

function res(status: number, bodyText: string, headers: Record<string, string> = {}): HttpPortResponse {
  return { status, bodyText, headers };
}

describe('parseWireErrorCode', () => {
  it('extracts the error code from the wire body', () => {
    expect(parseWireErrorCode('{"error":"rate_limited"}')).toBe('rate_limited');
  });
  it('returns undefined for non-JSON / missing / non-string error field', () => {
    expect(parseWireErrorCode('not json')).toBeUndefined();
    expect(parseWireErrorCode('{"other":1}')).toBeUndefined();
    expect(parseWireErrorCode('{"error":42}')).toBeUndefined();
    expect(parseWireErrorCode('')).toBeUndefined();
  });
});

describe('parseRetryAfterSeconds', () => {
  it('parses integer seconds', () => {
    expect(parseRetryAfterSeconds({ 'retry-after': '30' })).toBe(30);
  });
  it('returns undefined for missing / non-integer values', () => {
    expect(parseRetryAfterSeconds({})).toBeUndefined();
    expect(parseRetryAfterSeconds({ 'retry-after': '1.5' })).toBeUndefined();
    expect(parseRetryAfterSeconds({ 'retry-after': 'soon' })).toBeUndefined();
  });
});

describe('mapSyncResponseError', () => {
  it('maps 409 FULL_RESYNC_REQUIRED to UserDataError (engine resync signal)', () => {
    const err = mapSyncResponseError(res(409, '{"error":"FULL_RESYNC_REQUIRED"}'));
    expect(err).toBeInstanceOf(UserDataError);
    expect((err as UserDataError).code).toBe('FULL_RESYNC_REQUIRED');
    expect(err).not.toBeInstanceOf(UserDataTransportError);
  });
  it('maps 409 with another code to HTTP error, NOT the resync signal', () => {
    const err = mapSyncResponseError(res(409, '{"error":"device_account_conflict"}'));
    expect(err).not.toBeInstanceOf(UserDataError);
    expect(err).toBeInstanceOf(UserDataTransportError);
    expect((err as UserDataTransportError).code).toBe('HTTP');
    expect((err as UserDataTransportError).wireCode).toBe('device_account_conflict');
  });
  it('maps 429 to HTTP error with status, wireCode and retryAfterSeconds', () => {
    const err = mapSyncResponseError(
      res(429, '{"error":"rate_limited"}', { 'retry-after': '7' }),
    ) as UserDataTransportError;
    expect(err).toBeInstanceOf(UserDataTransportError);
    expect(err.code).toBe('HTTP');
    expect(err.status).toBe(429);
    expect(err.wireCode).toBe('rate_limited');
    expect(err.retryAfterSeconds).toBe(7);
  });
  it('maps other statuses to HTTP error without retryAfterSeconds', () => {
    const err = mapSyncResponseError(res(401, '{"error":"unauthorized"}')) as UserDataTransportError;
    expect(err.code).toBe('HTTP');
    expect(err.status).toBe(401);
    expect(err.wireCode).toBe('unauthorized');
    expect(err.retryAfterSeconds).toBeUndefined();
  });
});

describe('mapRegisterResponseError', () => {
  it('maps each of the eight wire codes to DeviceRegistrationTransportError', () => {
    const codes = [
      'invalid_body', 'invalid_device_id', 'invalid_name', 'invalid_platform',
      'forbidden', 'device_account_conflict', 'body_too_large', 'rate_limited',
    ] as const;
    for (const code of codes) {
      const err = mapRegisterResponseError(res(400, JSON.stringify({ error: code })));
      expect(err).toBeInstanceOf(DeviceRegistrationTransportError);
      expect(err).toBeInstanceOf(Error);
      expect(err.code).toBe(code);
      expect(err.name).toBe('DeviceRegistrationTransportError');
    }
  });
  it('maps 403 forbidden (device-token principal) to the subclass with status', () => {
    const err = mapRegisterResponseError(res(403, '{"error":"forbidden"}')) as DeviceRegistrationTransportError;
    expect(err).toBeInstanceOf(DeviceRegistrationTransportError);
    expect(err.code).toBe('forbidden');
    expect(err.status).toBe(403);
  });
  it('carries status and retryAfterSeconds as typed fields (429)', () => {
    const err = mapRegisterResponseError(
      res(429, '{"error":"rate_limited"}', { 'retry-after': '12' }),
    ) as DeviceRegistrationTransportError;
    expect(err.status).toBe(429);
    expect(err.retryAfterSeconds).toBe(12);
  });
  it('maps unknown wire codes and unparsable bodies to HTTP error', () => {
    const unknown = mapRegisterResponseError(res(418, '{"error":"teapot"}'));
    expect(unknown).toBeInstanceOf(UserDataTransportError);
    expect((unknown as UserDataTransportError).wireCode).toBe('teapot');
    const garbage = mapRegisterResponseError(res(500, '<html>'));
    expect(garbage).toBeInstanceOf(UserDataTransportError);
    expect((garbage as UserDataTransportError).wireCode).toBeUndefined();
  });
});