// Network switch resolution (mobile, plan task 7). Pure decision for the
// single ADR-018 auto-action on network change: switch to the SSID-bound
// source iff the binding exists and the unauthenticated probe verdict is
// 'ok'; everything else fails closed to the TorrServer screen (ADR-018
// Security: creds are never auto-connected, self-signed TLS needs explicit
// fingerprint confirmation, so 'auth_required'/'self_signed' never switch).
//
// Truth table (plan task 7):
// - ssid === null                    -> show-screen
// - no binding for ssid              -> show-screen
// - binding === active source        -> keep (no probe: no extra scanning,
//                                       ADR-018 "no constant scanning")
// - binding + probe verdict 'ok'     -> auto-switch
// - binding + any other verdict /
//   missing entry / any throw        -> show-screen (fail-closed)

import type { NetworkBindings } from './networkBindings';
import type { MobileDiscovery, ProbeResult } from './torrserverDiscovery';

export type SwitchAction =
  | { kind: 'auto-switch'; sourceId: string }
  | { kind: 'show-screen' }
  | { kind: 'keep' };

export interface ResolveNetworkSwitchInput {
  ssid: string | null;
  bindings: NetworkBindings;
  discovery: Pick<MobileDiscovery, 'getActive' | 'probeAll'>;
}

export async function resolveNetworkSwitch(
  input: ResolveNetworkSwitchInput,
): Promise<SwitchAction> {
  const { ssid, bindings, discovery } = input;
  if (ssid === null) return { kind: 'show-screen' };
  try {
    const sourceId = await bindings.getForSsid(ssid);
    if (sourceId === undefined) return { kind: 'show-screen' };
    const active = await discovery.getActive();
    if (active !== undefined && active.sourceId === sourceId) {
      return { kind: 'keep' };
    }
    const probes: Record<string, ProbeResult> = await discovery.probeAll();
    if (probes[sourceId] === 'ok') {
      return { kind: 'auto-switch', sourceId };
    }
    return { kind: 'show-screen' };
  } catch {
    // Fail-closed: an unreadable binding or a probe failure shows the screen.
    return { kind: 'show-screen' };
  }
}

/** Debounced runner; `dispose` clears a pending scheduled run (teardown). */
export interface DebouncedRun {
  (run: () => Promise<void>): void;
  dispose(): void;
}

/**
 * Trailing-edge debounce for SSID flapping (plan task 7): N calls within the
 * window collapse into ONE execution of the LAST call. The scheduled run is
 * fire-and-forget (contract returns void); resolveNetworkSwitch is
 * fail-closed, so a late failure cannot corrupt the decision. Task 14 carry
 * (task 7 review): the fire-and-forget run gets a `.catch` so a rejected run
 * never surfaces as an unhandled rejection, and `dispose()` clears a pending
 * timer so app teardown leaves no scheduled switch behind.
 */
export function createSwitchDebouncer(ms: number): DebouncedRun {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const debounce: DebouncedRun = (run: () => Promise<void>): void => {
    if (timer !== undefined) clearTimeout(timer);
    timer = setTimeout(() => {
      timer = undefined;
      void run().catch(() => undefined);
    }, ms);
  };
  debounce.dispose = (): void => {
    if (timer !== undefined) {
      clearTimeout(timer);
      timer = undefined;
    }
  };
  return debounce;
}