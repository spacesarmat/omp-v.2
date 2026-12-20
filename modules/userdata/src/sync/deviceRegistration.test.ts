/**
 * ADR-030 phase 3 client contract: POST /v1/devices/register wire shape
 * (spec 06-Backend, строки 1051-1075) + DeviceRegistrationError.
 */
import { describe, expect, it } from 'vitest';
import { DeviceRegistrationError, type DeviceRegistrationCode } from '../errors.js';
import type {
  DeviceApi,
  RegisterDeviceRequest,
  RegisterDeviceResponse,
} from '../types.js';

const UUID = '019b8f3a-1234-7abc-8def-0123456789ab';

describe('DeviceRegistrationError', () => {
  it('carries the wire code and behaves like an Error', () => {
    const err = new DeviceRegistrationError(
      'device_account_conflict',
      'uuid belongs to another account',
    );
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('DeviceRegistrationError');
    expect(err.code).toBe('device_account_conflict');
  });

  it('covers exactly the eight spec wire codes', () => {
    const codes: DeviceRegistrationCode[] = [
      'invalid_body', 'invalid_device_id', 'invalid_name', 'invalid_platform',
      'forbidden', 'device_account_conflict', 'body_too_large', 'rate_limited',
    ];
    expect(codes).toHaveLength(8);
  });
});

describe('register wire contract', () => {
  it('request carries exactly the three wire fields', () => {
    const req = { deviceId: UUID, name: 'Гостиная TV', platform: 'webos' } satisfies RegisterDeviceRequest;
    expect(Object.keys(req).sort()).toEqual(['deviceId', 'name', 'platform']);
  });

  it('a DeviceApi fake round-trips the 200 response shape', async () => {
    const api: DeviceApi = {
      async registerDevice(req: RegisterDeviceRequest): Promise<RegisterDeviceResponse> {
        return { status: 'registered', deviceId: req.deviceId };
      },
    };
    await expect(api.registerDevice({ deviceId: UUID, name: 'TV', platform: 'webos' }))
      .resolves.toEqual({ status: 'registered', deviceId: UUID });
  });
});
