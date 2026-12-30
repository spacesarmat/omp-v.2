/**
 * SQLite migration chain via `PRAGMA user_version` (WP3).
 *
 * Versions mirror `VERSION_STORES` in schema.ts: step 1 creates the current
 * schema baseline stores, later steps add stores introduced in that version.
 * All DDL uses IF NOT EXISTS and only adds tables/indexes - existing data is
 * never dropped or rewritten. The backend rejects downgrade and unknown
 * versions with `SCHEMA_DOWNGRADE` / `SCHEMA_VERSION_UNKNOWN`.
 */

import { VERSION_STORES } from '../schema.js';
import { sqliteSchemaStatementsForVersion } from './sqliteSchema.js';

export interface SqliteMigrationStep {
  readonly version: number;
  readonly statements: readonly string[];
}

export const SQLITE_MIGRATIONS: readonly SqliteMigrationStep[] =
  Object.freeze(
    Object.keys(VERSION_STORES)
      .map(Number)
      .filter((version) => Number.isInteger(version) && version > 0)
      .sort((a, b) => a - b)
      .map((version) => ({
        version,
        statements: sqliteSchemaStatementsForVersion(version),
      })),
  );

export const LATEST_SQLITE_SCHEMA_VERSION: number =
  SQLITE_MIGRATIONS[SQLITE_MIGRATIONS.length - 1]?.version ?? 0;

export function hasSqliteMigration(version: number): boolean {
  return SQLITE_MIGRATIONS.some((step) => step.version === version);
}
