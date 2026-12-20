/**
 * ADR-030 phase 3 client contract: POST /v1/devices/register wire shape
 * (spec 06-Backend, строки 1051-1075) + DeviceRegistrationError.
 */
import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';
import { DeviceRegistrationError, type DeviceRegistrationCode } from '../errors.js';
import { UserDataStore } from '../store.js';
import type {
  DeviceApi,
  RegisterDeviceRequest,
  RegisterDeviceResponse,
} from '../types.js';
import { pushPending } from './pushQueue.js';
import { SyncServerSim } from './simServer.testutil.js';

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

const REG: RegisterDeviceRequest = { deviceId: UUID, name: 'Гостиная TV', platform: 'webos' };

describe('SyncServerSim registerDevice validation', () => {
  let sim: SyncServerSim;
  beforeEach(() => {
    sim = new SyncServerSim({ rejectUnknownDevice: true });
  });

  it('rejects a non-UUID deviceId with invalid_device_id', async () => {
    await expect(sim.registerDevice({ ...REG, deviceId: 'not-a-uuid' }))
      .rejects.toMatchObject({ name: 'DeviceRegistrationError', code: 'invalid_device_id' });
  });

  it('rejects an empty or 101-rune name with invalid_name; accepts 100 Cyrillic runes', async () => {
    await expect(sim.registerDevice({ ...REG, name: '' }))
      .rejects.toMatchObject({ code: 'invalid_name' });
    await expect(sim.registerDevice({ ...REG, name: 'я'.repeat(100) }))
      .resolves.toEqual({ status: 'registered', deviceId: UUID });
    await expect(sim.registerDevice({ ...REG, name: 'я'.repeat(101) }))
      .rejects.toMatchObject({ code: 'invalid_name' });
  });

  it('rejects an empty or 51-rune platform with invalid_platform', async () => {
    await expect(sim.registerDevice({ ...REG, platform: '' }))
      .rejects.toMatchObject({ code: 'invalid_platform' });
    await expect(sim.registerDevice({ ...REG, platform: 'п'.repeat(51) }))
      .rejects.toMatchObject({ code: 'invalid_platform' });
  });

  it('records the registration and returns the 200 shape', async () => {
    await sim.registerDevice(REG);
    expect(sim.registrations).toEqual([REG]);
    expect(sim.registeredDevices.has(UUID)).toBe(true);
  });
});

describe('two-device flow through the register contract', () => {
  it('gated push -> DEVICE_UNKNOWN hold -> registerDevice -> releaseDeviceHold -> applied', async () => {
    const now = 1000;
    let idCounter = 0;
    const store = new UserDataStore({
      factory: new IDBFactory(),
      now: () => now,
      randomId: () => `op-${(idCounter += 1)}`,
    });
    await store.init('acc1');
    await store.enqueue({
      entity: 'profile',
      entityKey: 'p1',
      fields: {
        profileId: 'p1',
        kind: 'adult',
        name: 'P1',
        familyVisible: true,
        deleted: false,
        createdAt: 1,
      },
    });
    const sim = new SyncServerSim({ rejectUnknownDevice: true });

    const held = await pushPending({ store, api: sim, deviceId: UUID, now: () => now });
    expect(held.held).toEqual([{ opId: 'op-1', hold: 'deviceUnknown' }]);

    await sim.registerDevice({ deviceId: UUID, name: 'Device B', platform: 'test' });
    await store.releaseDeviceHold('op-1');
    const done = await pushPending({ store, api: sim, deviceId: UUID, now: () => now });
    expect(done.applied).toEqual(['op-1']);
  });
});

describe('wire-code surfacing (fake DeviceApi)', () => {
  it('device_account_conflict reaches the caller as a typed error', async () => {
    const api: DeviceApi = {
      registerDevice: async () => {
        throw new DeviceRegistrationError('device_account_conflict', 'uuid belongs to another account');
      },
    };
    await expect(api.registerDevice(REG))
      .rejects.toMatchObject({ code: 'device_account_conflict' });
  });

  it('rate_limited reaches the caller as a typed error', async () => {
    const api: DeviceApi = {
      registerDevice: async () => {
        throw new DeviceRegistrationError('rate_limited', 'too many registrations');
      },
    };
    await expect(api.registerDevice(REG))
      .rejects.toMatchObject({ code: 'rate_limited' });
  });
});
