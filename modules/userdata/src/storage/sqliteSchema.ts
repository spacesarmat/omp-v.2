/**
 * SQLite table layout for `@omp/userdata` (WP3).
 *
 * One table per logical store from `schema.ts`. Keys and index fields are
 * explicit typed columns (snake_case); the full record is stored in `data` as
 * JSON so every store round-trips the same shape as IndexedDB. Booleans in
 * typed columns are stored as 0/1, timestamps as INTEGER milliseconds.
 *
 * Column names follow the plan:
 * - progress: PK (profile_id, media_type, tmdb_id, season, episode)
 * - history: PK event_id, index (profile_id, started_at)
 * - watchlist: PK (profile_id, media_type, tmdb_id), index (profile_id, updated_at)
 * - lists: PK list_id; listItems: PK (list_id, media_type, tmdb_id)
 * - profiles: PK profile_id; meta: PK key; outbox: PK op_id + indexes
 * - mediaMeta: PK (media_type, tmdb_id)
 * - ADR-039 columns: watchlist.status/updated_at, history.deleted/device_name,
 *   progress.deleted
 *
 * Port-level index names (byProfile, updatedAt, startedAt, ...) stay
 * available to the shared storage contract.
 */

import { UserDataError } from '../errors.js';
import {
  VERSION_STORES,
  type StoreIndexSpec,
  type StoreSpec,
} from '../schema.js';
import type { StorageKey } from './types.js';

export type SqliteValue = string | number | null;

export type SqliteColumnType = 'TEXT' | 'INTEGER' | 'REAL';

export interface SqliteColumnSpec {
  /** SQLite column name (snake_case). */
  readonly name: string;
  /** JavaScript record field this column is extracted from. */
  readonly field: string;
  readonly sqlType: SqliteColumnType;
  /** Stored as INTEGER 0/1 in the typed column. */
  readonly boolean: boolean;
}

export interface SqliteIndexSpec {
  /** Logical index name used by the storage port. */
  readonly name: string;
  readonly columns: readonly string[];
  readonly unique: boolean;
}

export interface SqliteTableSpec {
  /** Logical store and SQLite table name. */
  readonly store: string;
  readonly columns: readonly SqliteColumnSpec[];
  readonly columnsByField: ReadonlyMap<string, SqliteColumnSpec>;
  readonly columnsByName: ReadonlyMap<string, SqliteColumnSpec>;
  readonly primaryKey: readonly string[];
  readonly primaryKeyFields: readonly string[];
  readonly indexes: readonly SqliteIndexSpec[];
  readonly indexByName: ReadonlyMap<string, SqliteIndexSpec>;
}

const INTEGER_FIELDS = new Set([
  'tmdbId',
  'season',
  'episode',
  'fileIndex',
  'positionMs',
  'durationMs',
  'updatedAt',
  'startedAt',
  'endedAt',
  'createdAt',
  'clientTime',
  'baseSeq',
  'queueOrder',
  'attempts',
  'nextAttemptAt',
  'addedAt',
  'lastUsedAt',
  'year',
  'sizeBytes',
  'port',
]);

const REAL_FIELDS = new Set(['rating']);

const BOOLEAN_FIELDS = new Set([
  'deleted',
  'completed',
  'preferred',
  'familyVisible',
  'metadataConflict',
  'revive',
  'userSaved',
  'inFlight',
]);

const EXTRA_FIELDS: Readonly<Record<string, readonly string[]>> = Object.freeze({
  progress: ['deleted'],
  history: ['deleted', 'deviceName'],
  watchlist: ['status', 'updatedAt'],
  mediaMeta: ['title', 'poster', 'year', 'rating'],
});

/** Physical composite indexes requested by the plan for per-profile reads. */
const EXTRA_INDEXES: Readonly<
  Record<string, readonly { name: string; fields: readonly string[] }[]>
