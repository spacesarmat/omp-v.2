/**
 * Export/import and quotas (plan 2, task 2.4).
 *
 * The export bundle carries ONLY syncable stores (spec «User Data and Sync»:
 * device-local torrserverSources/torrentSources, activeProfileId, outbox and
 * cursor never leave the device). Import is additive with last-writer-wins
 * merge on duplicate keys and refuses unknown stores/versions. When storage
 * is full (QuotaExceededError), the syncable user data is kept and only
 * caches may be dropped - the cache store itself lives in the apps layer, so
 * here the contract is: the error surfaces as QUOTA_EXCEEDED and nothing
 * half-written remains (each import runs in one transaction).
 */

import { UserDataError } from './errors.js';
import { storageOf } from './storage/context.js';
import { EXPORT_FORMAT, EXPORT_STORES, type ExportBundle } from './types.js';
import type { UserDataStore } from './store.js';

/** Stores the bundle may contain; anything else is rejected. */
const ALLOWED_STORES: readonly string[] = EXPORT_STORES;

function isExportBundle(value: unknown): value is ExportBundle {
  if (typeof value !== 'object' || value === null) return false;
  const b = value as ExportBundle;
  return b.format === EXPORT_FORMAT && typeof b.schemaVersion === 'number';
}

function isQuotaError(err: unknown): boolean {
  if (err instanceof UserDataError) {
    return err.code === 'QUOTA_EXCEEDED';
  }
  return (
    typeof err === 'object' &&
    err !== null &&
    (err as { name?: string }).name === 'QuotaExceededError'
  );
}

/** Maps a storage error to a UserDataError code. */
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
  const storage = storageOf(store);
  const stores: Record<string, readonly unknown[]> = {};
  for (const name of ALLOWED_STORES) {
    stores[name] = await storage.transaction(name, 'readonly', (tx) =>
      tx.getAll<unknown>(name),
    );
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

  try {
    await storageOf(store).transaction(
      [...ALLOWED_STORES],
      'readwrite',
      async (tx) => {
        for (const name of Object.keys(bundle.stores)) {
          for (const record of bundle.stores[name] ?? []) {
            await tx.put(name, record); // put overwrites duplicate keys (LWW)
          }
        }
      },
    );
  } catch (err) {
    throw asUserDataError(err);
  }
}
