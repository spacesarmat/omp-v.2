// handoffRetry tests (plan Task 4, spec 2026-12-29-mobile-catalog-extension):
// the pure decision helper for the auth-failed handoff retry. The retry fires
// ONLY when the handoff outcome was auth_failed AND the credentials just saved
// through saveCredentialsAndRetry actually connected; the single-use guard
// keeps the re-run at exactly one dispatch per auth failure.

import { describe, expect, it } from 'vitest';
import { createRetryGuard, shouldRetryAfterAuth } from './handoffRetry';

describe('shouldRetryAfterAuth', () => {
  it('retries only on auth_failed with credentials saved', () => {
    expect(shouldRetryAfterAuth({ status: 'auth_failed' }, true)).toBe(true);
  });

  it('does not retry auth_failed when credentials were not saved', () => {
    expect(shouldRetryAfterAuth({ status: 'auth_failed' }, false)).toBe(false);
  });

  it('does not retry any other outcome, saved or not', () => {
    expect(shouldRetryAfterAuth({ status: 'added' }, true)).toBe(false);
    expect(shouldRetryAfterAuth({ status: 'failed' }, true)).toBe(false);
    expect(shouldRetryAfterAuth({ status: 'no_source' }, true)).toBe(false);
    expect(shouldRetryAfterAuth({ status: 'added' }, false)).toBe(false);
    expect(shouldRetryAfterAuth({ status: 'failed' }, false)).toBe(false);
    expect(shouldRetryAfterAuth({ status: 'no_source' }, false)).toBe(false);
  });
});

describe('createRetryGuard (single use)', () => {
  it('consume() returns true exactly once', () => {
    const guard = createRetryGuard();
    expect(guard.consume()).toBe(true);
    expect(guard.consume()).toBe(false);
    expect(guard.consume()).toBe(false);
  });

  it('guards are independent (a fresh auth failure gets a fresh guard)', () => {
    const first = createRetryGuard();
    const second = createRetryGuard();
    expect(first.consume()).toBe(true);
    expect(first.consume()).toBe(false);
    expect(second.consume()).toBe(true);
  });
});