> = Object.freeze({
  progress: [{ name: 'byProfileUpdatedAt', fields: ['profileId', 'updatedAt'] }],
  history: [{ name: 'byProfileStartedAt', fields: ['profileId', 'startedAt'] }],
  watchlist: [{ name: 'byProfileUpdatedAt', fields: ['profileId', 'updatedAt'] }],
});

function camelToSnake(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

function normalizeKeyPath(keyPath: string | string[]): readonly string[] {
  return typeof keyPath === 'string' ? [keyPath] : keyPath;
}

function buildTable(spec: StoreSpec): SqliteTableSpec {
  if (spec.keyPath === undefined) {
    throw new Error(`store ${spec.name} has no keyPath`);
  }
  const primaryKeyFields = normalizeKeyPath(spec.keyPath);
  const fieldNames: string[] = [...primaryKeyFields];

  const addField = (field: string): void => {
    if (!fieldNames.includes(field)) fieldNames.push(field);
  };

  for (const index of spec.indexes) {
    for (const field of normalizeKeyPath(index.keyPath)) addField(field);
  }
  for (const field of EXTRA_FIELDS[spec.name] ?? []) addField(field);

  const columns: SqliteColumnSpec[] = fieldNames.map((field) => {
    const boolean = BOOLEAN_FIELDS.has(field);
    const sqlType: SqliteColumnType = boolean
      ? 'INTEGER'
      : REAL_FIELDS.has(field)
        ? 'REAL'
        : INTEGER_FIELDS.has(field)
          ? 'INTEGER'
          : 'TEXT';
    return {
      name: camelToSnake(field),
      field,
      sqlType,
      boolean,
    };
  });
  const columnsByField = new Map(columns.map((column) => [column.field, column]));
  const columnsByName = new Map(columns.map((column) => [column.name, column]));

  const columnForField = (field: string): string => {
    const column = columnsByField.get(field);
    if (column === undefined) {
      throw new Error(`store ${spec.name} has no column for field ${field}`);
    }
    return column.name;
  };

  const indexes: SqliteIndexSpec[] = spec.indexes.map(
    (index: StoreIndexSpec) => ({
      name: index.name,
      columns: normalizeKeyPath(index.keyPath).map(columnForField),
      unique: index.unique === true,
    }),
  );
  const indexNames = new Set(indexes.map((index) => index.name));
  for (const extra of EXTRA_INDEXES[spec.name] ?? []) {
    if (indexNames.has(extra.name)) continue;
    indexes.push({
      name: extra.name,
      columns: extra.fields.map(columnForField),
      unique: false,
    });
    indexNames.add(extra.name);
  }

  return {
    store: spec.name,
    columns,
    columnsByField,
    columnsByName,
    primaryKey: primaryKeyFields.map(columnForField),
    primaryKeyFields,
    indexes,
    indexByName: new Map(indexes.map((index) => [index.name, index])),
  };
}

const ALL_STORE_SPECS = new Map<string, StoreSpec>();
for (const specs of Object.values(VERSION_STORES)) {
  for (const spec of specs) {
    if (!ALL_STORE_SPECS.has(spec.name)) ALL_STORE_SPECS.set(spec.name, spec);
  }
}

const tables: Record<string, SqliteTableSpec> = {};
for (const spec of ALL_STORE_SPECS.values()) {
  tables[spec.name] = buildTable(spec);
}

/** SQLite table specs for every logical store of the current schema. */
export const SQLITE_TABLES: Readonly<Record<string, SqliteTableSpec>> =
  Object.freeze(tables);

/** SQLite tables introduced up to (and including) a schema version. */
export function sqliteTablesForVersion(version: number): readonly SqliteTableSpec[] {
  const specs = VERSION_STORES[version];
  if (specs === undefined) {
    throw new UserDataError(
      'SCHEMA_VERSION_UNKNOWN',
      `no SQLite schema defined for schema version ${String(version)}`,
    );
  }
  return specs.map((spec) => {
    const table = SQLITE_TABLES[spec.name];
    if (table === undefined) {
      throw new Error(`no SQLite table defined for store ${spec.name}`);
    }
    return table;
  });
}

export function sqliteTableForStore(store: string): SqliteTableSpec | undefined {
  return SQLITE_TABLES[store];
}

export function quoteSqliteIdentifier(name: string): string {
  return `"${name.replace(/"/g, '""')}"`;
}

export function sqliteCreateTableSql(spec: SqliteTableSpec): string {
  const primaryKey = new Set(spec.primaryKey);
  const definitions = spec.columns.map((column) => {
    const notNull = primaryKey.has(column.name) ? ' NOT NULL' : '';
    return `${quoteSqliteIdentifier(column.name)} ${column.sqlType}${notNull}`;
  });
  definitions.push('"data" TEXT NOT NULL');
  const primaryKeySql = spec.primaryKey
    .map(quoteSqliteIdentifier)
    .join(', ');
  return `CREATE TABLE IF NOT EXISTS ${quoteSqliteIdentifier(spec.store)} (${definitions.join(', ')}, PRIMARY KEY (${primaryKeySql}))`;
}

export function sqliteCreateIndexSql(
  spec: SqliteTableSpec,
  index: SqliteIndexSpec,
): string {
  // SQLite index names are database-wide; prefix them with the table name.
  const indexName = `${spec.store}_${index.name}`;
  const columns = index.columns.map(quoteSqliteIdentifier).join(', ');
  const unique = index.unique ? 'UNIQUE ' : '';
  return `CREATE ${unique}INDEX IF NOT EXISTS ${quoteSqliteIdentifier(indexName)} ON ${quoteSqliteIdentifier(spec.store)} (${columns})`;
}

/** All DDL statements for one schema version (idempotent, additive). */
export function sqliteSchemaStatementsForVersion(version: number): readonly string[] {
  const tables = sqliteTablesForVersion(version);
  const statements: string[] = [];
  for (const table of tables) {
    statements.push(sqliteCreateTableSql(table));
    for (const index of table.indexes) {
      statements.push(sqliteCreateIndexSql(table, index));
    }
  }
  return statements;
}

function invalidInput(message: string): UserDataError {
  return new UserDataError('INVALID_INPUT', message);
}

function encodeColumnValue(
  column: SqliteColumnSpec,
  value: unknown,
): SqliteValue {
  if (value === undefined || value === null) return null;
  if (column.boolean) {
    if (typeof value === 'boolean') return value ? 1 : 0;
    if (value === 0 || value === 1) return value;
    throw invalidInput(`invalid boolean value for column ${column.name}`);
  }
  if (typeof value === 'number') {
    if (!Number.isFinite(value)) {
      throw invalidInput(`invalid numeric value for column ${column.name}`);
    }
    return value;
  }
  if (typeof value === 'string') return value;
  throw invalidInput(`invalid value for column ${column.name}`);
}

/** Encodes a record's key/index/extra columns for SQLite. */
export function encodeSqliteRowColumns(
  spec: SqliteTableSpec,
  record: unknown,
): Record<string, SqliteValue> {
  if (
    typeof record !== 'object' ||
    record === null ||
    Array.isArray(record)
  ) {
    throw invalidInput('record must be an object');
  }
  const source = record as Record<string, unknown>;
  const values: Record<string, number | string | null> = {};
  for (const column of spec.columns) {
    const value = encodeColumnValue(column, source[column.field]);
    if (
      value === null &&
      spec.primaryKeyFields.includes(column.field)
    ) {
      throw invalidInput(`missing primary key field ${column.field}`);
    }
    values[column.name] = value;
  }
  let data: string | undefined;
  try {
    data = JSON.stringify(record);
  } catch (cause) {
    throw new UserDataError('INVALID_INPUT', 'record is not serializable', {
      cause,
    });
  }
  if (data === undefined) {
    throw invalidInput('record is not serializable');
  }
  values['data'] = data;
  return values;
}

/** Decodes a stored row back into the original record shape. */
export function decodeSqliteRow<T>(row: Record<string, unknown>): T {
  const data = row['data'];
  if (typeof data !== 'string') {
    throw invalidInput('stored row has no data payload');
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(data);
  } catch (cause) {
    throw new UserDataError('INVALID_INPUT', 'stored row data is invalid', {
      cause,
    });
  }
  if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
    throw invalidInput('stored row data must be an object');
  }
  return parsed as T;
}

