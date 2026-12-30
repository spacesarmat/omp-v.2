/**
 * SQLite implementation of the storage port (WP3).
 *
 * `@omp/userdata` never imports a native SQLite package: the platform adapter
 * (mobile op-sqlite in WP4, fake driver in tests) supplies a minimal
 * `SqliteDriver` with `execute`/`query`/`close`. This backend owns SQL,
 * schema detection (`PRAGMA user_version`), additive migrations, transaction
 * boundaries (`BEGIN IMMEDIATE` for writes), key/index translation and error
 * mapping.
 *
 * One connection per opened account database; transactions are serialized
 * through an in-process queue so one connection never starts overlapping
 * transactions. Writes roll back on any callback or SQL error.
 */

import { userDataDatabaseName } from '../database.js';
import { UserDataError } from '../errors.js';
import { DB_SCHEMA_VERSION } from '../schema.js';
import type {
  StorageBackend,
  StorageCursor,
  StorageDatabase,
  StorageKey,
  StorageOpenOptions,
  StorageTransaction,
  StorageTransactionMode,
} from './types.js';
import {
  hasSqliteMigration,
  LATEST_SQLITE_SCHEMA_VERSION,
  SQLITE_MIGRATIONS,
} from './sqliteMigrations.js';
import {
  decodeSqliteIndexKey,
  decodeSqliteRow,
  decodeSqliteStorageKey,
  encodeSqliteIndexQuery,
  encodeSqliteRowColumns,
  encodeSqliteStorageKey,
  quoteSqliteIdentifier,
  sqliteIndexForStore,
  sqliteTablesForVersion,
  type SqliteIndexSpec,
  type SqliteTableSpec,
  type SqliteValue,
} from './sqliteSchema.js';

export interface SqliteConnection {
  execute(sql: string, params?: readonly SqliteValue[]): Promise<void>;
  query<T extends Record<string, unknown> = Record<string, unknown>>(
    sql: string,
    params?: readonly SqliteValue[],
  ): Promise<T[]>;
  close(): void;
}

export interface SqliteDriver {
  open(databaseName: string): Promise<SqliteConnection>;
  deleteDatabase(databaseName: string): Promise<void>;
}

export interface SqliteStorageBackendOptions {
  driver: SqliteDriver;
}

export class SqliteStorageBackend implements StorageBackend {
  private readonly driver: SqliteDriver;
  private readonly openCounts = new Map<string, number>();

  constructor(options: SqliteStorageBackendOptions) {
    this.driver = options.driver;
  }

  async open(
    accountId: string,
    options: StorageOpenOptions = {},
  ): Promise<StorageDatabase> {
    const name = userDataDatabaseName(accountId);
    const requested = options.version ?? DB_SCHEMA_VERSION;
    if (!Number.isInteger(requested) || !hasSqliteMigration(requested)) {
      throw new UserDataError(
        'SCHEMA_VERSION_UNKNOWN',
        `no migration for schema version ${String(requested)}; known versions: 1..${String(LATEST_SQLITE_SCHEMA_VERSION)}`,
      );
    }

    let connection: SqliteConnection;
    try {
      connection = await this.driver.open(name);
    } catch (error) {
      if (error instanceof UserDataError) throw error;
      throw new UserDataError('OPEN_FAILED', `opening database "${name}" failed`, {
        cause: error,
      });
    }

    try {
      await connection.execute('PRAGMA busy_timeout = 5000');
      const versionRows = await connection.query('PRAGMA user_version');
      const current = readUserVersion(versionRows);
      if (current > requested) {
        throw new UserDataError(
          'SCHEMA_DOWNGRADE',
          `database "${name}" is at schema version ${String(current)}, client requested ${String(requested)}; update the app first`,
        );
      }
      if (current < requested) {
        await runSqliteMigrations(connection, current, requested);
      }
      this.openCounts.set(name, (this.openCounts.get(name) ?? 0) + 1);
      const database = new SqliteStorageDatabase(
        accountId,
        requested,
        connection,
        () => this.release(name),
      );
      return database;
    } catch (error) {
      try {
        connection.close();
      } catch {
        // best effort close after failed open/migration
      }
      throw mapSqliteError(error);
    }
  }

  async deleteDatabase(accountId: string): Promise<void> {
    const name = userDataDatabaseName(accountId);
    if ((this.openCounts.get(name) ?? 0) > 0) {
      throw new UserDataError(
        'OPEN_FAILED',
        `deleting database "${name}" is blocked by another open connection`,
      );
    }
    try {
      await this.driver.deleteDatabase(name);
    } catch (error) {
      if (error instanceof UserDataError) throw error;
      throw new UserDataError('OPEN_FAILED', `deleting database "${name}" failed`, {
        cause: error,
      });
    }
  }

