// Auth-failed handoff retry helpers (plan Task 4, spec
// 2026-12-29-mobile-catalog-extension). Pure decision logic for the
// CatalogDetailScreen AuthModal flow: a magnet handoff that answered
// `auth_failed` opens the existing AuthModal; on submit the credentials go
// through saveCredentialsAndRetry (SecretStore, ADR-018) and the handoff is
// re-run AT MOST ONCE per auth failure. Kept pure (no RN, no services) so the
// decision is unit-testable in plain Node.

import type { HandoffOutcome } from './torrentHandoff';

/**
 * Retry decision (spec §5): re-run the handoff only when the ORIGINAL handoff
 * outcome was `auth_failed` AND the credentials just saved actually connected
 * (`credentialsSaved` = saveCredentialsAndRetry outcome `connected`). Any
 * other outcome - or a failed credential save - keeps the modal open with its
 * built-in error (the modal never closes on failure).
 */
export function shouldRetryAfterAuth(
  outcome: HandoffOutcome | { status: string },
  credentialsSaved: boolean,
): boolean {
  return outcome.status === 'auth_failed' && credentialsSaved;
}

/**
 * Single-use retry guard: `consume()` returns true on the FIRST call and false
 * forever after, so the re-run fires exactly once per auth failure even if two
 * submits land in the same flush (the modal's busy flag alone is not a
 * synchronous guard). A fresh auth failure arms a fresh guard
 * (createRetryGuard again when the modal opens).
 */
export interface RetryGuard {
  consume(): boolean;
}

export function createRetryGuard(): RetryGuard {
  let used = false;
  return {
    consume(): boolean {
      if (used) return false;
      used = true;
      return true;
    },
  };
}