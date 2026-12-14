/**
 * Migration chain (plan 2, task 2.1).
 *
 * Declarative: each step creates the stores introduced in that version
 * (VERSION_STORES in schema.ts). Upgrades are additive — existing stores and
 * their data are never dropped or rewritten here; data transformations get
 * their own explicit steps when a future schema version needs them.
 */

import { UserDataError } from './errors.js';
import { VERSION_STORES, type StoreSpec } from './schema.js';

export interface MigrationStep {
  version: number;
  up(db: IDBDatabase): void;
}

function createStore(db: IDBDatabase, spec: StoreSpec): void {
  if (db.objectStoreNames.contains(spec.name)) {
    return; // idempotent: store already present
  }
  const store = db.createObjectStore(spec.name, {
    ...(spec.keyPath !== undefined ? { keyPath: spec.keyPath } : {}),
    ...(spec.autoIncrement !== undefined ? { autoIncrement: spec.autoIncrement } : {}),
  });
  for (const index of spec.indexes) {
    store.createIndex(index.name, index.keyPath, {
      ...(index.unique !== undefined ? { unique: index.unique } : {}),
    });
  }
}

function applyVersionStores(db: IDBDatabase, version: number): void {
  const specs = VERSION_STORES[version];
  if (specs === undefined) {
    throw new UserDataError(
      'SCHEMA_VERSION_UNKNOWN',
      `no store layout defined for schema version ${String(version)}`,
    );
  }
  for (const spec of specs) {
    createStore(db, spec);
  }
}

export const MIGRATIONS: readonly MigrationStep[] = Object.freeze(
  Object.keys(VERSION_STORES)
    .map(Number)
    .sort((a, b) => a - b)
    .map((version) => ({
      version,
      up: (db: IDBDatabase): void => {
        applyVersionStores(db, version);
      },
    })),
);

export const LATEST_SCHEMA_VERSION: number =
  MIGRATIONS[MIGRATIONS.length - 1]?.version ?? 0;

/** True when a migration step exists for the given version. */
export function hasMigration(version: number): boolean {
  return MIGRATIONS.some((step) => step.version === version);
}