  private release(name: string): void {
    const count = this.openCounts.get(name) ?? 0;
    if (count <= 1) {
      this.openCounts.delete(name);
    } else {
      this.openCounts.set(name, count - 1);
    }
  }
}

function readUserVersion(rows: readonly Record<string, unknown>[]): number {
  const value = rows[0]?.['user_version'];
  const version = typeof value === 'number' ? value : Number(value ?? 0);
  return Number.isInteger(version) && version >= 0 ? version : 0;
}

async function runSqliteMigrations(
  connection: SqliteConnection,
  current: number,
  requested: number,
): Promise<void> {
  await connection.execute('BEGIN IMMEDIATE');
  try {
    for (const step of SQLITE_MIGRATIONS) {
      if (step.version <= current || step.version > requested) continue;
      for (const statement of step.statements) {
        await connection.execute(statement);
      }
      await connection.execute(`PRAGMA user_version = ${String(step.version)}`);
    }
    await connection.execute('COMMIT');
  } catch (error) {
    try {
      await connection.execute('ROLLBACK');
    } catch {
      // best effort rollback after failed migration
    }
    throw error;
  }
}

class SqliteStorageDatabase implements StorageDatabase {
  readonly accountId: string;
  readonly version: number;
  private readonly connection: SqliteConnection;
  private readonly tables: ReadonlyMap<string, SqliteTableSpec>;
  private readonly onClose: () => void;
  private readonly queue = new SerialQueue();
  private closed = false;

  constructor(
    accountId: string,
    version: number,
    connection: SqliteConnection,
    onClose: () => void,
  ) {
    this.accountId = accountId;
    this.version = version;
    this.connection = connection;
    this.onClose = onClose;
    this.tables = new Map(
      sqliteTablesForVersion(version).map((table) => [table.store, table]),
    );
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    try {
      this.connection.close();
    } finally {
      this.onClose();
    }
  }

  transaction<T>(
    stores: string | readonly string[],
    mode: StorageTransactionMode,
    work: (tx: StorageTransaction) => Promise<T> | T,
  ): Promise<T> {
    if (this.closed) {
      return Promise.reject(
        new UserDataError('INVALID_INPUT', 'database is closed'),
      );
    }
    if (mode !== 'readonly' && mode !== 'readwrite') {
      return Promise.reject(
        new UserDataError('INVALID_INPUT', 'invalid transaction mode'),
      );
    }
    const storeNames = typeof stores === 'string' ? [stores] : [...stores];
    if (storeNames.length === 0) {
      return Promise.reject(
        new UserDataError('INVALID_INPUT', 'transaction needs at least one store'),
      );
    }
    for (const store of storeNames) {
      if (!this.tables.has(store)) {
        return Promise.reject(
          new UserDataError('INVALID_INPUT', `unknown store ${store}`),
        );
      }
    }

    return this.queue.run(async () => {
      if (this.closed) {
        throw new UserDataError('INVALID_INPUT', 'database is closed');
      }
      const begin = mode === 'readwrite' ? 'BEGIN IMMEDIATE' : 'BEGIN';
      try {
        await this.connection.execute(begin);
      } catch (error) {
        throw mapSqliteError(error);
      }
      try {
        const port = new SqliteTransactionPort(
          this.tables,
          mode,
          this.connection,
        );
        const result = await work(port);
        await this.connection.execute('COMMIT');
        return result;
      } catch (error) {
        try {
          await this.connection.execute('ROLLBACK');
        } catch {
          // best effort rollback: the transaction may already be aborted
        }
        throw mapSqliteError(error);
      }
    });
  }
}

/** Serializes async tasks in FIFO order; failures do not block later tasks. */
class SerialQueue {
  private tail: Promise<void> = Promise.resolve();

  run<T>(task: () => Promise<T>): Promise<T> {
    const previous = this.tail;
    const result = previous.then(task, task);
    this.tail = result.then(
      () => undefined,
      () => undefined,
    );
    return result;
  }
}

class SqliteTransactionPort implements StorageTransaction {
  constructor(
    private readonly tables: ReadonlyMap<string, SqliteTableSpec>,
    private readonly mode: StorageTransactionMode,
    private readonly connection: SqliteConnection,
  ) {}

  private requireTable(store: string): SqliteTableSpec {
    const table = this.tables.get(store);
    if (table === undefined) {
      throw new UserDataError('INVALID_INPUT', `unknown store ${store}`);
    }
    return table;
  }

  private requireWritable(): void {
    if (this.mode !== 'readwrite') {
      throw new UserDataError('INVALID_INPUT', 'write in a readonly transaction');
    }
  }

