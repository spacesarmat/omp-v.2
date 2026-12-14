/**
 * UserDataStore (plan 2, task 2.2): the local write surface.
 *
 * Guarantees from the spec and plan:
 * - writes that produce an outbox op are ATOMIC: data + op commit in one
 *   transaction, so a failure leaves neither behind (rule: no orphan ops,
 *   no silent data loss);
 * - outbox ops are deduped by opId (re-put replaces, never duplicates);
 * - ackOps removes exactly the acknowledged ops (the sync engine acks only
 *   after the server accepted them — durable hold semantics live in plan 3);
 * - the cursor lives in `meta` and is device-local (never synced/exported).
 */

import { openUserDataDatabase, type UserDataDatabase } from './database.js';
import { UserDataError } from './errors.js';
import { progressKey, type Cursor, type OutboxOp, type OutboxOpInput, type Progress } from './types.js';

const CURSOR_META_KEY = 'syncCursor';

function done(tx: IDBTransaction): Promise<void> {
  return new Promise((resolve, reject) => {
    tx.oncomplete = () => resolve();
    tx.onabort = () => reject(tx.error ?? new Error('transaction aborted'));
    tx.onerror = () => reject(tx.error ?? new Error('transaction error'));
  });
}

export interface UserDataStoreOptions {
  /** Platform IDBFactory (injected; tests use fake-indexeddb). */
  factory: IDBFactory;
  /** Epoch-ms clock; injectable for deterministic tests. */
  now?: () => number;
  /** Op id generator; injectable for deterministic tests. */
  randomId?: () => string;
}

export class UserDataStore {
  readonly #factory: IDBFactory;
  readonly #now: () => number;
  readonly #randomId: () => string;
  #database?: UserDataDatabase;

  constructor(opts: UserDataStoreOptions) {
    if (opts?.factory === null || opts?.factory === undefined) {
      throw new UserDataError('INVALID_INPUT', 'an IDBFactory is required');
    }
    this.#factory = opts.factory;
    this.#now = opts.now ?? (() => Date.now());
    this.#randomId =
      opts.randomId ??
      (() => {
        if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
          return crypto.randomUUID();
        }
        throw new UserDataError(
          'INVALID_INPUT',
          'crypto.randomUUID is unavailable; pass randomId explicitly',
        );
      });
  }

  /** Opens (or re-opens for the same account) the per-account database. */
  async init(accountId: string): Promise<void> {
    if (this.#database !== undefined) {
      if (this.#database.accountId === accountId) {
        return; // idempotent
      }
      this.close();
    }
    this.#database = await openUserDataDatabase({
      factory: this.#factory,
      accountId,
    });
  }

  get database(): UserDataDatabase {
    if (this.#database === undefined) {
      throw new UserDataError(
        'INVALID_INPUT',
        'store is not initialized; call init(accountId) first',
      );
    }
    return this.#database;
  }

  close(): void {
    this.#database?.close();
    this.#database = undefined;
  }

  /**
   * Atomically writes progress and queues its sync op. `opts.opId` makes the
   * write idempotent: re-putting the same opId replaces the op instead of
   * creating a duplicate (retry safety).
   */
  async putProgress(value: Progress, opts: { opId?: string } = {}): Promise<void> {
    const db = this.database;
    const op: OutboxOp = {
      opId: opts.opId ?? this.#randomId(),
      entity: 'progress',
      entityKey: progressKey(value),
      fields: { ...value },
      ...(value.dataEpoch !== undefined ? { profileDataEpoch: value.dataEpoch } : {}),
      createdAt: this.#now(),
    };
    const tx = db.db.transaction(['progress', 'outbox'], 'readwrite');
    try {
      tx.objectStore('progress').put(value);
      tx.objectStore('outbox').put(op);
    } catch (err) {
      // A request failed synchronously (e.g. invalid composite key): the
      // transaction aborts; drain it so the rejection surfaces cleanly.
      await done(tx).catch(() => undefined);
      throw new UserDataError('INVALID_INPUT', 'failed to write progress', {
        cause: err,
      });
    }
    await done(tx);
  }

  /** Queues an arbitrary op (opId/createdAt filled in when omitted). */
  async enqueue(input: OutboxOpInput): Promise<void> {
    const db = this.database;
    const op: OutboxOp = {
      ...input,
      opId: input.opId ?? this.#randomId(),
      createdAt: input.createdAt ?? this.#now(),
    };
    const tx = db.db.transaction('outbox', 'readwrite');
    tx.objectStore('outbox').put(op);
    await done(tx);
  }

  /** Pending ops in creation order, at most `limit`. */
  async pendingOps(limit: number): Promise<OutboxOp[]> {
    const db = this.database;
    const tx = db.db.transaction('outbox', 'readonly');
    const request = tx.objectStore('outbox').index('createdAt').getAll(null, limit);
    const ops = await new Promise<OutboxOp[]>((resolve, reject) => {
      request.onsuccess = () => resolve(request.result as OutboxOp[]);
      request.onerror = () => reject(request.error);
    });
    await done(tx);
    return ops;
  }

  /**
   * Deletes exactly the acknowledged ops. The sync engine calls this only
   * after the server accepted them; anything else stays for retry.
   */
  async ackOps(opIds: readonly string[]): Promise<void> {
    const db = this.database;
    const tx = db.db.transaction('outbox', 'readwrite');
    const store = tx.objectStore('outbox');
    for (const opId of opIds) {
      store.delete(opId);
    }
    await done(tx);
  }

  /** Last applied server seq (device-local). */
  async getCursor(): Promise<Cursor> {
    const db = this.database;
    const tx = db.db.transaction('meta', 'readonly');
    const request = tx.objectStore('meta').get(CURSOR_META_KEY);
    const record = await new Promise<{ key: string; value: number } | undefined>(
      (resolve, reject) => {
        request.onsuccess = () => resolve(request.result as { key: string; value: number } | undefined);
        request.onerror = () => reject(request.error);
      },
    );
    await done(tx);
    return record?.value ?? 0;
  }

  async setCursor(seq: number): Promise<void> {
    const db = this.database;
    const tx = db.db.transaction('meta', 'readwrite');
    tx.objectStore('meta').put({ key: CURSOR_META_KEY, value: seq });
    await done(tx);
  }
}
