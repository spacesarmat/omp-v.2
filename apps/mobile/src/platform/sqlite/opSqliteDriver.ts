/**
 * Production SqliteDriver over @op-engineering/op-sqlite (WP4).
 *
 * The adapter is deliberately thin: op-sqlite owns the native connection and
 * statement execution, while @omp/userdata's SqliteStorageBackend owns SQL,
 * transactions, migrations and error mapping. No PRAGMA, BEGIN/COMMIT or
 * schema logic lives here.
 *
 * Verified against @op-engineering/op-sqlite@19.1.1 docs and typings:
 * - open({ name }) is synchronous and returns a DB handle;
 * - execute(sql, params?) resolves QueryResult with `rows`;
 * - close() is synchronous; delete() removes the current database file and
 *   is documented to run after close().
 */

import {
  open as openOpSqlite,
  type DB,
  type Scalar,
} from '@op-engineering/op-sqlite';
import type {
  SqliteConnection,
  SqliteDriver,
  SqliteValue,
} from '@omp/userdata';

/** Minimal op-sqlite surface the adapter uses; injectable for unit tests. */
export type OpSqliteHandle = Pick<DB, 'execute' | 'close' | 'delete'>;

/** Options accepted by op-sqlite's synchronous `open` (19.1.1 does not
 *  re-export the OpenOptions type from the package root). */
export type OpSqliteOpenOptions = Parameters<typeof openOpSqlite>[0];

/** Factory matching op-sqlite's synchronous `open`. */
export type OpSqliteOpen = (options: OpSqliteOpenOptions) => OpSqliteHandle;

export interface CreateOpSqliteDriverOptions {
  /** Test seam; defaults to op-sqlite's `open`. */
  open?: OpSqliteOpen;
}

function toScalars(params: readonly SqliteValue[] | undefined): Scalar[] | undefined {
  return params === undefined ? undefined : [...params];
}

function createConnection(handle: OpSqliteHandle): SqliteConnection {
  return {
    async execute(sql: string, params?: readonly SqliteValue[]): Promise<void> {
      await handle.execute(sql, toScalars(params));
    },
    async query<T extends Record<string, unknown> = Record<string, unknown>>(
      sql: string,
      params?: readonly SqliteValue[],
    ): Promise<T[]> {
      const result = await handle.execute(sql, toScalars(params));
      return result.rows as unknown as T[];
    },
    close(): void {
      handle.close();
    },
  };
}

export function createOpSqliteDriver(
  options: CreateOpSqliteDriverOptions = {},
): SqliteDriver {
  const open = options.open ?? openOpSqlite;

  return {
    async open(databaseName: string): Promise<SqliteConnection> {
      return createConnection(open({ name: databaseName }));
    },
    async deleteDatabase(databaseName: string): Promise<void> {
      const handle = open({ name: databaseName });
      handle.close();
      handle.delete();
    },
  };
}
