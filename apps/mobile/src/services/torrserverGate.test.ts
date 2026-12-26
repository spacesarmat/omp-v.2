import { describe, expect, it } from 'vitest';

import type { TorrServerSource } from '@omp/torrserver';
import {
  decideGate,
  planStartupGate,
  runPostProbeGate,
  type LocalEngineState,
  type ProbeResult,
} from './torrserverGate';

// Gate tests for the TorrServer screen (plan task 4): spec section 6 -
// Home iff (active source AND probe reachable) OR (local engine enabled and
// healthy); otherwise the TorrServer screen. probe undefined never yields
// 'home' from the source condition.

function source(over: Partial<TorrServerSource> = {}): TorrServerSource {
  return {
    sourceId: 'src-1',
    kind: 'lan',
    instanceName: 'TorrServer',
    baseUrl: 'http://192.168.1.121:8090',
    discovery: 'manual',
    lastSeenAt: 0,
    ...over,
  };
}

function engine(over: Partial<LocalEngineState> = {}): LocalEngineState {
  return { enabled: false, healthy: false, ...over };
}

describe('decideGate', () => {
  it('opens Home when the active source probes reachable (engine off)', () => {
    expect(
      decideGate({ activeSource: source(), probe: { reachable: true }, localEngine: engine() }),
    ).toBe('home');
  });

  it('shows the screen when the active source is unreachable (engine off)', () => {
    expect(
      decideGate({ activeSource: source(), probe: { reachable: false }, localEngine: engine() }),
    ).toBe('screen');
  });

  it('opens Home for a healthy engine when no source is active', () => {
    expect(decideGate({ localEngine: { enabled: true, healthy: true } })).toBe('home');
  });

  it('shows the screen when the engine is unhealthy (enabled but unhealthy, or disabled)', () => {
    expect(decideGate({ localEngine: { enabled: true, healthy: false } })).toBe('screen');
    expect(decideGate({ localEngine: { enabled: false, healthy: true } })).toBe('screen');
  });

  it('shows the screen when no probe exists and no engine path applies', () => {
    expect(decideGate({ localEngine: engine() })).toBe('screen');
    // A probe result alone never opens the gate: it only matters for an
    // active source.
    expect(decideGate({ probe: { reachable: true }, localEngine: engine() })).toBe('screen');
  });

  it('opens Home when both conditions hold (reachable source AND healthy engine)', () => {
    expect(
      decideGate({
        activeSource: source(),
        probe: { reachable: true },
        localEngine: { enabled: true, healthy: true },
      }),
    ).toBe('home');
  });

  it('startup scenario (active source, probe undefined): decideGate says screen - task 16 App applies the optimistic Home entry itself (spec section 6); decideGate is only the post-probe re-decision', () => {
    // Spec section 6 startup: activeSource set -> Home immediately, the
    // background probe must not block the first frame. That optimistic entry
    // is task 16's App behavior; this function only re-decides once a probe
    // result exists (unreachable -> screen).
    expect(decideGate({ activeSource: source(), localEngine: engine() })).toBe('screen');
  });
});

describe('planStartupGate (task 16 startup entry, spec section 6)', () => {
  it('plans the optimistic Home + background probe when an active source exists (engine state irrelevant)', () => {
    expect(planStartupGate(source(), engine())).toBe('home-probe');
    expect(planStartupGate(source(), { enabled: true, healthy: true })).toBe('home-probe');
  });

  it('plans Home without a probe when the engine is enabled and healthy (no active source)', () => {
    expect(planStartupGate(undefined, { enabled: true, healthy: true })).toBe('home');
  });

  it('plans the screen when there is no active source and the engine is not ready', () => {
    expect(planStartupGate(undefined, engine())).toBe('screen');
    expect(planStartupGate(undefined, { enabled: true, healthy: false })).toBe('screen');
    expect(planStartupGate(undefined, { enabled: false, healthy: true })).toBe('screen');
  });

  it('the optimistic entry feeds the post-probe re-decision: reachable probe -> home, unreachable -> screen', () => {
    const active = source();
    const localEngine = engine();
    // 'home-probe' plan -> App shows Home, then re-decides with the probe:
    expect(decideGate({ activeSource: active, probe: { reachable: true }, localEngine })).toBe('home');
    expect(decideGate({ activeSource: active, probe: { reachable: false }, localEngine })).toBe('screen');
  });
});

describe('runPostProbeGate (task 16 reviewer fix: post-probe navigation guard)', () => {
  it('a resolver auto-switch landing mid-probe survives: the stale screen verdict is not applied', async () => {
    const active = source();
    const localEngine = engine();
    let resolveProbe: (probe: ProbeResult) => void = () => {};
    const probe = new Promise<ProbeResult>((resolve) => {
      resolveProbe = resolve;
    });
    // Generation flips to "stale" exactly when the probe lands mid-flight -
    // the App models this with navGenRef bumped by the resolver navigation.
    let current = true;
    let downgraded = false;
    const run = runPostProbeGate({
      probe,
      activeSource: active,
      localEngine,
      isCurrent: () => current,
      onDowngrade: () => {
        downgraded = true;
      },
    });
    resolveProbe({ reachable: false }); // verdict WOULD downgrade...
    current = false; // ...but the resolver auto-switch bumped the generation
    await run;
    expect(downgraded).toBe(false);

    // Control: unchanged generation -> the same verdict IS applied.
    downgraded = false;
    current = true;
    await runPostProbeGate({
      probe: Promise.resolve({ reachable: false }),
      activeSource: active,
      localEngine,
      isCurrent: () => current,
      onDowngrade: () => {
        downgraded = true;
      },
    });
    expect(downgraded).toBe(true);
  });
});