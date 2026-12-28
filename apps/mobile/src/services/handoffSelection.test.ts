// handoffSelection tests (Greptile PR #92 P1, r2): the pure latest-selection
// resolution shared by both handoff screens. The three review scenarios map
// 1:1 onto the resolver inputs: engine-only selection blocks, engine-then-HTTP
// proceeds to the HTTP source despite the engine staying active, HTTP-only
// proceeds through the persisted-state seed.

import { describe, expect, it } from 'vitest';
import {
  isSelectionStale,
  resolveHandoffTarget,
  writeHandoffSelection,
  type HandoffSelectionRef,
} from './handoffSelection';

describe('resolveHandoffTarget', () => {
  // Scenario 1: engine selected only -> blocked hint.
  it('blocks when the local engine is the latest selection', () => {
    expect(resolveHandoffTarget('local', true, null)).toEqual({ kind: 'blocked' });
  });

  it('blocks the engine selection even when a saved HTTP source exists (no stale-server leak)', () => {
    // PR #91 fail-closed rule: an engine selection must never hand off to the
    // stale saved server.
    expect(resolveHandoffTarget('local', true, 'srv-1')).toEqual({ kind: 'blocked' });
    expect(resolveHandoffTarget('local', false, 'srv-1')).toEqual({ kind: 'blocked' });
  });

  // Scenario 2: engine selected, THEN an HTTP TorrServer selected -> the
  // handoff proceeds to that HTTP source even though isActive() is still true.
  it('hands off to the HTTP source selected after the engine while the engine stays active', () => {
    expect(resolveHandoffTarget('srv-2', true, 'srv-1')).toEqual({
      kind: 'source',
      sourceId: 'srv-2',
    });
  });

  it('hands off to the selected source regardless of the engine state', () => {
    expect(resolveHandoffTarget('srv-1', false, null)).toEqual({
      kind: 'source',
      sourceId: 'srv-1',
    });
    // A later engine activation does not revoke an HTTP selection recorded
    // before it; the latest selection wins either way.
    expect(resolveHandoffTarget('srv-1', true, 'srv-2')).toEqual({
      kind: 'source',
      sourceId: 'srv-1',
    });
  });

  // Scenario 3: HTTP-only (nothing chosen this session) -> proceeds through
  // the persisted-state seed.
  it('seeds the active HTTP source when nothing was selected and the engine is not active', () => {
    expect(resolveHandoffTarget(null, false, 'srv-1')).toEqual({
      kind: 'source',
      sourceId: 'srv-1',
    });
  });

  it('blocks the null seed when the engine is active (PR #91 priority)', () => {
    expect(resolveHandoffTarget(null, true, 'srv-1')).toEqual({ kind: 'blocked' });
  });

  it('blocks the null seed when no source exists', () => {
    expect(resolveHandoffTarget(null, false, null)).toEqual({ kind: 'blocked' });
  });
});

// CodeRabbit PR #92 follow-up (sticky invalidation): the generation mechanism
// behind the catalog handoff cancellation predicate. The old predicate
// compared the selection VALUE against the starting value; an SSID auto-switch
// A -> B -> A during the pending TLS wait returns to the starting value and
// slipped through. The generation is monotonic, so ANY write invalidates.
describe('writeHandoffSelection / isSelectionStale', () => {
  it('advances the generation on every write and stores the value', () => {
    const ref: HandoffSelectionRef = { current: null, generation: 0 };
    writeHandoffSelection(ref, 'srv-1');
    expect(ref.current).toBe('srv-1');
    expect(ref.generation).toBe(1);
    writeHandoffSelection(ref, 'local');
    expect(ref.current).toBe('local');
    expect(ref.generation).toBe(2);
  });

  it('A -> B -> A stays stale: the round-trip is caught where the value comparison misses it', () => {
    // The exact CodeRabbit scenario: handoff started on 'srv-a'; an SSID
    // auto-switch writes 'srv-b' and then back to 'srv-a' during the TLS wait.
    const ref: HandoffSelectionRef = { current: 'srv-a', generation: 7 };
    const startedGeneration = ref.generation;
    writeHandoffSelection(ref, 'srv-b'); // auto-switch away
    writeHandoffSelection(ref, 'srv-a'); // auto-switch back
    // Value comparison (old predicate) would read "unchanged" here:
    expect(ref.current).toBe('srv-a');
    // The sticky generation still sees both writes:
    expect(isSelectionStale(ref, startedGeneration)).toBe(true);
  });

  it('reports fresh while no write landed since the capture', () => {
    const ref: HandoffSelectionRef = { current: 'srv-a', generation: 3 };
    expect(isSelectionStale(ref, ref.generation)).toBe(false);
    writeHandoffSelection(ref, null);
    expect(isSelectionStale(ref, 3)).toBe(true);
  });

  it('invalidates on engine and seed writes too (every write site is sticky)', () => {
    const ref: HandoffSelectionRef = { current: 'srv-a', generation: 0 };
    const startedGeneration = ref.generation;
    writeHandoffSelection(ref, 'local'); // engine select
    expect(isSelectionStale(ref, startedGeneration)).toBe(true);
    writeHandoffSelection(ref, 'srv-b'); // HTTP select
    expect(isSelectionStale(ref, startedGeneration)).toBe(true);
  });
});