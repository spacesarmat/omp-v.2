/**
 * Export/import and quotas (plan 2, task 2.4).
 *
 * The export bundle carries ONLY syncable stores (spec «User Data and Sync»:
 * device-local torrserverSources/torrentSources, activeProfileId, outbox and
 * cursor never leave the device). Import is additive with last-writer-wins
 * merge on duplicate keys and refuses unknown stores/versions. When storage
 * is full (QuotaExceededError), the syncable user data is kept and only
 * caches may be dropped — the cache store itself lives in the apps layer, so
 * here the contract is: the error surfaces as QUOTA_EXCEEDED and nothing
 * half-written remains (each import runs in one transaction).
 */

import { UserDataError } from './errors.js';
import { EXPORT_FORMAT, EXPORT_STORES, type ExportBundle } from './types.js';
import type { UserDataStore } from './store.js';

/** Stores the bundle may contain; anything else is rejected. */
const ALLOWED_STORES: readonly string[] = EXPORT_STORES;

function isExportBundle(value: unknown): value is ExportBundle {
  if (typeof value !== 'object' || value === null) return false;
  const b = value as ExportBundle;
  return b.format === EXPORT_FORMAT && typeof b.schemaVersion === 'number';
}

/** Reads every record of a store (bounded by the store contents). */
async function readAll<T>(store: UserDataStore, name: string): Promise<T[]> {
  const db = store.database.db;
  const tx = db.transaction(name, 'readonly');
  const rows = await new Promise<T[]>((resolve, reject) => {
    const req = tx.objectStore(name).getAll();
    req.onsuccess = () => resolve(req.result as T[]);
    req.onerror = () => reject(req.error);
  });
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error);
    tx.onerror = () => reject(tx.error);
  });
  return rows;
}

function isQuotaError(err: unknown): boolean {
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { name?: string }).name === 'QuotaExceededError'
  );
}

/** Maps an IDB error to a UserDataError code. */
function asUserDataError(err: unknown): UserDataError {
  if (isQuotaError(err)) {
    return new UserDataError(
      'QUOTA_EXCEEDED',
      'storage quota exceeded; clear caches to continue',
      { cause: err },
    );
  }
  return new UserDataError('INVALID_INPUT', 'import failed', { cause: err });
}

export async function exportAll(store: UserDataStore): Promise<ExportBundle> {
  const stores: Record<string, readonly unknown[]> = {};
  for (const name of ALLOWED_STORES) {
    stores[name] = await readAll(store, name);
  }
  return {
    format: EXPORT_FORMAT,
    schemaVersion: 2,
    exportedAt: Date.now(),
    stores,
  };
}

export async function importAll(
  store: UserDataStore,
  bundle: ExportBundle,
): Promise<void> {
  if (!isExportBundle(bundle)) {
    throw new UserDataError('INVALID_INPUT', 'bundle format mismatch');
  }
  if (bundle.schemaVersion > 2) {
    throw new UserDataError(
      'SCHEMA_VERSION_UNKNOWN',
      `bundle schemaVersion ${String(bundle.schemaVersion)} is newer than this client`,
    );
  }
  for (const name of Object.keys(bundle.stores)) {
    if (!ALLOWED_STORES.includes(name)) {
      throw new UserDataError('INVALID_INPUT', `unknown store in bundle: ${name}`);
    }
  }

  const db = store.database.db;
  let tx: IDBTransaction;
  try {
    tx = db.transaction([...ALLOWED_STORES], 'readwrite');
  } catch (err) {
    throw asUserDataError(err);
  }
  try {
    for (const name of Object.keys(bundle.stores)) {
      const os = tx.objectStore(name);
      for (const record of bundle.stores[name] ?? []) {
        os.put(record); // put overwrites duplicate keys (last-writer-wins)
      }
    }
  } catch (err) {
    try {
      tx.abort();
    } catch {
      // best effort
    }
    throw asUserDataError(err);
  }
  await new Promise<void>((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('error'));
  }).catch((err: unknown) => {
    throw asUserDataError(err);
  });
}