function normalizeKeyParts(
  value: StorageKey,
  expectedCount: number,
  subject: string,
): unknown[] {
  if (expectedCount === 1) {
    if (Array.isArray(value)) {
      throw invalidInput(`${subject} expects a scalar key`);
    }
    return [value];
  }
  if (!Array.isArray(value) || value.length !== expectedCount) {
    throw invalidInput(
      `${subject} expects a composite key of ${String(expectedCount)} parts`,
    );
  }
  return [...value];
}

function encodeKeyParts(
  spec: SqliteTableSpec,
  columns: readonly string[],
  values: readonly unknown[],
  subject: string,
): SqliteValue[] {
  return values.map((value, index) => {
    const column = spec.columnsByName.get(columns[index]!);
    if (column === undefined) {
      throw new Error(`missing column for ${subject}`);
    }
    if (typeof value !== 'string' && typeof value !== 'number') {
      throw invalidInput(`invalid key part for ${subject}`);
    }
    const encoded = encodeColumnValue(column, value);
    if (encoded === null) {
      throw invalidInput(`invalid key part for ${subject}`);
    }
    return encoded;
  });
}

/** Encodes a storage key (scalar or composite) for primary-key predicates. */
export function encodeSqliteStorageKey(
  spec: SqliteTableSpec,
  key: StorageKey,
): SqliteValue[] {
  const subject = `store ${spec.store}`;
  const values = normalizeKeyParts(key, spec.primaryKey.length, subject);
  return encodeKeyParts(spec, spec.primaryKey, values, subject);
}

