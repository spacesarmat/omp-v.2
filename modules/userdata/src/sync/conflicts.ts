/**
 * Conflict resolution helpers (plan 3, task 3.1).
 *
 * Spec authority: docs/knowledge/06-Backend/User Data and Sync.md
 * («Контракт /v1/sync/*», правила 3, 5, 16).
 *
 * On `conflict` the server returns the LWW winner; the client applies it
 * verbatim and drops the op. Applying server state NEVER queues a new outbox
 * op (the winning revision already lives on the server). Rule 16 exception:
 * ops the user explicitly saved during profile recovery are deferred to an
 * explicit user action instead of being overwritten (handled by pushQueue).
 *
 * Task 3.3 extends this module with the two-device conflict simulations.
 */

import { UserDataError } from '../errors.js';
import type { UserDataStore } from '../store.js';
import type { OutboxEntity } from '../types.js';

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('transaction error'));
  });
}

/** Outbox entity -> local store name (torrents/torrentMediaLinks differ). */
export const ENTITY_STORES: Readonly<Record<OutboxEntity, string>> = Object.freeze({
  progress: 'progress',
  history: 'history',
  watchlist: 'watchlist',
  favorites: 'favorites',
  ratings: 'ratings',
  lists: 'lists',
  listItems: 'listItems',
  prefs: 'prefs',
  torrent: 'torrents',
  torrentMediaLinks: 'torrentMediaLinks',
  profile: 'profiles',
});

/**
 * KeyPath properties per entity, in key order. Composite entity keys are the
 * canonical JSON form (types.ts `compositeKey`), so parsing the key and
 * mapping the parts onto these properties reconstructs the IDB key. Scalar
 * keyPath entities (history/listId, lists/listId, torrents/infohash,
 * profiles/profileId, prefs is composite) use the raw key string.
 */
export const ENTITY_KEY_PROPS: Readonly<Record<OutboxEntity, readonly string[]>> =
  Object.freeze({
    progress: ['profileId', 'mediaType', 'tmdbId', 'season', 'episode'],
    history: ['eventId'],
    watchlist: ['profileId', 'mediaType', 'tmdbId'],
    favorites: ['profileId', 'mediaType', 'tmdbId'],
    ratings: ['profileId', 'mediaType', 'tmdbId'],
    lists: ['listId'],
    listItems: ['listId', 'mediaType', 'tmdbId'],
    prefs: ['profileId', 'key'],
    torrent: ['infohash'],
    torrentMediaLinks: ['infohash', 'mediaType', 'tmdbId', 'season', 'episode'],
    profile: ['profileId'],
  });

const SCALAR_KEY_ENTITIES: ReadonlySet<OutboxEntity> = new Set<OutboxEntity>([
  'history',
  'lists',
  'torrent',
  'profile',
]);

/** Reconstructs the IDB key for an entityKey string (canonical JSON form). */
export function idbKeyFor(entity: OutboxEntity, entityKey: string): unknown {
  if (SCALAR_KEY_ENTITIES.has(entity)) {
    // Scalar keyPath: the entity key IS the raw key (always a string here:
    // eventIds, listIds, infohashes, profileIds).
    return entityKey;
  }
  let parts: unknown;
  try {
    parts = JSON.parse(entityKey);
  } catch {
    throw new UserDataError('INVALID_INPUT', `malformed composite entityKey for ${entity}`);
  }
  if (!Array.isArray(parts)) {
    throw new UserDataError('INVALID_INPUT', `malformed composite entityKey for ${entity}`);
  }
  return parts;
}

/**
 * Applies the server's winning revision (conflict result) to the local store.
 * No outbox op is created. An unknown entity is a programming error and
 * throws; a malformed server payload fails the transaction loudly.
 */
export async function applyServerState(
  store: UserDataStore,
  entity: OutboxEntity,
  server: Record<string, unknown> | undefined,
): Promise<void> {
  if (server === undefined) {
    return;
  }
  const storeName = ENTITY_STORES[entity];
  if (storeName === undefined) {
    throw new UserDataError('INVALID_INPUT', `cannot apply unknown sync entity: ${entity}`);
  }
  const tx = store.database.db.transaction(storeName, 'readwrite');
  tx.objectStore(storeName).put(server);
  await done(tx);
}

/**
 * True when the local store holds a confirmed tombstone for the entity key
 * (the deletion was observed by this device, e.g. via pull). Used by the
 * PROFILE_DATA_STALE_EPOCH resolution for pre-recovery ops (spec rule 16):
 * a stale offline edit against a confirmed deletion is dropped, not held.
 */
export async function hasConfirmedTombstone(
  store: UserDataStore,
  entity: OutboxEntity,
  entityKey: string,
): Promise<boolean> {
  const storeName = ENTITY_STORES[entity];
  if (storeName === undefined) {
    return false;
  }
  const key = idbKeyFor(entity, entityKey);
  const tx = store.database.db.transaction(storeName, 'readonly');
  const request = tx.objectStore(storeName).get(key as IDBValidKey);
  const row = await new Promise<Record<string, unknown> | undefined>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result as Record<string, unknown> | undefined);
    request.onerror = () => reject(request.error);
  });
  await done(tx);
  return row?.['deleted'] === true;
}
