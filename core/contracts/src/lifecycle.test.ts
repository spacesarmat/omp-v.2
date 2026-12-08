import { describe, expect, it } from 'vitest';
import {
  LIFECYCLE_TRANSITIONS,
  canTransition,
  type ModuleState,
} from './lifecycle.js';

const SPEC_STATES: readonly ModuleState[] = [
  'discovered',
  'validated',
  'resolved',
  'initialized',
  'active',
  'disabled',
  'failed',
  'incompatible',
  'blocked',
];

describe('lifecycle', () => {
  it('allows documented forward transitions', () => {
    expect(canTransition('discovered', 'validated')).toBe(true);
    expect(canTransition('validated', 'resolved')).toBe(true);
    expect(canTransition('resolved', 'initialized')).toBe(true);
    expect(canTransition('initialized', 'active')).toBe(true);
    expect(canTransition('active', 'disabled')).toBe(true);
    expect(canTransition('disabled', 'initialized')).toBe(true);
  });

  it('rejects skipped and backward transitions', () => {
    expect(canTransition('discovered', 'active')).toBe(false);
    expect(canTransition('active', 'resolved')).toBe(false);
    expect(canTransition('failed', 'active')).toBe(false);
  });

  it('covers every state in the table', () => {
    expect(Object.keys(LIFECYCLE_TRANSITIONS).sort()).toEqual(
      [...SPEC_STATES].sort(),
    );
  });
});