  private async query(
    sql: string,
    params: readonly SqliteValue[] = [],
  ): Promise<Record<string, unknown>[]> {
    try {
      return await this.connection.query(sql, params);
    } catch (error) {
      throw mapSqliteError(error);
    }
  }

  private async execute(
    sql: string,
    params: readonly SqliteValue[] = [],
  ): Promise<void> {
    try {
      await this.connection.execute(sql, params);
    } catch (error) {
      throw mapSqliteError(error);
    }
  }

  async get<T>(store: string, key: StorageKey): Promise<T | undefined> {
    const table = this.requireTable(store);
    const params = encodeSqliteStorageKey(table, key);
    const rows = await this.query(
      `SELECT "data" FROM ${quoteSqliteIdentifier(table.store)} WHERE ${primaryKeyPredicate(table)} LIMIT 1`,
      params,
    );
    const row = rows[0];
    return row === undefined ? undefined : decodeSqliteRow<T>(row);
  }

  async getAll<T>(store: string, limit?: number): Promise<T[]> {
    const table = this.requireTable(store);
    const limitSql = validateLimit(limit);
    const sql = `SELECT "data" FROM ${quoteSqliteIdentifier(table.store)} ORDER BY ${primaryKeyOrder(table)}${
      limitSql === undefined ? '' : ' LIMIT ?'
    }`;
    const rows = await this.query(
      sql,
      limitSql === undefined ? [] : [limitSql],
    );
    return rows.map((row) => decodeSqliteRow<T>(row));
  }

  async getAllKeys(store: string): Promise<StorageKey[]> {
    const table = this.requireTable(store);
    const rows = await this.query(
      `SELECT ${primaryKeyColumns(table)} FROM ${quoteSqliteIdentifier(table.store)} ORDER BY ${primaryKeyOrder(table)}`,
    );
    return rows.map((row) => decodeSqliteStorageKey(table, row));
  }

  async getAllByIndex<T>(
    store: string,
    indexName: string,
    query?: StorageKey,
    limit?: number,
  ): Promise<T[]> {
    const table = this.requireTable(store);
    const index = sqliteIndexForStore(table, indexName);
    const where = indexWhere(table, index, query);
    const limitSql = validateLimit(limit);
    const sql = `SELECT "data" FROM ${quoteSqliteIdentifier(table.store)} ${where.sql} ORDER BY ${indexOrder(table, index)}${
      limitSql === undefined ? '' : ' LIMIT ?'
    }`;
    const rows = await this.query(
      sql,
      limitSql === undefined ? where.params : [...where.params, limitSql],
    );
    return rows.map((row) => decodeSqliteRow<T>(row));
  }

  async getAllKeysByIndex(
    store: string,
    indexName: string,
    query?: StorageKey,
  ): Promise<StorageKey[]> {
    const table = this.requireTable(store);
    const index = sqliteIndexForStore(table, indexName);
    const where = indexWhere(table, index, query);
    const rows = await this.query(
      `SELECT ${primaryKeyColumns(table)} FROM ${quoteSqliteIdentifier(table.store)} ${where.sql} ORDER BY ${indexOrder(table, index)}`,
      where.params,
    );
    return rows.map((row) => decodeSqliteStorageKey(table, row));
  }

  async openCursorByIndex<T>(
    store: string,
    indexName: string,
    query?: StorageKey,
  ): Promise<StorageCursor<T> | null> {
    const table = this.requireTable(store);
    const index = sqliteIndexForStore(table, indexName);
    const where = indexWhere(table, index, query);
    const selected = uniqueColumns([
      ...table.primaryKey,
      ...index.columns,
      'data',
    ]);
    const rows = await this.query(
      `SELECT ${selected.map(quoteSqliteIdentifier).join(', ')} FROM ${quoteSqliteIdentifier(table.store)} ${where.sql} ORDER BY ${indexOrder(table, index)}`,
      where.params,
    );
    if (rows.length === 0) return null;

    const entries = rows.map((row) => ({
      key: decodeSqliteIndexKey(index, row),
      primaryKey: decodeSqliteStorageKey(table, row),
      value: decodeSqliteRow<T>(row),
    }));
    const makeCursor = (position: number): StorageCursor<T> => {
      const entry = entries[position]!;
      return {
        key: entry.key,
        primaryKey: entry.primaryKey,
        value: entry.value,
        continue: (): Promise<StorageCursor<T> | null> => {
          const next = position + 1;
          return Promise.resolve(next < entries.length ? makeCursor(next) : null);
        },
      };
    };
    return makeCursor(0);
  }

