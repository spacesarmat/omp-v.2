/**
 * Reusable storage contract tests.
 *
 * Every backend (IndexedDB now, SQLite later) runs this same suite. Tests use
 * only the port interface and schema/store names, never raw driver objects.
 */

import { describe, expect, it } from 'vitest';
import { UserDataError, type UserDataErrorCode } from '../errors.js';
import { DB_SCHEMA_VERSION, USER_DATA_STORES } from '../schema.js';
import type {
  StorageBackend,
  StorageDatabase,
  StorageKey,
  StorageOpenOptions,
} from './types.js';

const PROGRESS = {
  profileId: 'p1',
  mediaType: 'movie',
  tmdbId: 550,
  season: 0,
  episode: 0,
  positionMs: 60000,
  durationMs: 5400000,
  completed: false,
  updatedAt: 1733900000000,
  dataEpoch: 'epoch-1',
};
const PROGRESS_KEY: (string | number)[] = ['p1', 'movie', 550, 0, 0];

async function withDatabase<T>(
  backend: StorageBackend,
  accountId: string,
  fn: (db: StorageDatabase) => Promise<T>,
  options?: StorageOpenOptions,
): Promise<T> {
  const db = await backend.open(accountId, options);
  try {
    return await fn(db);
  } finally {
    db.close();
  }
}

function rejection(promise: Promise<unknown>): Promise<unknown> {
  return promise.then(
    () => {
      throw new Error('expected rejection');
    },
    (error: unknown) => error,
  );
}

function expectUserDataError(error: unknown, code: UserDataErrorCode): void {
  expect(error).toBeInstanceOf(UserDataError);
  expect((error as UserDataError).code).toBe(code);
}

