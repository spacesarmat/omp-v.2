/**
 * Internal access to the storage database of a UserDataStore instance.
 *
 * Domain modules (profiles, torrents, mediaLinks, reconcile, sync/pull, ...)
 * run multi-store transactions through this registry without adding methods
 * to the public UserDataStore API.
 */

import { UserDataError } from '../errors.js';
import type { UserDataStore } from '../store.js';
import type { StorageDatabase } from './types.js';

const storages = new WeakMap<UserDataStore, StorageDatabase>();

export function bindStoreStorage(
  store: UserDataStore,
  storage: StorageDatabase,
): void {
  storages.set(store, storage);
}

export function unbindStoreStorage(store: UserDataStore): void {
  storages.delete(store);
}

/** The store's open StorageDatabase; same error as the old `database` getter. */
export function storageOf(store: UserDataStore): StorageDatabase {
  const storage = storages.get(store);
  if (storage === undefined) {
    throw new UserDataError(
      'INVALID_INPUT',
      'store is not initialized; call init(accountId) first',
    );
  }
  return storage;
}
