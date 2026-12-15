import { describe, expect, it } from 'vitest';
import {
  ENGINE_BIND_HOST,
  ENGINE_PORT_FIRST,
  ENGINE_PORT_LAST,
  pickFreePort,
  type PortAvailability,
} from './port.js';
import { TorrServerError } from '../errors.js';

function availability(taken: number[]): PortAvailability {
  const takenSet = new Set(taken);
  return {
    async isAvailable(port: number): Promise<boolean> {
      return !takenSet.has(port);
    },
  };
}

describe('pickFreePort', () => {
  it('returns 8090 when it is free', async () => {
    expect(await pickFreePort(availability([]))).toBe(8090);
  });

  it('8090 taken -> 8091', async () => {
    expect(await pickFreePort(availability([8090]))).toBe(8091);
  });

  it('walks the whole 8090..8100 range', async () => {
    const taken = Array.from({ length: 10 }, (_, i) => 8090 + i); // 8090..8099
    expect(await pickFreePort(availability(taken))).toBe(8100);
  });

  it('range exhausted -> PORT_EXHAUSTED with a clear message', async () => {
    const taken = Array.from({ length: 11 }, (_, i) => 8090 + i);
    const err = await pickFreePort(availability(taken)).catch((e: unknown) => e);
    expect(err).toBeInstanceOf(TorrServerError);
    expect((err as TorrServerError).code).toBe('PORT_EXHAUSTED');
    expect((err as Error).message).toMatch(/no free port/i);
    expect((err as Error).message).toMatch(/8090/);
    expect((err as Error).message).toMatch(/8100/);
  });

  it('preferred port is tried first', async () => {
    expect(await pickFreePort(availability([]), 8095)).toBe(8095);
  });

  it('preferred taken -> falls back to the default order without duplicates', async () => {
    expect(await pickFreePort(availability([8095]), 8095)).toBe(8090);
    expect(await pickFreePort(availability([8090, 8095]), 8095)).toBe(8091);
  });

  it('out-of-range preferred is tried first but does not break the range', async () => {
    expect(await pickFreePort(availability([]), 9000)).toBe(9000);
    expect(await pickFreePort(availability([9000]), 9000)).toBe(8090);
  });

  it('invalid preferred is ignored (default order)', async () => {
    expect(await pickFreePort(availability([]), 0)).toBe(8090);
    expect(await pickFreePort(availability([]), 99999)).toBe(8090);
    expect(await pickFreePort(availability([]), 1.5)).toBe(8090);
  });

  it('the managed engine binds loopback only (spec: только 127.0.0.1)', () => {
    expect(ENGINE_BIND_HOST).toBe('127.0.0.1');
    expect(ENGINE_PORT_FIRST).toBe(8090);
    expect(ENGINE_PORT_LAST).toBe(8100);
  });
});
