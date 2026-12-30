/**
 * IndexedDB implementation of the storage port.
 *
 * Wraps the existing database/migration layer without changing the public
 * `openUserDataDatabase` / `deleteUserDataDatabase` API. Raw IndexedDB types
 * stay inside this file and do not appear in the port interface.
 */

import {
  openUserDataDatabase,
  userDataDatabaseName,
  type UserDataDatabase,
} from '../database.js';
import { UserDataError, type UserDataErrorCode } from '../errors.js';
import type {
  StorageBackend,
  StorageCursor,
  StorageDatabase,
  StorageKey,
  StorageOpenOptions,
  StorageTransaction,
  StorageTransactionMode,
} from './types.js';

export interface IdbStorageBackendOptions {
  /** Platform IDBFactory or a fresh fake-indexeddb factory in tests. */
  factory: IDBFactory;
}

export class IdbStorageBackend implements StorageBackend {
  private readonly factory: IDBFactory;

  constructor(options: IdbStorageBackendOptions) {
    this.factory = options.factory;
  }

  async open(
    accountId: string,
    options: StorageOpenOptions = {},
  ): Promise<StorageDatabase> {
    const db = await openUserDataDatabase({
      factory: this.factory,
      accountId,
      ...(options.version !== undefined ? { version: options.version } : {}),
    });
    return new IdbStorageDatabase(db);
  }

  async deleteDatabase(accountId: string): Promise<void> {
    const name = userDataDatabaseName(accountId);
    return new Promise<void>((resolve, reject) => {
      const request = this.factory.deleteDatabase(name);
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
}

/** Wraps an already opened IDB database for callers that own the connection. */
export function wrapIdbDatabase(raw: UserDataDatabase): StorageDatabase {
  return new IdbStorageDatabase(raw);
}

class IdbStorageDatabase implements StorageDatabase {
  readonly accountId: string;
  readonly version: number;

  constructor(private readonly raw: UserDataDatabase) {
    this.accountId = raw.accountId;
    this.version = raw.version;
  }

  close(): void {
    this.raw.close();
  }

  transaction<T>(
    stores: string | readonly string[],
    mode: StorageTransactionMode,
    work: (tx: StorageTransaction) => Promise<T> | T,
  ): Promise<T> {
    const storeNames = typeof stores === 'string' ? [stores] : [...stores];
    try {
      return runTransaction(this.raw.db.transaction(storeNames, mode), work);
    } catch (error) {
      return Promise.reject(mapStorageError(error));
    }
  }
}

function runTransaction<T>(
  tx: IDBTransaction,
  work: (tx: StorageTransaction) => Promise<T> | T,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    let settled = false;
    let workDone = false;
    let txDone = false;
    let result: T;

    const fail = (error: unknown): void => {
      if (settled) return;
      settled = true;
      try {
        tx.abort();
      } catch {
        // Best effort: the transaction may already be finished or aborted.
      }
      reject(mapStorageError(error));
    };

    const finish = (): void => {
      if (settled || !workDone || !txDone) return;
      settled = true;
      resolve(result);
    };

    tx.oncomplete = () => {
      txDone = true;
      finish();
    };
    tx.onabort = () => {
      if (settled) return;
      settled = true;
      reject(
        mapStorageError(tx.error ?? new Error('storage transaction aborted')),
      );
    };
    // Request errors are handled by StorageTransaction methods; leaving the
    // transaction error unhandled keeps IndexedDB's default abort behavior.

    const port = createTransactionPort(tx);
    Promise.resolve()
      .then(() => work(port))
      .then(
        (value) => {
          result = value;
          workDone = true;
          finish();
        },
        (error: unknown) => fail(error),
      );
  });
}

function createTransactionPort(tx: IDBTransaction): StorageTransaction {
  const run = <T>(makeRequest: () => IDBRequest<T>): Promise<T> => {
    try {
      return requestToPromise(makeRequest());
    } catch (error) {
      return Promise.reject(mapStorageError(error));
    }
  };

  return {
    get<T>(store: string, key: StorageKey): Promise<T | undefined> {
      return run<T | undefined>(() =>
        tx.objectStore(store).get(toIdbKey(key)) as IDBRequest<T | undefined>,
      );
    },
    getAll<T>(store: string, limit?: number): Promise<T[]> {
      return run<T[]>(() => {
        const target = tx.objectStore(store);
        return (limit === undefined
          ? target.getAll()
          : target.getAll(null, limit)) as IDBRequest<T[]>;
      });
    },
    getAllKeys(store: string): Promise<StorageKey[]> {
      return run<IDBValidKey[]>(() => tx.objectStore(store).getAllKeys()).then(
        (keys) => keys.map(toStorageKey),
      );
    },
    getAllByIndex<T>(
      store: string,
      index: string,
      query?: StorageKey,
      limit?: number,
    ): Promise<T[]> {
      return run<T[]>(() => {
        const target = tx.objectStore(store).index(index);
        if (query === undefined) {
          return (limit === undefined
            ? target.getAll()
            : target.getAll(null, limit)) as IDBRequest<T[]>;
        }
        const idbQuery = toIdbKey(query);
        return (limit === undefined
          ? target.getAll(idbQuery)
          : target.getAll(idbQuery, limit)) as IDBRequest<T[]>;
      });
    },
    getAllKeysByIndex(
      store: string,
      index: string,
      query?: StorageKey,
    ): Promise<StorageKey[]> {
      return run<IDBValidKey[]>(() => {
        const target = tx.objectStore(store).index(index);
        return query === undefined
          ? target.getAllKeys()
          : target.getAllKeys(toIdbKey(query));
      }).then((keys) => keys.map(toStorageKey));
    },
    openCursorByIndex<T>(
      store: string,
      index: string,
      query?: StorageKey,
    ): Promise<StorageCursor<T> | null> {
      try {
        const target = tx.objectStore(store).index(index);
        const request =
          query === undefined
            ? target.openCursor()
            : target.openCursor(toIdbKey(query));
        return new Promise<StorageCursor<T> | null>((resolve, reject) => {
          request.onsuccess = () => {
            const cursor = request.result;
            resolve(cursor === null ? null : wrapCursor<T>(cursor, request));
          };
          request.onerror = () => {
            reject(
              mapStorageError(
                request.error ?? new Error('storage cursor failed'),
              ),
            );
          };
        });
      } catch (error) {
        return Promise.reject(mapStorageError(error));
      }
    },
    count(store: string): Promise<number> {
      return run<number>(() => tx.objectStore(store).count());
    },
    put<T>(store: string, value: T): Promise<void> {
      return run<IDBValidKey>(() => tx.objectStore(store).put(value)).then(
        () => undefined,
      );
    },
    delete(store: string, key: StorageKey): Promise<void> {
      return run<undefined>(() =>
        tx.objectStore(store).delete(toIdbKey(key)),
      ).then(() => undefined);
    },
    clear(store: string): Promise<void> {
      return run<undefined>(() => tx.objectStore(store).clear()).then(
        () => undefined,
      );
    },
  };
}

function requestToPromise<T>(request: IDBRequest<T>): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => {
      reject(
        mapStorageError(request.error ?? new Error('storage request failed')),
      );
    };
  });
}

