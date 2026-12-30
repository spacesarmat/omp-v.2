import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { openUserDataDatabase } from '../database.js';
import { UserDataError } from '../errors.js';
import { describeStorageContract } from './contract.testutil.js';
import { IdbStorageBackend, wrapIdbDatabase } from './idbBackend.js';

const FAILING_META_KEY = 'fail-async';

function failingRequest(): IDBRequest {
  const request = {
    result: undefined,
    error: new DOMException('quota exceeded', 'QuotaExceededError'),
    onsuccess: null as null | (() => void),
    onerror: null as null | (() => void),
  };
  queueMicrotask(() => {
    request.onerror?.();
  });
  return request as unknown as IDBRequest;
}

function wrapTransactionForIssuedFailure(
  realTx: IDBTransaction,
): IDBTransaction {
  const tx = {
    abort: () => realTx.abort(),
    objectStore(name: string) {
      const store = realTx.objectStore(name);
      return {
        put(value: unknown) {
          if (
            typeof value === 'object' &&
            value !== null &&
            (value as { key?: unknown }).key === FAILING_META_KEY
          ) {
            return failingRequest();
          }
          return store.put(value);
        },
        get: (key: IDBValidKey) => store.get(key),
      } as unknown as IDBObjectStore;
    },
  } as unknown as IDBTransaction;
  Object.defineProperties(tx, {
    oncomplete: {
      get: () => realTx.oncomplete,
      set: (handler: typeof realTx.oncomplete) => {
        realTx.oncomplete = handler;
      },
    },
    onabort: {
      get: () => realTx.onabort,
      set: (handler: typeof realTx.onabort) => {
        realTx.onabort = handler;
      },
    },
    error: { get: () => realTx.error },
  });
  return tx;
}

describeStorageContract(
  'IndexedDB',
  () => new IdbStorageBackend({ factory: new IDBFactory() }),
);

describe('IdbStorageBackend specifics', () => {
  it('rejects delete with OPEN_FAILED while a connection is open', async () => {
    const backend = new IdbStorageBackend({ factory: new IDBFactory() });
    const db = await backend.open('blocked-delete');
    try {
      const error = await backend
        .deleteDatabase('blocked-delete')
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(UserDataError);
      expect((error as UserDataError).code).toBe('OPEN_FAILED');
      expect((error as UserDataError).message).toContain('blocked');
    } finally {
      db.close();
    }
  });

  it('maps an async request failure and rolls back earlier writes', async () => {
    const factory = new IDBFactory();
    const raw = await openUserDataDatabase({
      factory,
      accountId: 'issued-request-failure',
    });
    const realDb = raw.db;
    raw.db = new Proxy(realDb, {
      get(target, prop) {
        if (prop === 'transaction') {
          return (storeNames: string | string[], mode?: IDBTransactionMode) =>
            wrapTransactionForIssuedFailure(target.transaction(storeNames, mode));
        }
        const value = Reflect.get(target, prop, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
    const db = wrapIdbDatabase(raw);
    try {
      const error = await db
        .transaction(['meta', 'outbox'], 'readwrite', async (tx) => {
          await tx.put('meta', { key: 'written-before-failure', value: 1 });
          await tx.put('meta', { key: FAILING_META_KEY, value: 2 });
        })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(UserDataError);
      expect((error as UserDataError).code).toBe('QUOTA_EXCEEDED');
      expect(
        await db.transaction('meta', 'readonly', (tx) =>
          tx.get('meta', 'written-before-failure'),
        ),
      ).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('keeps an error unchanged when its name matches an inherited property', async () => {
    const backend = new IdbStorageBackend({ factory: new IDBFactory() });
    const db = await backend.open('inherited-error-name');
    try {
      const error = new DOMException('callback error', 'constructor');
      const caught = await db
        .transaction('meta', 'readonly', () => {
          throw error;
        })
        .catch((caughtError: unknown) => caughtError);
      expect(caught).toBe(error);
    } finally {
      db.close();
    }
  });
});
