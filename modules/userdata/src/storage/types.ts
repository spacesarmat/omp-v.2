/**
 * Storage port for `@omp/userdata` persistence.
 *
 * Domain modules depend on this interface instead of IndexedDB types. The
 * IndexedDB implementation lives in `idbBackend.ts`; a SQLite implementation
 * can be added later without changing the public `UserDataStore` API.
 */

/** Key shapes used by the userdata stores (scalar and composite keys). */
export type StorageKey = string | number | readonly (string | number)[];

export type StorageTransactionMode = 'readonly' | 'readwrite';

export interface StorageCursor<T> {
  /** Index key for index cursors, primary key for store cursors. */
  readonly key: StorageKey;
  readonly primaryKey: StorageKey;
  readonly value: T;
  continue(): Promise<StorageCursor<T> | null>;
}

export interface StorageTransaction {
  get<T>(store: string, key: StorageKey): Promise<T | undefined>;
  getAll<T>(store: string, limit?: number): Promise<T[]>;
  getAllKeys(store: string): Promise<StorageKey[]>;
  getAllByIndex<T>(
    store: string,
    index: string,
    query?: StorageKey,
    limit?: number,
  ): Promise<T[]>;
  getAllKeysByIndex(
    store: string,
    index: string,
    query?: StorageKey,
  ): Promise<StorageKey[]>;
  openCursorByIndex<T>(
    store: string,
    index: string,
    query?: StorageKey,
  ): Promise<StorageCursor<T> | null>;
  count(store: string): Promise<number>;
  put<T>(store: string, value: T): Promise<void>;
  delete(store: string, key: StorageKey): Promise<void>;
  clear(store: string): Promise<void>;
}

export interface StorageDatabase {
  readonly accountId: string;
  readonly version: number;
  /**
   * Run `work` in one atomic transaction. The transaction commits when `work`
   * resolves and aborts when `work` throws or rejects.
   *
   * Await only operations of this transaction inside `work`: IndexedDB can
   * commit a transaction when control returns to the event loop.
   */
  transaction<T>(
    stores: string | readonly string[],
    mode: StorageTransactionMode,
    work: (tx: StorageTransaction) => Promise<T> | T,
  ): Promise<T>;
  close(): void;
}

export interface StorageOpenOptions {
  /** Schema version to open; defaults to the backend's current version. */
  version?: number;
}

export interface StorageBackend {
  open(accountId: string, options?: StorageOpenOptions): Promise<StorageDatabase>;
  deleteDatabase(accountId: string): Promise<void>;
}