/** Decodes a primary key from a selected SQLite row. */
export function decodeSqliteStorageKey(
  spec: SqliteTableSpec,
  row: Record<string, unknown>,
): StorageKey {
  const parts = spec.primaryKey.map((columnName) => {
    const value = row[columnName];
    const column = spec.columnsByName.get(columnName);
    if (column === undefined) {
      throw new Error(`missing primary key column ${columnName}`);
    }
    if (value === null || value === undefined) {
      throw invalidInput(`missing key column ${columnName}`);
    }
    if (typeof value !== 'string' && typeof value !== 'number') {
      throw invalidInput(`invalid key column ${columnName}`);
    }
    return value;
  });
  return parts.length === 1 ? parts[0]! : parts;
}

/** Encodes the query value(s) for an index lookup. */
export function encodeSqliteIndexQuery(
  spec: SqliteTableSpec,
  index: SqliteIndexSpec,
  query: StorageKey,
): SqliteValue[] {
  const subject = `index ${index.name}`;
  const values = normalizeKeyParts(query, index.columns.length, subject);
  return encodeKeyParts(spec, index.columns, values, subject);
}

/** Decodes a cursor/index key from selected index columns. */
export function decodeSqliteIndexKey(
  index: SqliteIndexSpec,
  row: Record<string, unknown>,
): StorageKey {
  const parts = index.columns.map((columnName) => {
    const value = row[columnName];
    if (typeof value !== 'string' && typeof value !== 'number') {
      throw invalidInput(`invalid index key column ${columnName}`);
    }
    return value;
  });
  return parts.length === 1 ? parts[0]! : parts;
}

export function sqliteIndexForStore(
  spec: SqliteTableSpec,
  indexName: string,
): SqliteIndexSpec {
  const index = spec.indexByName.get(indexName);
  if (index === undefined) {
    throw invalidInput(`unknown index ${indexName} for store ${spec.store}`);
  }
  return index;
}

