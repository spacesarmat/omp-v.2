/**
 * Reconciliation of the device default profile (ADR-020 §16 / ADR-030 D2.3).
 *
 * When two devices create «Мой профиль» offline, the second device's
 * creation op is rejected PROFILE_NAME_TAKEN and held (pushQueue branch);
 * the user then maps the local data onto the server profile (map, §16a/§16b)
 * or renames the local profile (§16c). This file carries the CONTEXT
 * scaffold (phase 1 Task 5); resolveReconciliation (map/rename) lands in
 * Tasks 6-7.
 */

import { listProfiles } from './profiles.js';
import type { UserDataStore } from './store.js';
import type { PendingReconciliation, Profile } from './types.js';

export interface ReconciliationCandidate {
  profileId: string;
  name: string;
  familyVisible: boolean;
  dataEpoch?: string;
}

/**
 * Context for the UI confirmation (ADR-020 §16 round 8: the user sees the
 * target's familyVisible BEFORE confirming the mapping - CWE-200).
 */
export interface ReconciliationContext {
  pending: PendingReconciliation;
  localProfile: Profile | undefined;
  /**
   * Server profile with the same name (map candidate §16a): dataEpoch known
   * (server-confirmed), not deleted, != localProfileId, name matches
   * case-insensitive.
   */
  nameCandidate: ReconciliationCandidate | undefined;
  /** All other server-confirmed personal profiles (fallback choice §16b). */
  candidates: ReconciliationCandidate[];
}

function toCandidate(profile: Profile): ReconciliationCandidate {
  return {
    profileId: profile.profileId,
    name: profile.name,
    familyVisible: profile.familyVisible,
    ...(typeof profile.dataEpoch === 'string' ? { dataEpoch: profile.dataEpoch } : {}),
  };
}

/**
 * Builds the confirmation context for a pending reconciliation; undefined
 * when nothing is pending. Only server-confirmed profiles (dataEpoch is a
 * string - server-assigned, delivered by sync) are candidates; the local
 * profile and tombstoned rows never are.
 */
export async function getReconciliationContext(
  store: UserDataStore,
): Promise<ReconciliationContext | undefined> {
  const pending = await store.getPendingReconciliation();
  if (pending === undefined) {
    return undefined;
  }
  const profiles = await listProfiles(store); // tombstoned excluded
  const localProfile = profiles.find((p) => p.profileId === pending.localProfileId);
  const serverConfirmed = profiles.filter(
    (p) => p.profileId !== pending.localProfileId && typeof p.dataEpoch === 'string',
  );
  const normalizedLocalName = pending.localName.toLowerCase();
  const nameCandidate = serverConfirmed.find(
    (p) => p.name.toLowerCase() === normalizedLocalName,
  );
  return {
    pending,
    localProfile,
    nameCandidate: nameCandidate === undefined ? undefined : toCandidate(nameCandidate),
    candidates: serverConfirmed.map(toCandidate),
  };
}
