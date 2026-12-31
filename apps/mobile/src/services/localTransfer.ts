// WP6: local container transfer orchestration for the mobile UI and
// composition root. The core transaction lives in @omp/userdata
// (localTransfer.ts); this module builds the confirmation prompt and handles
// the post-commit cleanup: delete the legacy history key, close and delete
// `omp-userdata-local`. Logs are tag-only (no titles, ids or history).

import {
  FAMILY_PROFILE_ID,
  getReconciliationContext,
  listProfiles,
  localTransferSnapshotFingerprint,
  readLocalTransferAccountId,
  readLocalTransferAccountMarker,
  readLocalTransferSnapshot,
  transferLocalContainerToAccount,
  type LocalTransferCounts,
  type LocalTransferMarker,
  type UserDataStore,
} from '@omp/userdata';
import { errorTag } from './errorTag';

export interface LocalTransferProfileOption {
  profileId: string;
  name: string;
  familyVisible: boolean;
  dataEpoch?: string;
}

export interface LocalTransferReconciliationView {
  localProfileId: string;
  localName: string;
  candidates: LocalTransferProfileOption[];
  nameCandidate?: LocalTransferProfileOption;
}

export interface LocalTransferPrompt {
  accountId: string;
  counts: {
    history: number;
    progress: number;
    watchlist: number;
    mediaMeta: number;
  };
  profiles: LocalTransferProfileOption[];
  reconciliation?: LocalTransferReconciliationView;
}

export type LocalTransferState =
  | { kind: 'none' }
  | { kind: 'blocked'; accountId: string }
  | { kind: 'already'; marker: LocalTransferMarker }
  | { kind: 'prompt'; prompt: LocalTransferPrompt };

export type ExecuteLocalTransferResult =
  | {
      status: 'transferred';
      already: boolean;
      counts: LocalTransferCounts;
      localDeleted: boolean;
    }
  | {
      status: 'blocked';
      reason: 'transferred-to-other-account';
      accountId: string;
    };

function toOption(profile: {
  profileId: string;
  name: string;
  familyVisible: boolean;
  dataEpoch?: string;
}): LocalTransferProfileOption {
  return {
    profileId: profile.profileId,
    name: profile.name,
    familyVisible: profile.familyVisible,
    ...(typeof profile.dataEpoch === 'string'
      ? { dataEpoch: profile.dataEpoch }
      : {}),
  };
}

/**
 * Inspects the local container and the account container for the transfer UI.
 * Returns `already` when the account marker exists (cleanup retry), `blocked`
 * when the local container was already transferred to another account, or a
 * prompt when local live data waits for explicit confirmation.
 */
export async function inspectLocalTransfer(options: {
  localStore: UserDataStore;
  accountStore: UserDataStore;
  accountId: string;
}): Promise<LocalTransferState> {
  const localAccountId = await readLocalTransferAccountId(options.localStore);
  if (localAccountId !== undefined && localAccountId !== options.accountId) {
    return { kind: 'blocked', accountId: localAccountId };
  }
  const accountMarker = await readLocalTransferAccountMarker(
    options.accountStore,
  );
  const snapshot = await readLocalTransferSnapshot(options.localStore);
  const hasLiveData =
    snapshot !== undefined &&
    (snapshot.history.length > 0 ||
      snapshot.progress.length > 0 ||
      snapshot.watchlist.length > 0 ||
      snapshot.mediaMeta.length > 0);
  if (accountMarker !== undefined) {
    // Only the exact container and rows that were transferred may be cleaned
    // up. A fresh empty container is also already-retired: the account marker
    // proves the transfer happened, and the facade must use the account
    // profile instead of a recreated local handle. A fresh container with new
    // watches is offered for another transfer instead of being deleted by an
    // old marker.
    const sameContainer =
      localAccountId === options.accountId ||
      (snapshot !== undefined &&
        snapshot.localContainerId === accountMarker.localContainerId);
    if (sameContainer) {
      const sameRows =
        snapshot !== undefined &&
        accountMarker.localFingerprint !== undefined &&
        localTransferSnapshotFingerprint(snapshot) ===
          accountMarker.localFingerprint;
      if (sameRows || !hasLiveData) {
        return { kind: 'already', marker: accountMarker };
      }
    } else if (!hasLiveData) {
      return { kind: 'already', marker: accountMarker };
    }
  }
  if (snapshot === undefined) {
    return { kind: 'none' };
  }
  const counts = {
    history: snapshot.history.length,
    progress: snapshot.progress.length,
    watchlist: snapshot.watchlist.length,
    mediaMeta: snapshot.mediaMeta.length,
  };
  if (counts.history + counts.progress + counts.watchlist === 0) {
    return { kind: 'none' };
  }
  const reconciliationContext = await getReconciliationContext(
    options.accountStore,
  );
  const pending = reconciliationContext?.pending;
  const profiles = (await listProfiles(options.accountStore))
    .filter(
      (profile) =>
        profile.profileId !== FAMILY_PROFILE_ID &&
        profile.profileId !== pending?.localProfileId,
    )
    .map(toOption);
  const reconciliation: LocalTransferReconciliationView | undefined =
    reconciliationContext === undefined || accountMarker !== undefined
      ? undefined
      : {
          localProfileId: reconciliationContext.pending.localProfileId,
          localName: reconciliationContext.pending.localName,
          candidates: reconciliationContext.candidates.map(toOption),
          ...(reconciliationContext.nameCandidate !== undefined
            ? {
                nameCandidate: toOption(
                  reconciliationContext.nameCandidate,
                ),
              }
            : {}),
        };
  return {
    kind: 'prompt',
    prompt: {
      accountId: options.accountId,
      counts,
      profiles,
      ...(reconciliation !== undefined ? { reconciliation } : {}),
    },
  };
}

/**
 * Runs the account transaction, then deletes the legacy key (only after the
 * commit) and closes/deletes the local database. A cleanup failure keeps the
 * account marker; a retry sees `already` and does not duplicate data.
 */
export async function executeLocalTransfer(options: {
  localStore: UserDataStore;
  accountStore: UserDataStore;
  accountId: string;
  targetProfileId: string;
  closeLocalStore: () => void;
  deleteLocalDatabase: () => Promise<void>;
  deleteLegacyHistory?: () => Promise<void>;
  now?: number;
}): Promise<ExecuteLocalTransferResult> {
  const result = await transferLocalContainerToAccount({
    localStore: options.localStore,
    accountStore: options.accountStore,
    accountId: options.accountId,
    targetProfileId: options.targetProfileId,
    ...(options.now !== undefined ? { now: options.now } : {}),
  });
  if (result.status === 'blocked') {
    return result;
  }
  if (options.deleteLegacyHistory !== undefined) {
    try {
      await options.deleteLegacyHistory();
    } catch (error) {
      console.warn('[omp] local transfer legacy delete failed:', errorTag(error));
    }
  }
  let localDeleted = false;
  try {
    options.closeLocalStore();
    await options.deleteLocalDatabase();
    localDeleted = true;
  } catch (error) {
    console.warn('[omp] local transfer local cleanup failed:', errorTag(error));
  }
  return {
    status: 'transferred',
    already: result.already,
    counts: result.counts,
    localDeleted,
  };
}