export function describeStorageContract(
  label: string,
  createBackend: () => StorageBackend,
): void {
  describe(`${label} storage contract`, () => {
    it('opens every current store and performs CRUD with composite keys', async () => {
      const backend = createBackend();
      await withDatabase(backend, 'contract-crud', async (db) => {
        expect(db.accountId).toBe('contract-crud');
        expect(db.version).toBe(DB_SCHEMA_VERSION);

        for (const spec of USER_DATA_STORES) {
          expect(
            await db.transaction(spec.name, 'readonly', (tx) =>
              tx.getAll(spec.name),
            ),
            `empty store ${spec.name}`,
          ).toEqual([]);
        }

        await db.transaction('progress', 'readwrite', (tx) =>
          tx.put('progress', PROGRESS),
        );
        expect(
          await db.transaction('progress', 'readonly', (tx) =>
            tx.get<typeof PROGRESS>('progress', PROGRESS_KEY),
          ),
        ).toEqual(PROGRESS);

        const updated = { ...PROGRESS, positionMs: 120000 };
        await db.transaction('progress', 'readwrite', (tx) =>
          tx.put('progress', updated),
        );
        expect(
          await db.transaction('progress', 'readonly', (tx) =>
            tx.get<typeof PROGRESS>('progress', PROGRESS_KEY),
          ),
        ).toEqual(updated);

        await db.transaction('progress', 'readwrite', (tx) =>
          tx.delete('progress', PROGRESS_KEY),
        );
        expect(
          await db.transaction('progress', 'readonly', (tx) =>
            tx.get('progress', PROGRESS_KEY),
          ),
        ).toBeUndefined();
        expect(
          await db.transaction('progress', 'readonly', (tx) =>
            tx.get('progress', ['missing', 'movie', 1, 0, 0]),
          ),
        ).toBeUndefined();
      });
    });

    it('supports index queries, counts rows, and clears stores', async () => {
      const backend = createBackend();
      await withDatabase(backend, 'contract-indexes', async (db) => {
        const rows = [
          { ...PROGRESS, profileId: 'p1', tmdbId: 550 },
          { ...PROGRESS, profileId: 'p1', tmdbId: 551 },
          { ...PROGRESS, profileId: 'p2', tmdbId: 550 },
        ];
        await db.transaction(['progress', 'meta'], 'readwrite', async (tx) => {
          for (const row of rows) {
            await tx.put('progress', row);
          }
          await tx.put('meta', { key: 'm1', value: 'v1' });
        });

        const p1Rows = await db.transaction('progress', 'readonly', (tx) =>
          tx.getAllByIndex<typeof PROGRESS>('progress', 'byProfile', 'p1'),
        );
        expect(p1Rows.map((row) => row.tmdbId).sort()).toEqual([550, 551]);
        expect(
          await db.transaction('progress', 'readonly', (tx) =>
            tx.getAllByIndex('progress', 'byProfile'),
          ),
        ).toHaveLength(3);
        expect(
          await db.transaction('progress', 'readonly', (tx) =>
            tx.count('progress'),
          ),
        ).toBe(3);

        await db.transaction(['progress', 'meta'], 'readwrite', async (tx) => {
          await tx.clear('progress');
          await tx.clear('meta');
        });
        expect(
          await db.transaction('progress', 'readonly', (tx) =>
            tx.getAll('progress'),
          ),
        ).toEqual([]);
        expect(
          await db.transaction('meta', 'readonly', (tx) => tx.getAll('meta')),
        ).toEqual([]);
      });
    });

    it('returns store and index keys', async () => {
      const backend = createBackend();
      await withDatabase(backend, 'contract-keys', async (db) => {
        const rows = [
          { ...PROGRESS, profileId: 'p1', tmdbId: 550 },
          { ...PROGRESS, profileId: 'p1', tmdbId: 551 },
          { ...PROGRESS, profileId: 'p2', tmdbId: 550 },
        ];
        await db.transaction(['progress', 'outbox'], 'readwrite', async (tx) => {
          for (const row of rows) {
            await tx.put('progress', row);
          }
          await tx.put('outbox', {
            opId: 'op1',
            entity: 'meta',
            createdAt: 1,
          });
          await tx.put('outbox', {
            opId: 'op2',
            entity: 'meta',
            createdAt: 2,
          });
        });

        expect(
          await db.transaction('progress', 'readonly', (tx) =>
            tx.getAllKeys('progress'),
          ),
        ).toEqual([
          ['p1', 'movie', 550, 0, 0],
          ['p1', 'movie', 551, 0, 0],
          ['p2', 'movie', 550, 0, 0],
        ]);
        expect(
          await db.transaction('outbox', 'readonly', (tx) =>
            tx.getAllKeys('outbox'),
          ),
        ).toEqual(['op1', 'op2']);
        expect(
          await db.transaction('progress', 'readonly', (tx) =>
            tx.getAllKeysByIndex('progress', 'byProfile', 'p1'),
          ),
        ).toEqual([
          ['p1', 'movie', 550, 0, 0],
          ['p1', 'movie', 551, 0, 0],
        ]);
        expect(
          await db.transaction('progress', 'readonly', (tx) =>
            tx.getAllKeysByIndex('progress', 'byProfile'),
          ),
        ).toHaveLength(3);
      });
    });

    it('iterates index cursors and applies getAll limits', async () => {
      const backend = createBackend();
      await withDatabase(backend, 'contract-cursor-limit', async (db) => {
        const rows = [
          { ...PROGRESS, profileId: 'p1', tmdbId: 550 },
          { ...PROGRESS, profileId: 'p1', tmdbId: 551 },
          { ...PROGRESS, profileId: 'p2', tmdbId: 550 },
        ];
        await db.transaction('progress', 'readwrite', async (tx) => {
          for (const row of rows) {
            await tx.put('progress', row);
          }
        });

        const limited = await db.transaction('progress', 'readonly', (tx) =>
          tx.getAll<typeof PROGRESS>('progress', 2),
        );
        expect(limited.map((row) => row.tmdbId)).toEqual([550, 551]);

        const limitedByProfile = await db.transaction(
          'progress',
          'readonly',
          (tx) =>
            tx.getAllByIndex<typeof PROGRESS>(
              'progress',
              'byProfile',
              'p1',
              1,
            ),
        );
        expect(limitedByProfile.map((row) => row.tmdbId)).toEqual([550]);

        const limitedAll = await db.transaction('progress', 'readonly', (tx) =>
          tx.getAllByIndex<typeof PROGRESS>(
            'progress',
            'byProfile',
            undefined,
            2,
          ),
        );
        expect(limitedAll).toHaveLength(2);

        const visited = await db.transaction(
          'progress',
          'readonly',
          async (tx) => {
            const result: Array<{
              key: StorageKey;
              primaryKey: StorageKey;
              tmdbId: number;
            }> = [];
            let cursor = await tx.openCursorByIndex<typeof PROGRESS>(
              'progress',
              'byProfile',
              'p1',
            );
            while (cursor !== null) {
              result.push({
                key: cursor.key,
                primaryKey: cursor.primaryKey,
                tmdbId: cursor.value.tmdbId,
              });
              cursor = await cursor.continue();
            }
            return result;
          },
        );
        expect(visited).toEqual([
          {
            key: 'p1',
            primaryKey: ['p1', 'movie', 550, 0, 0],
            tmdbId: 550,
          },
          {
            key: 'p1',
            primaryKey: ['p1', 'movie', 551, 0, 0],
            tmdbId: 551,
          },
        ]);

        expect(
          await db.transaction('progress', 'readonly', (tx) =>
            tx.openCursorByIndex('progress', 'byProfile', 'missing'),
          ),
        ).toBeNull();
      });
    });

    it('commits multi-store writes and keeps data after reopen', async () => {
      const backend = createBackend();
      const value = await withDatabase(backend, 'contract-tx-commit', (db) =>
        db.transaction(['meta', 'outbox'], 'readwrite', async (tx) => {
          await tx.put('meta', { key: 'cursor', value: 7 });
          await tx.put('outbox', {
            opId: 'op1',
            entity: 'meta',
            createdAt: 1,
          });
          const meta = await tx.get<{ key: string; value: number }>(
            'meta',
            'cursor',
          );
          return meta?.value;
        }),
      );
      expect(value).toBe(7);

      await withDatabase(backend, 'contract-tx-commit', async (db) => {
        expect(
          await db.transaction('meta', 'readonly', (tx) =>
            tx.get<{ key: string; value: number }>('meta', 'cursor'),
          ),
        ).toEqual({ key: 'cursor', value: 7 });
        expect(
          await db.transaction('outbox', 'readonly', (tx) =>
            tx.getAll('outbox'),
          ),
        ).toEqual([{ opId: 'op1', entity: 'meta', createdAt: 1 }]);
      });
    });

    it('rolls back on callback error, request failure, and quota error', async () => {
      const backend = createBackend();
      await withDatabase(backend, 'contract-tx-rollback', async (db) => {
        const callbackError = new Error('callback failed');
        expect(
          await rejection(
            db.transaction('meta', 'readwrite', async (tx) => {
              await tx.put('meta', { key: 'callback-rollback', value: 1 });
              throw callbackError;
            }),
          ),
        ).toBe(callbackError);
        expect(
          await db.transaction('meta', 'readonly', (tx) =>
            tx.get('meta', 'callback-rollback'),
          ),
        ).toBeUndefined();

        expectUserDataError(
          await rejection(
            db.transaction(['meta', 'outbox'], 'readwrite', async (tx) => {
              await tx.put('meta', { key: 'request-rollback', value: 1 });
              await tx.put('missingStore', { id: 1 });
            }),
          ),
          'INVALID_INPUT',
        );
        expect(
          await db.transaction('meta', 'readonly', (tx) =>
            tx.get('meta', 'request-rollback'),
          ),
        ).toBeUndefined();

        const quota = new DOMException('quota exceeded', 'QuotaExceededError');
        expectUserDataError(
          await rejection(
            db.transaction('meta', 'readwrite', async (tx) => {
              await tx.put('meta', { key: 'quota-rollback', value: 1 });
              throw quota;
            }),
          ),
          'QUOTA_EXCEEDED',
        );
        expect(
          await db.transaction('meta', 'readonly', (tx) =>
            tx.get('meta', 'quota-rollback'),
          ),
        ).toBeUndefined();

        const unknown = new DOMException('unknown', 'UnknownError');
        expect(
          await rejection(
            db.transaction('meta', 'readonly', () => {
              throw unknown;
            }),
          ),
        ).toBe(unknown);
      });
    });

    it('rejects writes in readonly transactions', async () => {
      const backend = createBackend();
      await withDatabase(backend, 'contract-readonly', async (db) => {
        expectUserDataError(
          await rejection(
            db.transaction('meta', 'readonly', (tx) =>
              tx.put('meta', { key: 'readonly', value: 1 }),
            ),
          ),
          'INVALID_INPUT',
        );
        expect(
          await db.transaction('meta', 'readonly', (tx) =>
            tx.get('meta', 'readonly'),
          ),
        ).toBeUndefined();
      });
    });

    it('keeps a transaction active across awaited port operations', async () => {
      const backend = createBackend();
      await withDatabase(backend, 'contract-sequential', async (db) => {
        await db.transaction('meta', 'readwrite', async (tx) => {
          await tx.put('meta', { key: 'seq', value: 1 });
          const first = await tx.get<{ key: string; value: number }>(
            'meta',
            'seq',
          );
          expect(first?.value).toBe(1);
          await tx.put('meta', { key: 'seq', value: 2 });
          await tx.delete('meta', 'seq');
          await tx.put('meta', { key: 'seq2', value: 3 });
        });
        expect(
          await db.transaction('meta', 'readonly', (tx) =>
            tx.get('meta', 'seq'),
          ),
        ).toBeUndefined();
        expect(
          await db.transaction('meta', 'readonly', (tx) =>
            tx.get<{ key: string; value: number }>('meta', 'seq2'),
          ),
        ).toEqual({ key: 'seq2', value: 3 });
      });
    });

    it('upgrades v1 and rejects unknown or older versions', async () => {
      const backend = createBackend();
      await withDatabase(
        backend,
        'contract-upgrade',
        async (db) => {
          expect(db.version).toBe(1);
          await db.transaction('progress', 'readwrite', (tx) =>
            tx.put('progress', PROGRESS),
          );
        },
        { version: 1 },
      );

      await withDatabase(backend, 'contract-upgrade', async (db) => {
        expect(db.version).toBe(DB_SCHEMA_VERSION);
        expect(
          await db.transaction('progress', 'readonly', (tx) =>
            tx.get<typeof PROGRESS>('progress', PROGRESS_KEY),
          ),
        ).toEqual(PROGRESS);
        expect(
          await db.transaction('history', 'readonly', (tx) =>
            tx.getAll('history'),
          ),
        ).toEqual([]);
      });

      expectUserDataError(
        await rejection(backend.open('contract-unknown', { version: 999 })),
        'SCHEMA_VERSION_UNKNOWN',
      );
      expectUserDataError(
        await rejection(backend.open('contract-upgrade', { version: 1 })),
        'SCHEMA_DOWNGRADE',
      );
    });

    it('isolates accounts and deletes a database idempotently', async () => {
      const backend = createBackend();
      await withDatabase(backend, 'contract-accA', (db) =>
        db.transaction('meta', 'readwrite', (tx) =>
          tx.put('meta', { key: 'shared', value: 'A' }),
        ),
      );
      await withDatabase(backend, 'contract-accB', async (db) => {
        expect(
          await db.transaction('meta', 'readonly', (tx) =>
            tx.get('meta', 'shared'),
          ),
        ).toBeUndefined();
      });

      await backend.deleteDatabase('contract-accA');
      await withDatabase(backend, 'contract-accA', async (db) => {
        expect(
          await db.transaction('meta', 'readonly', (tx) =>
            tx.getAll('meta'),
          ),
        ).toEqual([]);
      });
      await expect(
        backend.deleteDatabase('contract-never'),
      ).resolves.toBeUndefined();
    });

    it('rejects invalid account ids and unknown stores with UserDataError', async () => {
      const backend = createBackend();
      expectUserDataError(
        await rejection(backend.open('   ')),
        'INVALID_INPUT',
      );
      expectUserDataError(
        await rejection(backend.deleteDatabase('')),
        'INVALID_INPUT',
      );

      await withDatabase(backend, 'contract-missing-store', async (db) => {
        expectUserDataError(
          await rejection(
            db.transaction('missingStore', 'readonly', (tx) =>
              tx.getAll('missingStore'),
            ),
          ),
          'INVALID_INPUT',
        );
        expectUserDataError(
          await rejection(
            db.transaction('meta', 'readonly', (tx) =>
              tx.getAllByIndex('meta', 'missingIndex'),
            ),
          ),
          'INVALID_INPUT',
        );
      });
    });
  });
}
