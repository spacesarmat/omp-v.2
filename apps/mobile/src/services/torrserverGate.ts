// TorrServer screen gate (plan task 4). Pure decision for whether the
// TorrServer screen is hidden at startup, per spec section 6:
// 'home' iff (activeSource set AND probe.reachable) OR
// (localEngine.enabled AND localEngine.healthy); otherwise 'screen'.
// probe === undefined never yields 'home' from the source condition.
//
// STARTUP BOUNDARY (shared with task 16, spec section 6): the optimistic
// startup entry - activeSource set -> Home immediately, the background probe
// must not block the first frame - is App-level behavior of task 16, NOT
// decided here. decideGate only RE-decides after a probe completes:
// unreachable -> show the TorrServer screen. With activeSource set and
// probe undefined this function returns 'screen'; task 16 must not call it
// for the first frame when an active source exists.

import type { TorrServerSource } from '@omp/torrserver';

/** Result of a background reachability probe (e.g. GET /echo). */
export interface ProbeResult {
  reachable: boolean;
}

/** Local rust-engine state (EngineManager health), spec section 5. */
export interface LocalEngineState {
  enabled: boolean;
  healthy: boolean;
}

export interface TorrServerGateInput {
  activeSource?: TorrServerSource;
  probe?: ProbeResult;
  localEngine: LocalEngineState;
}

export type TorrServerGateDecision = 'home' | 'screen';

export function decideGate(input: TorrServerGateInput): TorrServerGateDecision {
  const activeReachable = input.activeSource !== undefined && input.probe?.reachable === true;
  const engineReady = input.localEngine.enabled && input.localEngine.healthy;
  return activeReachable || engineReady ? 'home' : 'screen';
}