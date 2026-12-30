/**
 * Database opening (plan 2, task 2.1).
 *
 * One IndexedDB database per account (`omp-userdata-<accountId>`). The
 * IDBFactory is injected: apps pass `globalThis.indexedDB` (or the platform
 * equivalent); unit tests pass a fresh `fake-indexeddb` factory. This module
 * never touches platform globals directly, keeping the store platform-free.
 *
 * Version policy:
 * - requested version must have a migration step (SCHEMA_VERSION_UNKNOWN);
 * - opening a database stored at a higher version is refused
 *   (SCHEMA_DOWNGRADE) - the client must update first;
 * - upgrades run the migration chain for every version in between.
 */

import { UserDataError } from './errors.js';
import { hasMigration, LATEST_SCHEMA_VERSION, MIGRATIONS } from './migrations.js';
import { DB_SCHEMA_VERSION } from './schema.js';

export interface OpenUserDataOptions {
  /** Platform IDBFactory (globalThis.indexedDB or fake-indexeddb in tests). */
  factory: IDBFactory;
  /** Account id; databases are isolated per account. */
  accountId: string;
  /** Schema version to open; default DB_SCHEMA_VERSION (tests may pin v1). */
  version?: number;
}

export interface UserDataDatabase {
  db: IDBDatabase;
  accountId: string;
  version: number;
  close(): void;
}

export function userDataDatabaseName(accountId: string): string {
  if (typeof accountId !== 'string' || accountId.trim() === '') {
    throw new UserDataError('INVALID_INPUT', 'accountId must be a non-empty string');
  }
  return `omp-userdata-${accountId}`;
}

export async function openUserDataDatabase(
  opts: OpenUserDataOptions,
): Promise<UserDataDatabase> {
  const requested = opts.version ?? DB_SCHEMA_VERSION;
  if (!Number.isInteger(requested) || !hasMigration(requested)) {
    throw new UserDataError(
      'SCHEMA_VERSION_UNKNOWN',
      `no migration for schema version ${String(requested)}; known versions: 1..${String(LATEST_SCHEMA_VERSION)}`,
    );
  }
  const name = userDataDatabaseName(opts.accountId);

  const db = await new Promise<IDBDatabase>((resolve, reject) => {
    const request = opts.factory.open(name, requested);
    request.onupgradeneeded = (event) => {
      const database = request.result;
      const tx = request.transaction;
      if (tx === null) {
        reject(
          new UserDataError(
            'OPEN_FAILED',
            `upgrade of database "${name}" had no transaction`,
          ),
        );
        return;
      }
      const oldVersion = event.oldVersion;
      const newVersion = event.newVersion ?? requested;
      try {
        if (newVersion < oldVersion) {
          // Stored database is newer than the client: refuse to downgrade.
          tx.abort();
          reject(
            new UserDataError(
              'SCHEMA_DOWNGRADE',
              `database "${name}" is at schema version ${String(oldVersion)}, client requested ${String(newVersion)}; update the app first`,
            ),
          );
          return;
        }
        if (oldVersion > LATEST_SCHEMA_VERSION) {
          tx.abort();
          reject(
            new UserDataError(
              'SCHEMA_VERSION_UNKNOWN',
              `database "${name}" is at schema version ${String(oldVersion)}, newer than the latest known version ${String(LATEST_SCHEMA_VERSION)}`,
            ),
          );
          return;
        }
        for (const step of MIGRATIONS) {
          if (step.version > oldVersion && step.version <= newVersion) {
            step.up(database);
          }
        }
      } catch (err) {
        try {
          tx.abort();
        } catch {
          // best effort cleanup
        }
        reject(err);
      }
    };
    request.onblocked = () => {
      reject(
        new UserDataError(
          'OPEN_FAILED',
          `opening database "${name}" was blocked by another connection`,
        ),
      );
    };
    request.onerror = () => {
      // fake-indexeddb (and browsers) surface "stored version is newer" as a
      // VersionError on the open request instead of an upgrade transaction.
      const openError = request.error;
      if (openError?.name === 'VersionError') {
        reject(
          new UserDataError(
            'SCHEMA_DOWNGRADE',
            `database "${name}" is stored at a newer schema version than ${String(requested)}; update the app first`,
            { cause: openError },
          ),
        );
        return;
      }
      reject(
        new UserDataError('OPEN_FAILED', `opening database "${name}" failed`, {
          cause: openError ?? undefined,
        }),
      );
    };
    request.onsuccess = () => resolve(request.result);
  });

  return {
    db,
    accountId: opts.accountId,
    version: db.version,
    close: () => db.close(),
  };
}

/**
 * Deletes the entire user-data database (all stores, including the
 * device-local ones) - the logout clearing step of ADR-016.
 *
 * The caller passes the per-account database name (the service layer
 * computes it via `userDataDatabaseName(accountId)`). The deletion runs
 * through the platform's global IDBFactory (`globalThis.indexedDB`, the
 * same instance apps pass to `openUserDataDatabase`). Call AFTER all
 * connections to the database are closed (store.close()). Per the
 * IndexedDB spec, a blocked delete is NOT cancelled: the request stays
 * QUEUED and completes once the blocking connections close, while the
 * promise rejects with OPEN_FAILED. A same-name open issued while the
 * delete is queued waits behind it in the connection queue (spec §2.8.2),
 * so callers cannot rely on reopening to keep the data or export a
 * backup: treat blocked conservatively without assuming either success
 * or retention (design v2 section 10).
 * Deleting a database that does not exist succeeds (idempotent).
 */
/** Deletes a named database through the given factory. */
export function deleteIndexedDbDatabase(
  factory: IDBFactory,
  name: string,
): Promise<void> {
  return new Promise<void>((resolve, reject) => {
    const request = factory.deleteDatabase(name);
    request.onerror = () => {
      reject(
        new UserDataError('OPEN_FAILED', `deleting database "${name}" failed`, {
          cause: request.error ?? undefined,
        }),
      );
    };
    request.onblocked = () => {
      reject(
        new UserDataError(
          'OPEN_FAILED',
          `deleting database "${name}" is blocked by another open connection`,
        ),
      );
    };
    request.onsuccess = () => resolve();
  });
}

export function deleteUserDataDatabase(name: string): Promise<void> {
  return deleteIndexedDbDatabase(indexedDB, name);
}
