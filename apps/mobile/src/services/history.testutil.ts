/// <reference types="node" />
// Shared test harness for the WP5 history tests: a real SQLite driver over
// node:sqlite (same pattern as services/userData/userData.test.ts), a
// UserDataStore factory, and an in-memory StorageLike fake.

import { DatabaseSync } from 'node:sqlite';
import {
  SqliteStorageBackend,
  UserDataStore,
  createUuid4,
  createUuid7,
  type SqliteConnection,
  type SqliteDriver,
  type SqliteValue,
} from '@omp/userdata';
import type { StorageLike } from './backendAuth';

export interface NodeSqliteDriver extends SqliteDriver {
  db(name: string): DatabaseSync | undefined;
}

export interface FailOnSqlOptions {
  shouldFail?: (sql: string, params: readonly SqliteValue[]) => boolean;
}

export function deterministicRandomSource(): (dest: Uint8Array) => void {
  let counter = 0;
  return (dest: Uint8Array) => {
    counter += 1;
    for (let i = 0; i < dest.length; i += 1) {
      dest[i] = (counter * 41 + i * 17) & 0xff;
    }
  };
}

export function createNodeSqliteDriver(
  options: FailOnSqlOptions = {},
): NodeSqliteDriver {
  const databases = new Map<string, DatabaseSync>();
  const driver: NodeSqliteDriver = {
    async open(name: string): Promise<SqliteConnection> {
      let db = databases.get(name);
      if (db === undefined) {
        db = new DatabaseSync(':memory:');
        databases.set(name, db);
      }
      const active = db;
      return {
        async execute(sql: string, params?: readonly SqliteValue[]): Promise<void> {
          if (options.shouldFail?.(sql, params ?? []) === true) {
            throw new Error('sql failure injected by test');
          }
          if (params === undefined) {
            active.exec(sql);
          } else {
            active.prepare(sql).run(...params);
          }
        },
        async query<T extends Record<string, unknown>>(
          sql: string,
          params?: readonly SqliteValue[],
        ): Promise<T[]> {
          if (options.shouldFail?.(sql, params ?? []) === true) {
            throw new Error('sql failure injected by test');
          }
          const statement = active.prepare(sql);
          const rows =
            params === undefined ? statement.all() : statement.all(...params);
          return rows as T[];
        },
        close(): void {
          // Keep the in-memory database alive for raw assertions after close.
        },
      };
    },
    async deleteDatabase(name: string): Promise<void> {
      databases.delete(name);
    },
    db(name: string): DatabaseSync | undefined {
      return databases.get(name);
    },
  };
  return driver;
}

export async function openLocalStore(
  driver: SqliteDriver,
  accountId = 'local',
): Promise<UserDataStore> {
  const backend = new SqliteStorageBackend({ driver });
  const randomSource = deterministicRandomSource();
  const store = new UserDataStore({
    storageBackend: backend,
    randomId: createUuid4({ randomSource }),
    uuidProvider: createUuid7({ randomSource }),
  });
  await store.init(accountId);
  return store;
}

export interface MemoryStorage extends StorageLike {
  dump(): Map<string, string>;
  removed: string[];
}

export function createMemoryStorage(
  initial: Record<string, string> = {},
): MemoryStorage {
  const map = new Map<string, string>(Object.entries(initial));
  const removed: string[] = [];
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, value);
    },
    setItemAsync: async (key: string, value: string) => {
      map.set(key, value);
    },
    removeItemAsync: async (key: string) => {
      removed.push(key);
      map.delete(key);
    },
    dump: () => map,
    removed,
  };
}
