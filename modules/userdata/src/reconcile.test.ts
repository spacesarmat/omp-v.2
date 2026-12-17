/**
 * ADR-030 phase 1 Task 5: reconciliation CONTEXT scaffold (ADR-020 §16 /
 * ADR-030 D2.3). resolveReconciliation (map/rename) lands in Tasks 6-7.
 *
 * Spec authority: docs/knowledge ADR-020 §16 (map/rename resolution of the
 * device default profile), ADR-030 D2.3/D6.2a (never silently drop the
 * default-profile creation op).
 */

import { IDBFactory } from 'fake-indexeddb';
import { beforeEach, describe, expect, it } from 'vitest';
import { getReconciliationContext } from './reconcile.js';
import { UserDataStore } from './store.js';
import type { PendingReconciliation, Profile } from './types.js';

const LOCAL_PROFILE: Profile = {
  profileId: 'local-1',
  kind: 'adult',
  name: 'Мой профиль',
  familyVisible: true,
  createdAt: 1,
};

const PENDING: PendingReconciliation = {
  opId: 'op-1',
  localProfileId: 'local-1',
  localName: 'мой профиль',
  rejectedAt: 1000,
};

function txDone(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('error'));
  });
}

async function putProfile(store: UserDataStore, profile: Profile): Promise<void> {
  const tx = store.database.db.transaction('profiles', 'readwrite');
  tx.objectStore('profiles').put(profile);
  await txDone(tx);
}

describe('getReconciliationContext (ADR-030 D2.3, phase 1 Task 5)', () => {
  let store: UserDataStore;

  beforeEach(async () => {
    store = new UserDataStore({ factory: new IDBFactory() });
    await store.init('acc1');
  });

  it('assembles the context: pending, local profile, name candidate and candidates', async () => {
    await putProfile(store, LOCAL_PROFILE);
    // Server-confirmed profiles carry a dataEpoch (server-assigned, delivered
    // by sync); srv-1 collides with the local name case-insensitively.
    await putProfile(store, {
      profileId: 'srv-1',
      kind: 'adult',
      name: 'МОЙ ПРОФИЛЬ',
      familyVisible: true,
      dataEpoch: 'E1',
      createdAt: 2,
    });
    await putProfile(store, {
      profileId: 'srv-2',
      kind: 'kids',
      name: 'Kids',
      familyVisible: false,
      dataEpoch: 'E2',
      createdAt: 3,
    });
    // Not server-confirmed (no dataEpoch yet): never a candidate.
    await putProfile(store, {
      profileId: 'srv-3',
      kind: 'adult',
      name: 'Other',
      familyVisible: true,
      createdAt: 4,
    });
    await store.setPendingReconciliation(PENDING);

    const ctx = await getReconciliationContext(store);

    expect(ctx?.pending).toEqual(PENDING);
    expect(ctx?.localProfile).toEqual(LOCAL_PROFILE);
    expect(ctx?.nameCandidate).toEqual({
      profileId: 'srv-1',
      name: 'МОЙ ПРОФИЛЬ',
      familyVisible: true,
      dataEpoch: 'E1',
    });
    expect(ctx?.candidates).toEqual([
      { profileId: 'srv-1', name: 'МОЙ ПРОФИЛЬ', familyVisible: true, dataEpoch: 'E1' },
      { profileId: 'srv-2', name: 'Kids', familyVisible: false, dataEpoch: 'E2' },
    ]);
  });

  it('same name WITHOUT dataEpoch is not a candidate (not server-confirmed)', async () => {
    await putProfile(store, LOCAL_PROFILE);
    await putProfile(store, {
      profileId: 'srv-x',
      kind: 'adult',
      name: 'мой профиль',
      familyVisible: true,
      createdAt: 2,
    });
    await store.setPendingReconciliation(PENDING);

    const ctx = await getReconciliationContext(store);

    expect(ctx?.nameCandidate).toBeUndefined();
    expect(ctx?.candidates).toEqual([]);
  });

  it('no pending reconciliation -> undefined (nothing to confirm)', async () => {
    expect(await getReconciliationContext(store)).toBeUndefined();
  });
});