function wrapCursor<T>(
  cursor: IDBCursorWithValue,
  request: IDBRequest<IDBCursorWithValue | null>,
): StorageCursor<T> {
  return {
    key: toStorageKey(cursor.key),
    primaryKey: toStorageKey(cursor.primaryKey),
    value: cursor.value as T,
    continue(): Promise<StorageCursor<T> | null> {
      return new Promise<StorageCursor<T> | null>((resolve, reject) => {
        request.onsuccess = () => {
          const next = request.result;
          resolve(next === null ? null : wrapCursor<T>(next, request));
        };
        request.onerror = () => {
          reject(
            mapStorageError(request.error ?? new Error('storage cursor failed')),
          );
        };
        try {
          cursor.continue();
        } catch (error) {
          reject(mapStorageError(error));
        }
      });
    },
  };
}

function toIdbKey(key: StorageKey): IDBValidKey {
  if (Array.isArray(key)) {
    return [...key] as IDBValidKey;
  }
  return key as IDBValidKey;
}

function toStorageKey(key: IDBValidKey): StorageKey {
  if (typeof key === 'string' || typeof key === 'number') return key;
  if (Array.isArray(key)) {
    const composite: (string | number)[] = [];
    for (const part of key) {
      if (typeof part !== 'string' && typeof part !== 'number') {
        throw new UserDataError(
          'INVALID_INPUT',
          'unsupported composite storage key',
        );
      }
      composite.push(part);
    }
    return composite;
  }
  throw new UserDataError('INVALID_INPUT', 'unsupported storage key');
}

const ERROR_MESSAGES = {
  QUOTA_EXCEEDED: 'storage quota exceeded',
  SCHEMA_DOWNGRADE: 'storage schema is newer than the requested version',
  INVALID_INPUT: 'invalid storage operation',
} as const satisfies Partial<Record<UserDataErrorCode, string>>;

type MappedErrorCode = keyof typeof ERROR_MESSAGES;

const ERROR_CODES: ReadonlyMap<string, MappedErrorCode> = new Map([
  ['QuotaExceededError', 'QUOTA_EXCEEDED'],
  ['VersionError', 'SCHEMA_DOWNGRADE'],
  ['NotFoundError', 'INVALID_INPUT'],
  ['ReadOnlyError', 'INVALID_INPUT'],
  ['DataError', 'INVALID_INPUT'],
  ['DataCloneError', 'INVALID_INPUT'],
  ['ConstraintError', 'INVALID_INPUT'],
  ['InvalidStateError', 'INVALID_INPUT'],
  ['TransactionInactiveError', 'INVALID_INPUT'],
]);

function mapStorageError(error: unknown): unknown {
  if (error instanceof UserDataError) return error;
  const code = ERROR_CODES.get(readErrorName(error));
  if (code === undefined) return error;
  return new UserDataError(code, ERROR_MESSAGES[code], { cause: error });
}

function readErrorName(error: unknown): string {
  if (typeof error !== 'object' || error === null) return '';
  const name = (error as { name?: unknown }).name;
  return typeof name === 'string' ? name : '';
}
