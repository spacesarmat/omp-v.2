/**
 * Transfer of the device-local mobile container into an account container
 * (WP6, ADR-030 Final Amendment 2).
 *
 * The transfer copies the live local history, zero progress markers,
 * watchlist rows and device-local mediaMeta into `omp-userdata-<accountId>`
 * in ONE account transaction. History eventIds are preserved (existing ones
 * are skipped), existing progress/watchlist rows (live or tombstone) are
 * never overwritten, and new history/progress/watchlist outbox ops carry
 * `intent: 'add'` plus the target profile dataEpoch when it is confirmed.
 * The account marker `meta.localHistoryTransferV1` makes a repeat idempotent.
 * After the account commit the local container is marked with
 * `meta.transferredToAccountId=<accountId>`; a transfer to a different
 * account is then blocked. The caller closes and deletes the local database
 * after this function resolves.
 */

import { UserDataError } from './errors.js';
import {
  ACCOUNT_HISTORY_MIGRATION_META_PREFIX,
  LOCAL_HISTORY_MIGRATION_META_KEY,
} from './localHistory.js';
import { storageOf } from './storage/context.js';
import type {
  StorageKey,
  StorageTransaction,
} from './storage/types.js';
import { stampQueueOrders } from './storage/txHelpers.js';
import type { UserDataStore } from './store.js';
import {
  FAMILY_PROFILE_ID,
  compositeKey,
  progressKey,
  type HistoryEvent,
  type MediaMeta,
  type OutboxOp,
  type Profile,
  type Progress,
  type WatchlistItem,
} from './types.js';

export const LOCAL_TRANSFER_ACCOUNT_META_KEY = 'localHistoryTransferV1';
export const LOCAL_TRANSFERRED_TO_ACCOUNT_META_KEY = 'transferredToAccountId';
const LOCAL_DEVICE_ID_META_KEY = 'deviceId';

export interface LocalTransferCounts {
  history: number;
  progress: number;
  watchlist: number;
  mediaMeta: number;
  outbox: number;
}

export interface LocalTransferSnapshot {
  localContainerId: string;
  localProfileId: string;
  history: HistoryEvent[];
  progress: Progress[];
  watchlist: WatchlistItem[];
  mediaMeta: MediaMeta[];
}

export interface LocalTransferMarker {
  version: 1;
  localContainerId: string;
  localProfileId: string;
  accountId: string;
  targetProfileId: string;
  transferredAt: number;
  counts: LocalTransferCounts;
  /** Fingerprint of the copied local live rows; detects writes after transfer. */
  localFingerprint?: string;
}

export interface TransferLocalContainerOptions {
  localStore: UserDataStore;
  accountStore: UserDataStore;
  accountId: string;
  targetProfileId: string;
  now?: number;
}

export type LocalTransferResult =
  | {
      status: 'transferred';
      already: boolean;
      counts: LocalTransferCounts;
      marker: LocalTransferMarker;
    }
  | {
      status: 'blocked';
      reason: 'transferred-to-other-account';
      accountId: string;
    };

function withEpoch<T extends { dataEpoch?: string }>(
  row: T,
  epoch: string | undefined,
): T {
  const copy = { ...row };
  if (epoch === undefined) {
    delete copy.dataEpoch;
  } else {
    copy.dataEpoch = epoch;
  }
  return copy;
}

function addTransferOp(
  store: UserDataStore,
  entity: 'history' | 'progress' | 'watchlist',
  entityKey: string,
  fields: Record<string, unknown>,
  epoch: string | undefined,
  now: number,
): OutboxOp {
  return {
    opId: store.nextOpId(),
    entity,
    entityKey,
    fields,
    intent: 'add',
    ...(epoch !== undefined ? { profileDataEpoch: epoch } : {}),
    createdAt: now,
  };
}

function countOf(value: unknown): number {
  return typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.floor(value)
    : 0;
}

function normalizeMarker(value: unknown): LocalTransferMarker | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const raw = value as Partial<LocalTransferMarker>;
  if (
    raw.version !== 1 ||
    typeof raw.accountId !== 'string' ||
    typeof raw.targetProfileId !== 'string'
  ) {
    return undefined;
  }
  const counts = (raw.counts ?? {}) as Partial<LocalTransferCounts>;
  return {
    version: 1,
    localContainerId:
      typeof raw.localContainerId === 'string' ? raw.localContainerId : '',
    localProfileId:
      typeof raw.localProfileId === 'string' ? raw.localProfileId : '',
    accountId: raw.accountId,
    targetProfileId: raw.targetProfileId,
    transferredAt:
      typeof raw.transferredAt === 'number' ? raw.transferredAt : 0,
    counts: {
      history: countOf(counts.history),
      progress: countOf(counts.progress),
      watchlist: countOf(counts.watchlist),
      mediaMeta: countOf(counts.mediaMeta),
      outbox: countOf(counts.outbox),
    },
    ...(typeof raw.localFingerprint === 'string'
      ? { localFingerprint: raw.localFingerprint }
      : {}),
  };
}

