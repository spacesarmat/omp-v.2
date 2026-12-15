import { TorrServerError } from '../errors.js';

/**
 * Local engine port selection (plan task 1.6).
 *
 * Spec (TorrServer Integration, «локальный экземпляр»): the managed engine
 * binds 127.0.0.1 ONLY and listens on 8090 by default; if occupied it falls
 * back to 8091..8100 with a bind-check. The actual port is recorded by the
 * app layer (state file) and handed to DiscoveryService via
 * `loopbackPorts`, so both sides share this range.
 */

/** The managed engine must never listen on a routable interface. */
export const ENGINE_BIND_HOST = '127.0.0.1';
export const ENGINE_PORT_FIRST = 8090;
export const ENGINE_PORT_LAST = 8100;

/**
 * Platform bind-check injection. The module itself never opens sockets:
 * desktop/mobile adapters (apps/*) implement `isAvailable` with their native
 * bind probe. Keeping it injected keeps the module platform-free and the
 * logic unit-testable.
 */
export interface PortAvailability {
  isAvailable(port: number): Promise<boolean>;
}

function isValidPort(port: unknown): port is number {
  return (
    typeof port === 'number' &&
    Number.isInteger(port) &&
    port >= 1 &&
    port <= 65535
  );
}

/**
 * Candidate order: the preferred port first (when valid), then the default
 * 8090..8100 range without duplicates.
 */
export function portOrder(preferred?: number): number[] {
  const order: number[] = [];
  if (isValidPort(preferred)) {
    order.push(preferred);
  }
  for (let port = ENGINE_PORT_FIRST; port <= ENGINE_PORT_LAST; port += 1) {
    if (!order.includes(port)) {
      order.push(port);
    }
  }
  return order;
}

/**
 * Picks the first free port: `preferred` when valid, otherwise the default
 * order. Throws PORT_EXHAUSTED with an actionable message when the whole
 * 8090..8100 range is occupied.
 */
export async function pickFreePort(
  availability: PortAvailability,
  preferred?: number,
): Promise<number> {
  for (const port of portOrder(preferred)) {
    if (await availability.isAvailable(port)) {
      return port;
    }
  }
  throw new TorrServerError(
    'PORT_EXHAUSTED',
    `no free port for the local TorrServer engine in ${ENGINE_PORT_FIRST}..${ENGINE_PORT_LAST}; close the occupying application or free a port and retry`,
  );
}
