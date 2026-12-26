// Task 13: TrustFlowPlatform wired to the task-10 native impls
// (src/platform/tlsFingerprint.ts). `secrets` is passed to
// createMobileHttpTransport for factory symmetry; the raw transport never
// reads it — credentials reach requests as Authorization headers from
// SecureTransport (tlsFingerprint.ts header).
import type { SecretStore } from '@omp/torrserver';
import type { TrustFlowPlatform } from '../services/torrserverTrustFlow';
import { createMobileHttpTransport, getPeerFingerprint } from './tlsFingerprint';

export function createTrustFlowPlatform(secrets: SecretStore): TrustFlowPlatform {
  return {
    getPeerFingerprint,
    createTransport: (trust) => createMobileHttpTransport(secrets, trust),
  };
}