/**
 * Stable fingerprint of the live local rows. A new watch, progress update or
 * watchlist/mediaMeta change in the same local container produces a different
 * value, so an old account marker alone never authorizes cleanup of new data.
 */
export function localTransferSnapshotFingerprint(
  snapshot: LocalTransferSnapshot,
): string {
  const stable = (rows: readonly unknown[]): string[] =>
    rows.map((row) => JSON.stringify(row)).sort();
  const payload = JSON.stringify({
    history: stable(snapshot.history),
    progress: stable(snapshot.progress),
    watchlist: stable(snapshot.watchlist),
    mediaMeta: stable(snapshot.mediaMeta),
  });
  let hash = 0x811c9dc5;
  for (let i = 0; i < payload.length; i += 1) {
    hash ^= payload.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `${payload.length.toString(16)}-${(hash >>> 0).toString(16)}`;
}

function snapshotHasLiveData(snapshot: LocalTransferSnapshot): boolean {
  return (
    snapshot.history.length > 0 ||
    snapshot.progress.length > 0 ||
    snapshot.watchlist.length > 0 ||
    snapshot.mediaMeta.length > 0
  );
}

async function readMetaValue<T>(
  tx: StorageTransaction,
  key: string,
): Promise<T | undefined> {
  const row = await tx.get<{ key: string; value?: unknown }>('meta', key);
  return row?.value as T | undefined;
}

/** Account id recorded on the local container, if a transfer already ran. */
export async function readLocalTransferAccountId(
  localStore: UserDataStore,
): Promise<string | undefined> {
  const storage = storageOf(localStore);
  const value = await storage.transaction('meta', 'readonly', (tx) =>
    readMetaValue<unknown>(tx, LOCAL_TRANSFERRED_TO_ACCOUNT_META_KEY),
  );
  return typeof value === 'string' && value !== '' ? value : undefined;
}

/** Account marker written by a completed local transfer. */
export async function readLocalTransferAccountMarker(
  accountStore: UserDataStore,
): Promise<LocalTransferMarker | undefined> {
  const storage = storageOf(accountStore);
  const value = await storage.transaction('meta', 'readonly', (tx) =>
    readMetaValue<unknown>(tx, LOCAL_TRANSFER_ACCOUNT_META_KEY),
  );
  return normalizeMarker(value);
}

/**
 * Reads the live local container data (one local personal profile). Deleted
 * local history/progress rows are deletion markers, not data to upload.
 */
export async function readLocalTransferSnapshot(
  localStore: UserDataStore,
): Promise<LocalTransferSnapshot | undefined> {
  const storage = storageOf(localStore);
  return storage.transaction(
    ['profiles', 'history', 'progress', 'watchlist', 'mediaMeta', 'meta'],
    'readonly',
    async (tx) => {
      const profiles = (await tx.getAll<Profile>('profiles'))
        .filter((profile) => profile.deleted !== true)
        .sort(
          (a, b) =>
            a.createdAt - b.createdAt ||
            (a.profileId < b.profileId ? -1 : a.profileId > b.profileId ? 1 : 0),
        );
      const profile = profiles[0];
      if (profile === undefined) return undefined;
      const deviceId = await readMetaValue<unknown>(
        tx,
        LOCAL_DEVICE_ID_META_KEY,
      );
      const [historyRows, progressRows, watchlistRows, mediaMetaRows] =
        await Promise.all([
          tx.getAllByIndex<HistoryEvent>(
            'history',
            'byProfile',
            profile.profileId,
          ),
          tx.getAllByIndex<Progress>(
            'progress',
            'byProfile',
            profile.profileId,
          ),
          tx.getAllByIndex<WatchlistItem>(
            'watchlist',
            'byProfile',
            profile.profileId,
          ),
          tx.getAll<MediaMeta>('mediaMeta'),
        ]);
      return {
        localContainerId:
          typeof deviceId === 'string' && deviceId !== ''
            ? deviceId
            : profile.profileId,
        localProfileId: profile.profileId,
        history: historyRows
          .filter((row) => row.deleted !== true)
          .map((row) => ({ ...row })),
        progress: progressRows
          .filter((row) => row.deleted !== true)
          .map((row) => ({ ...row })),
        watchlist: watchlistRows
          .filter((row) => row.deleted !== true)
          .map((row) => ({ ...row })),
        mediaMeta: mediaMetaRows.map((row) => ({ ...row })),
      };
    },
  );
}

async function writeLocalTransferredMarker(
  localStore: UserDataStore,
  accountId: string,
): Promise<boolean> {
  const storage = storageOf(localStore);
  return storage.transaction('meta', 'readwrite', async (tx) => {
    const current = await readMetaValue<unknown>(
      tx,
      LOCAL_TRANSFERRED_TO_ACCOUNT_META_KEY,
    );
    if (current === accountId) return false;
    await tx.put('meta', {
      key: LOCAL_TRANSFERRED_TO_ACCOUNT_META_KEY,
      value: accountId,
    });
    return true;
  });
}

/** Removes the local binding only when it still points at this account. */
async function clearLocalTransferredMarker(
  localStore: UserDataStore,
  accountId: string,
): Promise<void> {
  const storage = storageOf(localStore);
  await storage.transaction('meta', 'readwrite', async (tx) => {
    const current = await readMetaValue<unknown>(
      tx,
      LOCAL_TRANSFERRED_TO_ACCOUNT_META_KEY,
    );
    if (current === accountId) {
      await tx.delete('meta', LOCAL_TRANSFERRED_TO_ACCOUNT_META_KEY);
    }
  });
}

/**
 * Copies the live local container data into the target account profile in one
 * account transaction. The local marker is written after the account commit.
 * A second transfer into the same account returns `already: true` without
 * duplicates; a transfer into another account after the local marker is set
 * returns `blocked`.
 */
export async function transferLocalContainerToAccount(
  options: TransferLocalContainerOptions,
): Promise<LocalTransferResult> {
  const accountId = options.accountId;
  const targetProfileId = options.targetProfileId;
  if (typeof accountId !== 'string' || accountId.trim() === '' || accountId === 'local') {
    throw new UserDataError('INVALID_INPUT', 'accountId must be a non-local account');
  }
  if (typeof targetProfileId !== 'string' || targetProfileId.trim() === '') {
    throw new UserDataError('INVALID_INPUT', 'targetProfileId is required');
  }
  if (targetProfileId === FAMILY_PROFILE_ID) {
    throw new UserDataError(
      'PROFILE_FAMILY_READONLY',
      'the family screen is virtual and cannot own transferred data',
    );
  }

  const localMarker = await readLocalTransferAccountId(options.localStore);
  if (localMarker !== undefined && localMarker !== accountId) {
    return {
      status: 'blocked',
      reason: 'transferred-to-other-account',
      accountId: localMarker,
    };
  }

  const snapshot = (await readLocalTransferSnapshot(options.localStore)) ?? {
    localContainerId: '',
    localProfileId: '',
    history: [],
    progress: [],
    watchlist: [],
    mediaMeta: [],
  };
  const snapshotFingerprint = localTransferSnapshotFingerprint(snapshot);
  const hasLiveData = snapshotHasLiveData(snapshot);
  const localLegacyImported =
    (await storageOf(options.localStore).transaction('meta', 'readonly', (tx) =>
      readMetaValue<unknown>(tx, LOCAL_HISTORY_MIGRATION_META_KEY),
    )) !== undefined;
  const { accountStore } = options;
  const accountStorage = storageOf(options.accountStore);
  const now = options.now ?? Date.now();

  // Claim the local container BEFORE the account commit so a crash in the
  // commit window can never leave it unbound for a second account. Only a
  // claim created by THIS attempt may be cleared again on a failed account
  // transaction; a pre-existing binding is never erased.
  const claimedByThisAttempt = await writeLocalTransferredMarker(
    options.localStore,
    accountId,
  );

  let committed: { already: boolean; marker: LocalTransferMarker };
  try {
    committed = await accountStorage.transaction(
    [
      'profiles',
      'history',
      'progress',
      'watchlist',
      'mediaMeta',
      'outbox',
      'meta',
    ],
    'readwrite',
    async (tx) => {
      const existingMarker = normalizeMarker(
        await readMetaValue<unknown>(tx, LOCAL_TRANSFER_ACCOUNT_META_KEY),
      );
      if (existingMarker !== undefined) {
        // An old marker only authorizes `already` when it describes exactly the
        // current local live rows. New writes after a failed cleanup (or in a
        // fresh container) are copied incrementally into the target profile.
        const sameRows =
          existingMarker.localFingerprint === snapshotFingerprint;
        if (sameRows || !hasLiveData) {
          return { already: true as const, marker: existingMarker };
        }
      }

      const target = await tx.get<Profile>('profiles', targetProfileId);
      if (target === undefined || target.deleted === true) {
        throw new UserDataError('PROFILE_NOT_FOUND', 'transfer target profile not found');
      }
      const targetEpoch =
        typeof target.dataEpoch === 'string' ? target.dataEpoch : undefined;

      const counts: LocalTransferCounts = {
        history: 0,
        progress: 0,
        watchlist: 0,
        mediaMeta: 0,
        outbox: 0,
      };
      const ops: OutboxOp[] = [];

      for (const event of snapshot.history) {
        const existing = await tx.get<HistoryEvent>('history', event.eventId);
        if (existing !== undefined) continue;
        const copied: HistoryEvent = {
          ...withEpoch(event, targetEpoch),
          profileId: targetProfileId,
          deleted: false,
        };
        await tx.put('history', copied);
        ops.push(
          addTransferOp(
            accountStore,
            'history',
            event.eventId,
            { ...copied },
            targetEpoch,
            now,
          ),
        );
        counts.history += 1;
      }

      for (const progress of snapshot.progress) {
        const key: StorageKey = [
          targetProfileId,
          progress.mediaType,
          progress.tmdbId,
          progress.season,
          progress.episode,
        ];
        const existing = await tx.get<Progress>('progress', key);
        // Any existing row (live or tombstone) wins: a zero marker never
        // overwrites real progress or a deletion.
        if (existing !== undefined) continue;
        const copied: Progress = {
          ...withEpoch(progress, targetEpoch),
          profileId: targetProfileId,
          deleted: false,
        };
        await tx.put('progress', copied);
        ops.push(
          addTransferOp(
            accountStore,
            'progress',
            progressKey(copied),
            { ...copied },
            targetEpoch,
            now,
          ),
        );
        counts.progress += 1;
      }

      for (const item of snapshot.watchlist) {
        const key: StorageKey = [
          targetProfileId,
          item.mediaType,
          item.tmdbId,
        ];
        const existing = await tx.get<WatchlistItem>('watchlist', key);
        // A live row keeps its status; a tombstone is never revived.
        if (existing !== undefined) continue;
        const copied: WatchlistItem = {
          profileId: targetProfileId,
          mediaType: item.mediaType,
          tmdbId: item.tmdbId,
          addedAt: item.addedAt,
          status: 'watching',
          updatedAt: item.updatedAt ?? item.addedAt,
          deleted: false,
        };
        await tx.put('watchlist', copied);
        ops.push(
          addTransferOp(
            accountStore,
            'watchlist',
            compositeKey(key),
            { ...copied },
            undefined,
            now,
          ),
        );
        counts.watchlist += 1;
      }

      for (const meta of snapshot.mediaMeta) {
        const key: StorageKey = [meta.mediaType, meta.tmdbId];
        if ((await tx.get<MediaMeta>('mediaMeta', key)) !== undefined) continue;
        await tx.put('mediaMeta', { ...meta });
        counts.mediaMeta += 1;
      }

      if (localLegacyImported) {
        const accountLegacyKey =
          ACCOUNT_HISTORY_MIGRATION_META_PREFIX + targetProfileId;
        const existingLegacyMarker = await tx.get<{
          key: string;
          value?: unknown;
        }>('meta', accountLegacyKey);
        if (existingLegacyMarker === undefined) {
          await tx.put('meta', {
            key: accountLegacyKey,
            value: {
              version: 1,
              profileId: targetProfileId,
              migratedAt: now,
              count: snapshot.history.length,
            },
          });
        }
      }

      counts.outbox = ops.length;
      await stampQueueOrders(tx, ops);
      const marker: LocalTransferMarker = {
        version: 1,
        localContainerId: snapshot.localContainerId,
        localProfileId: snapshot.localProfileId,
        accountId,
        targetProfileId,
        transferredAt: now,
        counts,
        localFingerprint: snapshotFingerprint,
      };
      await tx.put('meta', {
        key: LOCAL_TRANSFER_ACCOUNT_META_KEY,
        value: marker,
      });
      return { already: false as const, marker };
    },
  );
  } catch (error) {
    // Keep the claim when the account marker landed (or cannot be checked),
    // and never erase a binding that existed before this attempt: fail closed
    // for another account. Clear only our own claim when this account really
    // has no transfer marker, so the same account can retry cleanly.
    if (claimedByThisAttempt) {
      try {
        if (
          (await readLocalTransferAccountMarker(options.accountStore)) ===
          undefined
        ) {
          await clearLocalTransferredMarker(options.localStore, accountId);
        }
      } catch {
        // Keep the local claim: fail closed.
      }
    }
    throw error;
  }

  return {
    status: 'transferred',
    already: committed.already,
    counts: committed.marker.counts,
    marker: committed.marker,
  };
}