  async count(store: string): Promise<number> {
    const table = this.requireTable(store);
    const rows = await this.query(
      `SELECT COUNT(*) AS "count" FROM ${quoteSqliteIdentifier(table.store)}`,
    );
    const value = rows[0]?.['count'];
    const count = typeof value === 'number' ? value : Number(value ?? 0);
    return Number.isInteger(count) && count >= 0 ? count : 0;
  }

  async put<T>(store: string, value: T): Promise<void> {
    this.requireWritable();
    const table = this.requireTable(store);
    const encoded = encodeSqliteRowColumns(table, value);
    const columnNames = Object.keys(encoded);
    const sql = `INSERT OR REPLACE INTO ${quoteSqliteIdentifier(table.store)} (${columnNames
      .map(quoteSqliteIdentifier)
      .join(', ')}) VALUES (${columnNames.map(() => '?').join(', ')})`;
    await this.execute(
      sql,
      columnNames.map((name) => encoded[name] ?? null),
    );
  }

  async delete(store: string, key: StorageKey): Promise<void> {
    this.requireWritable();
    const table = this.requireTable(store);
    const params = encodeSqliteStorageKey(table, key);
    await this.execute(
      `DELETE FROM ${quoteSqliteIdentifier(table.store)} WHERE ${primaryKeyPredicate(table)}`,
      params,
    );
  }

  async clear(store: string): Promise<void> {
    this.requireWritable();
    const table = this.requireTable(store);
    await this.execute(`DELETE FROM ${quoteSqliteIdentifier(table.store)}`);
  }
}

function validateLimit(limit: number | undefined): number | undefined {
  if (limit === undefined) return undefined;
  if (!Number.isInteger(limit) || limit < 0) {
    throw new UserDataError('INVALID_INPUT', 'limit must be a non-negative integer');
  }
  return limit;
}

function uniqueColumns(columns: readonly string[]): string[] {
  const result: string[] = [];
  for (const column of columns) {
    if (!result.includes(column)) result.push(column);
  }
  return result;
}

function primaryKeyColumns(table: SqliteTableSpec): string {
  return table.primaryKey.map(quoteSqliteIdentifier).join(', ');
}

function primaryKeyPredicate(table: SqliteTableSpec): string {
  return table.primaryKey
    .map((column) => `${quoteSqliteIdentifier(column)} = ?`)
    .join(' AND ');
}

function primaryKeyOrder(table: SqliteTableSpec): string {
  return table.primaryKey
    .map((column) => `${quoteSqliteIdentifier(column)} ASC`)
    .join(', ');
}

function indexOrder(table: SqliteTableSpec, index: SqliteIndexSpec): string {
  return uniqueColumns([...index.columns, ...table.primaryKey])
    .map((column) => `${quoteSqliteIdentifier(column)} ASC`)
    .join(', ');
}

function indexWhere(
  table: SqliteTableSpec,
  index: SqliteIndexSpec,
  query: StorageKey | undefined,
): { sql: string; params: SqliteValue[] } {
  const conditions = index.columns.map(
    (column) => `${quoteSqliteIdentifier(column)} IS NOT NULL`,
  );
  const params: SqliteValue[] = [];
  if (query !== undefined) {
    const values = encodeSqliteIndexQuery(table, index, query);
    index.columns.forEach((column, position) => {
      conditions.push(`${quoteSqliteIdentifier(column)} = ?`);
      params.push(values[position] ?? null);
    });
  }
  return {
    sql: `WHERE ${conditions.join(' AND ')}`,
    params,
  };
}

const QUOTA_PATTERNS = ['quotaexceeded', 'sqlite_full', 'disk is full'];
const INVALID_PATTERNS = [
  'sqlite_constraint',
  'no such table',
  'no such index',
  'no such column',
  'not null constraint',
  'unique constraint',
  'check constraint',
  'datatype mismatch',
  'readonly database',
  'read-only',
];

function readErrorText(error: unknown, key: string): string {
  if (typeof error !== 'object' || error === null) return '';
  const value = (error as Record<string, unknown>)[key];
  return typeof value === 'string' || typeof value === 'number'
    ? String(value).toLowerCase()
    : '';
}

function mapSqliteError(error: unknown): unknown {
  if (error instanceof UserDataError) return error;
  const text = [
    readErrorText(error, 'name'),
    readErrorText(error, 'code'),
    readErrorText(error, 'message'),
  ].join(' ');
  if (QUOTA_PATTERNS.some((pattern) => text.includes(pattern))) {
    return new UserDataError('QUOTA_EXCEEDED', 'storage quota exceeded', {
      cause: error,
    });
  }
  if (INVALID_PATTERNS.some((pattern) => text.includes(pattern))) {
    return new UserDataError('INVALID_INPUT', 'invalid storage operation', {
      cause: error,
    });
  }
  return error;
}
