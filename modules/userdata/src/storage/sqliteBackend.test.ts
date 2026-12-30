import { describe, expect, it } from 'vitest';
import { UserDataError } from '../errors.js';
import {
  DB_SCHEMA_VERSION,
  USER_DATA_STORES,
  type StoreSpec,
} from '../schema.js';
import type { StorageTransaction } from './types.js';
import { FakeSqliteDriver } from './fakeSqliteDriver.testutil.js';
import {
  SqliteStorageBackend,
  type SqliteConnection,
  type SqliteDriver,
} from './sqliteBackend.js';
import { LATEST_SQLITE_SCHEMA_VERSION } from './sqliteMigrations.js';
import {
  SQLITE_TABLES,
  quoteSqliteIdentifier,
  sqliteCreateIndexSql,
  type SqliteValue,
} from './sqliteSchema.js';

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

function camelToSnake(name: string): string {
  return name.replace(/[A-Z]/g, (letter) => `_${letter.toLowerCase()}`);
}

function keyPathList(keyPath: StoreSpec['keyPath']): string[] {
  if (keyPath === undefined) return [];
  return typeof keyPath === 'string' ? [keyPath] : keyPath;
}

describe('SQLite schema', () => {
  it('tracks the shared schema version and defines every store', () => {
    expect(LATEST_SQLITE_SCHEMA_VERSION).toBe(DB_SCHEMA_VERSION);
    expect(Object.keys(SQLITE_TABLES).sort()).toEqual(
      USER_DATA_STORES.map((spec) => spec.name).sort(),
    );
  });

  it('maps keys, port indexes, and ADR-039 columns to SQLite', () => {
    for (const spec of USER_DATA_STORES) {
      const table = SQLITE_TABLES[spec.name];
      expect(table, `table for ${spec.name}`).toBeDefined();
      if (table === undefined) continue;
      expect(table.primaryKey).toEqual(
        keyPathList(spec.keyPath).map(camelToSnake),
      );
      for (const index of spec.indexes) {
        const sqliteIndex = table.indexByName.get(index.name);
        expect(sqliteIndex, `index ${spec.name}.${index.name}`).toBeDefined();
        expect(sqliteIndex?.columns).toEqual(
          keyPathList(index.keyPath).map(camelToSnake),
        );
      }
    }

    expect(SQLITE_TABLES['progress']?.primaryKey).toEqual([
      'profile_id',
      'media_type',
      'tmdb_id',
      'season',
      'episode',
    ]);
    expect(SQLITE_TABLES['progress']?.columnsByField.get('deleted')?.boolean).toBe(
      true,
    );
    expect(
      SQLITE_TABLES['history']?.columnsByField.get('deviceName')?.name,
    ).toBe('device_name');
    expect(SQLITE_TABLES['history']?.columnsByField.get('deleted')?.boolean).toBe(
      true,
    );
    expect(SQLITE_TABLES['history']?.indexByName.get('byProfileStartedAt')?.columns).toEqual([
      'profile_id',
      'started_at',
    ]);
    expect(SQLITE_TABLES['watchlist']?.columnsByField.get('status')?.name).toBe(
      'status',
    );
    expect(
      SQLITE_TABLES['watchlist']?.columnsByField.get('updatedAt')?.name,
    ).toBe('updated_at');
    expect(
      SQLITE_TABLES['watchlist']?.indexByName.get('byProfileUpdatedAt')?.columns,
    ).toEqual(['profile_id', 'updated_at']);
    expect(SQLITE_TABLES['mediaMeta']?.primaryKey).toEqual([
      'media_type',
      'tmdb_id',
    ]);
    expect(SQLITE_TABLES['outbox']?.indexByName.get('createdAt')?.columns).toEqual([
      'created_at',
    ]);
    expect(SQLITE_TABLES['outbox']?.indexByName.get('entity')?.columns).toEqual([
      'entity',
    ]);
  });

  it('qualifies SQLite index names with the table name', () => {
    const table = SQLITE_TABLES['progress'];
    const index = table?.indexByName.get('byProfile');
    expect(table && index).toBeTruthy();
    if (table === undefined || index === undefined) return;
    expect(sqliteCreateIndexSql(table, index)).toContain(
      `"progress_byProfile" ON ${quoteSqliteIdentifier('progress')}`,
    );
  });
});

describe('SqliteStorageBackend specifics', () => {
  it('stores the schema version in PRAGMA user_version', async () => {
    const driver = new FakeSqliteDriver();
    const backend = new SqliteStorageBackend({ driver });
    const db = await backend.open('pragma');
    expect(db.version).toBe(DB_SCHEMA_VERSION);
    db.close();

    const raw = await driver.open('omp-userdata-pragma');
    try {
      const rows = await raw.query<{ user_version: number }>('PRAGMA user_version');
      expect(rows[0]?.user_version).toBe(3);
    } finally {
      raw.close();
    }
  });

  it('upgrades v2 to v3 and adds mediaMeta without losing data', async () => {
    const driver = new FakeSqliteDriver();
    const backend = new SqliteStorageBackend({ driver });
    const v2 = await backend.open('upgrade-v2', { version: 2 });
    expect(v2.version).toBe(2);
    await v2.transaction('progress', 'readwrite', (tx) =>
      tx.put('progress', PROGRESS),
    );
    const missingMediaMeta = await v2
      .transaction('mediaMeta', 'readonly', (tx) => tx.getAll('mediaMeta'))
      .catch((error: unknown) => error);
    expect(missingMediaMeta).toBeInstanceOf(UserDataError);
    expect((missingMediaMeta as UserDataError).code).toBe('INVALID_INPUT');
    v2.close();

    const v3 = await backend.open('upgrade-v2');
    try {
      expect(v3.version).toBe(3);
      expect(
        await v3.transaction('progress', 'readonly', (tx) =>
          tx.get('progress', ['p1', 'movie', 550, 0, 0]),
        ),
      ).toEqual(PROGRESS);
      await v3.transaction('mediaMeta', 'readwrite', (tx) =>
        tx.put('mediaMeta', {
          mediaType: 'movie',
          tmdbId: 550,
          title: 'Film',
          poster: '/poster.jpg',
          year: 1999,
          rating: 8.7,
        }),
      );
      expect(
        await v3.transaction('mediaMeta', 'readonly', (tx) =>
          tx.get('mediaMeta', ['movie', 550]),
        ),
      ).toEqual({
        mediaType: 'movie',
        tmdbId: 550,
        title: 'Film',
        poster: '/poster.jpg',
        year: 1999,
        rating: 8.7,
      });
    } finally {
      v3.close();
    }
  });

  it('rolls back a failed migration and keeps the previous user_version', async () => {
    let failMigration = false;
    const driver = new FakeSqliteDriver({
      failExecute: (sql) => {
        if (failMigration && sql.includes('"mediaMeta"')) {
          return new Error('SQLITE_ERROR: migration failed');
        }
        return undefined;
      },
    });
    const backend = new SqliteStorageBackend({ driver });
    const v2 = await backend.open('failed-migration', { version: 2 });
    v2.close();

    failMigration = true;
    const failure = await backend.open('failed-migration').catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(Error);

    const raw = await driver.open('omp-userdata-failed-migration');
    try {
      const rows = await raw.query<{ user_version: number }>('PRAGMA user_version');
      expect(rows[0]?.user_version).toBe(2);
      const mediaMeta = await raw
        .query('SELECT "data" FROM "mediaMeta"')
        .catch((error: unknown) => error);
      expect(mediaMeta).toBeInstanceOf(Error);
    } finally {
      raw.close();
    }

    failMigration = false;
    const v3 = await backend.open('failed-migration');
    try {
      expect(v3.version).toBe(3);
      expect(
        await v3.transaction('mediaMeta', 'readonly', (tx) =>
          tx.getAll('mediaMeta'),
        ),
      ).toEqual([]);
    } finally {
      v3.close();
    }
  });

  it('rejects unsafe account ids before forming a SQLite database name', async () => {
    const driver = new FakeSqliteDriver();
    const backend = new SqliteStorageBackend({ driver });
    for (const accountId of [
      '../escape',
      'a/b',
      'a\\b',
      '..',
      'a.b',
      'a b',
      '',
    ]) {
      const openError = await backend
        .open(accountId)
        .catch((caught: unknown) => caught);
      expect(openError, `open ${JSON.stringify(accountId)}`).toBeInstanceOf(
        UserDataError,
      );
      expect((openError as UserDataError).code).toBe('INVALID_INPUT');
      const deleteError = await backend
        .deleteDatabase(accountId)
        .catch((caught: unknown) => caught);
      expect(deleteError, `delete ${JSON.stringify(accountId)}`).toBeInstanceOf(
        UserDataError,
      );
      expect((deleteError as UserDataError).code).toBe('INVALID_INPUT');
    }
    expect(driver.databaseNames()).toEqual([]);

    const safe = await backend.open('Safe_Account-1');
    safe.close();
  });

  it('rejects an unknown version before creating a database', async () => {
    const driver = new FakeSqliteDriver();
    const backend = new SqliteStorageBackend({ driver });
    const error = await backend
      .open('unknown-version', { version: 99 })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UserDataError);
    expect((error as UserDataError).code).toBe('SCHEMA_VERSION_UNKNOWN');
    expect(driver.databaseNames()).toEqual([]);
  });

  it('rejects delete while an open connection blocks it, then deletes', async () => {
    const driver = new FakeSqliteDriver();
    const backend = new SqliteStorageBackend({ driver });
    const db = await backend.open('blocked-delete');
    try {
      const blocked = await backend
        .deleteDatabase('blocked-delete')
        .catch((caught: unknown) => caught);
      expect(blocked).toBeInstanceOf(UserDataError);
      expect((blocked as UserDataError).code).toBe('OPEN_FAILED');
    } finally {
      db.close();
    }
    await expect(backend.deleteDatabase('blocked-delete')).resolves.toBeUndefined();
    await expect(backend.deleteDatabase('blocked-delete')).resolves.toBeUndefined();
  });

  it('maps an async execute failure and rolls back earlier writes', async () => {
    const driver = new FakeSqliteDriver({
      failExecute: (sql, params) => {
        if (
          sql.startsWith('INSERT') &&
          params.some(
            (param) =>
              typeof param === 'string' && param.includes('"fail-async"'),
          )
        ) {
          return new DOMException('quota exceeded', 'QuotaExceededError');
        }
        return undefined;
      },
    });
    const backend = new SqliteStorageBackend({ driver });
    const db = await backend.open('request-failure');
    try {
      const error = await db
        .transaction(['meta', 'outbox'], 'readwrite', async (tx) => {
          await tx.put('meta', { key: 'written-before-failure', value: 1 });
          await tx.put('meta', { key: 'fail-async', value: 2 });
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

  it('serializes concurrent transactions on one connection', async () => {
    const driver = new FakeSqliteDriver();
    const backend = new SqliteStorageBackend({ driver });
    const db = await backend.open('concurrent');
    try {
      await Promise.all([
        db.transaction('meta', 'readwrite', async (tx) => {
          await tx.put('meta', { key: 'first', value: 1 });
        }),
        db.transaction('meta', 'readwrite', async (tx) => {
          await tx.put('meta', { key: 'second', value: 2 });
        }),
      ]);
      expect(
        await db.transaction('meta', 'readonly', (tx) => tx.getAll('meta')),
      ).toEqual([
        { key: 'first', value: 1 },
        { key: 'second', value: 2 },
      ]);
    } finally {
      db.close();
    }
  });

  it('rejects transaction operations after close', async () => {
    const backend = new SqliteStorageBackend({ driver: new FakeSqliteDriver() });
    const db = await backend.open('closed');
    db.close();
    const error = await db
      .transaction('meta', 'readonly', (tx) => tx.getAll('meta'))
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UserDataError);
    expect((error as UserDataError).code).toBe('INVALID_INPUT');
  });

  it('treats a zero limit as unlimited for getAll and getAllByIndex', async () => {
    const backend = new SqliteStorageBackend({ driver: new FakeSqliteDriver() });
    const db = await backend.open('zero-limit');
    try {
      await db.transaction('progress', 'readwrite', async (tx) => {
        await tx.put('progress', PROGRESS);
        await tx.put('progress', { ...PROGRESS, tmdbId: 551 });
      });
      const all = await db.transaction('progress', 'readonly', (tx) =>
        tx.getAll<typeof PROGRESS>('progress', 0),
      );
      expect(all).toHaveLength(2);
      const byProfile = await db.transaction('progress', 'readonly', (tx) =>
        tx.getAllByIndex<typeof PROGRESS>(
          'progress',
          'byProfile',
          'p1',
          0,
        ),
      );
      expect(byProfile).toHaveLength(2);
    } finally {
      db.close();
    }
  });

  it('re-reads user_version under the migration lock', async () => {
    const base = new FakeSqliteDriver();
    let versionReads = 0;
    const driver: SqliteDriver = {
      async open(name: string): Promise<SqliteConnection> {
        const raw = await base.open(name);
        return {
          execute: (sql, params) => raw.execute(sql, params),
          async query<T extends Record<string, unknown>>(
            sql: string,
            params?: readonly SqliteValue[],
          ): Promise<T[]> {
            if (sql === 'PRAGMA user_version') {
              versionReads += 1;
              if (versionReads === 2) return [{ user_version: 3 }] as T[];
            }
            return raw.query<T>(sql, params);
          },
          close: () => raw.close(),
        };
      },
      deleteDatabase: (name) => base.deleteDatabase(name),
    };
    const backend = new SqliteStorageBackend({ driver });
    const error = await backend
      .open('version-race', { version: 2 })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UserDataError);
    expect((error as UserDataError).code).toBe('SCHEMA_DOWNGRADE');
    expect(versionReads).toBe(2);
  });

  it('reserves an opening connection against deleteDatabase and releases it on failure', async () => {
    const driver = new FakeSqliteDriver();
    const backend = new SqliteStorageBackend({ driver });
    const opening = backend.open('opening-delete');
    const deletion = backend.deleteDatabase('opening-delete');
    const blocked = await deletion.catch((caught: unknown) => caught);
    expect(blocked).toBeInstanceOf(UserDataError);
    expect((blocked as UserDataError).code).toBe('OPEN_FAILED');
    const db = await opening;
    db.close();
    await expect(backend.deleteDatabase('opening-delete')).resolves.toBeUndefined();

    const failingDriver = new FakeSqliteDriver({
      failExecute: (sql) =>
        sql.includes('"mediaMeta"')
          ? new Error('SQLITE_ERROR: migration failed')
          : undefined,
    });
    const failingBackend = new SqliteStorageBackend({ driver: failingDriver });
    const failed = await failingBackend
      .open('opening-failure')
      .catch((caught: unknown) => caught);
    expect(failed).toBeInstanceOf(Error);
    await expect(
      failingBackend.deleteDatabase('opening-failure'),
    ).resolves.toBeUndefined();
  });

  it('lets an earlier delete finish before a later queued open', async () => {
    const driver = new FakeSqliteDriver();
    const backend = new SqliteStorageBackend({ driver });
    const db = await backend.open('delete-before-reopen');
    let releaseWork: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseWork = resolve;
    });
    const pending = db.transaction('meta', 'readwrite', async (tx) => {
      await tx.put('meta', { key: 'stale', value: 1 });
      await gate;
    });
    db.close();
    let deleted = false;
    const deletion = backend.deleteDatabase('delete-before-reopen').then(() => {
      deleted = true;
    });
    const reopening = backend.open('delete-before-reopen');
    await Promise.resolve();
    expect(deleted).toBe(false);
    releaseWork();
    await pending;
    await deletion;
    const reopened = await reopening;
    try {
      expect(
        await reopened.transaction('meta', 'readonly', (tx) =>
          tx.get('meta', 'stale'),
        ),
      ).toBeUndefined();
    } finally {
      reopened.close();
    }
  });

  it('drains accepted transactions on close before closing the connection', async () => {
    const driver = new FakeSqliteDriver();
    const backend = new SqliteStorageBackend({ driver });
    const db = await backend.open('close-drain');
    let releaseWork: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseWork = resolve;
    });
    const pending = db.transaction('meta', 'readwrite', async (tx) => {
      await tx.put('meta', { key: 'accepted', value: 1 });
      await gate;
    });
    db.close();
    const afterClose = await db
      .transaction('meta', 'readonly', (tx) => tx.getAll('meta'))
      .catch((caught: unknown) => caught);
    expect(afterClose).toBeInstanceOf(UserDataError);
    expect((afterClose as UserDataError).code).toBe('INVALID_INPUT');
    releaseWork();
    await pending;

    const reopened = await backend.open('close-drain');
    try {
      expect(
        await reopened.transaction('meta', 'readonly', (tx) =>
          tx.get('meta', 'accepted'),
        ),
      ).toEqual({ key: 'accepted', value: 1 });
    } finally {
      reopened.close();
    }
  });

  it('makes deleteDatabase wait for a closing handle to drain', async () => {
    const driver = new FakeSqliteDriver();
    const backend = new SqliteStorageBackend({ driver });
    const db = await backend.open('delete-drain');
    let releaseWork: () => void = () => undefined;
    const gate = new Promise<void>((resolve) => {
      releaseWork = resolve;
    });
    const pending = db.transaction('meta', 'readwrite', async (tx) => {
      await tx.put('meta', { key: 'before-delete', value: 1 });
      await gate;
    });
    db.close();
    let deleted = false;
    const deletion = backend.deleteDatabase('delete-drain').then(() => {
      deleted = true;
    });
    await Promise.resolve();
    expect(deleted).toBe(false);
    releaseWork();
    await pending;
    await deletion;
    expect(deleted).toBe(true);
  });

  it('does not fail a later delete when closing a handle throws', async () => {
    const base = new FakeSqliteDriver();
    const driver: SqliteDriver = {
      async open(name: string): Promise<SqliteConnection> {
        const raw = await base.open(name);
        return {
          execute: (sql, params) => raw.execute(sql, params),
          query: <T extends Record<string, unknown>>(
            sql: string,
            params?: readonly SqliteValue[],
          ) => raw.query<T>(sql, params),
          close: () => {
            raw.close();
            throw new Error('close failed');
          },
        };
      },
      deleteDatabase: (name) => base.deleteDatabase(name),
    };
    const backend = new SqliteStorageBackend({ driver });
    const db = await backend.open('close-failure');
    db.close();
    await expect(backend.deleteDatabase('close-failure')).resolves.toBeUndefined();
  });

  it('scopes transactions to declared stores and invalidates the port after settlement', async () => {
    const backend = new SqliteStorageBackend({ driver: new FakeSqliteDriver() });
    const db = await backend.open('transaction-port');
    try {
      await db.transaction('outbox', 'readwrite', (tx) =>
        tx.put('outbox', { opId: 'keep' }),
      );
      const forbidden = await db
        .transaction('meta', 'readwrite', (tx) => tx.clear('outbox'))
        .catch((caught: unknown) => caught);
      expect(forbidden).toBeInstanceOf(UserDataError);
      expect((forbidden as UserDataError).code).toBe('INVALID_INPUT');
      expect(
        await db.transaction('outbox', 'readonly', (tx) => tx.get('outbox', 'keep')),
      ).toEqual({ opId: 'keep' });

      let saved!: StorageTransaction;
      await db.transaction('meta', 'readwrite', (tx) => {
        saved = tx;
        return tx.put('meta', { key: 'first', value: 1 });
      });
      const late = await saved
        .put('meta', { key: 'late', value: 2 })
        .catch((caught: unknown) => caught);
      expect(late).toBeInstanceOf(UserDataError);
      expect((late as UserDataError).code).toBe('INVALID_INPUT');
      expect(
        await db.transaction('meta', 'readonly', (tx) => tx.get('meta', 'late')),
      ).toBeUndefined();
    } finally {
      db.close();
    }
  });

  it('keeps the original error when rollback and close both fail', async () => {
    const base = new FakeSqliteDriver();
    let failRollback = false;
    const driver: SqliteDriver = {
      async open(name: string): Promise<SqliteConnection> {
        const raw = await base.open(name);
        return {
          execute: async (sql, params) => {
            if (failRollback && sql === 'ROLLBACK') {
              throw new Error('rollback failed');
            }
            await raw.execute(sql, params);
          },
          query: <T extends Record<string, unknown>>(
            sql: string,
            params?: readonly SqliteValue[],
          ) => raw.query<T>(sql, params),
          close: () => {
            throw new Error('close failed');
          },
        };
      },
      deleteDatabase: (name) => base.deleteDatabase(name),
    };
    const backend = new SqliteStorageBackend({ driver });
    const db = await backend.open('rollback-close-failure');
    failRollback = true;
    const error = await db
      .transaction('meta', 'readwrite', async (tx) => {
        await tx.put('meta', { key: 'rolled-back', value: 1 });
        throw new DOMException('quota exceeded', 'QuotaExceededError');
      })
      .catch((caught: unknown) => caught);
    expect(error).toBeInstanceOf(UserDataError);
    expect((error as UserDataError).code).toBe('QUOTA_EXCEEDED');
    expect(
      (error as UserDataError & { rollbackError?: unknown }).rollbackError,
    ).toBeInstanceOf(Error);
    expect(
      (error as UserDataError & { closeError?: unknown }).closeError,
    ).toBeInstanceOf(Error);
    const closed = await db
      .transaction('meta', 'readonly', (tx) => tx.getAll('meta'))
      .catch((caught: unknown) => caught);
    expect(closed).toBeInstanceOf(UserDataError);
    expect((closed as UserDataError).code).toBe('INVALID_INPUT');
  });

  it('records rollback failures for primitive and non-extensible errors', async () => {
    const thrownValues: unknown[] = [
      'primitive failure',
      Object.freeze(new Error('frozen error')),
      Object.freeze(new UserDataError('PROFILE_NOT_FOUND', 'frozen user data error')),
    ];
    for (const [index, thrown] of thrownValues.entries()) {
      const driver = new FakeSqliteDriver({
        failExecute: (sql) =>
          sql === 'ROLLBACK' ? new Error('disk I/O error') : undefined,
      });
      const backend = new SqliteStorageBackend({ driver });
      const db = await backend.open(`rollback-unwritable-${index}`);
      const error = await db
        .transaction('meta', 'readwrite', () => {
          throw thrown;
        })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(Error);
      expect((error as Error & { cause?: unknown }).cause).toBe(thrown);
      expect(
        (error as Error & { rollbackError?: unknown }).rollbackError,
      ).toBeInstanceOf(Error);
      if (thrown instanceof UserDataError) {
        expect((error as UserDataError).code).toBe(thrown.code);
      }
      await expect(
        backend.deleteDatabase(`rollback-unwritable-${index}`),
      ).resolves.toBeUndefined();
    }
  });

  it('closes the connection when rollback fails and keeps the original error', async () => {
    let failRollback = false;
    const driver = new FakeSqliteDriver({
      failExecute: (sql) => {
        if (failRollback && sql === 'ROLLBACK') {
          return new Error('disk I/O error');
        }
        return undefined;
      },
    });
    const backend = new SqliteStorageBackend({ driver });
    const db = await backend.open('rollback-failure');
    try {
      failRollback = true;
      const error = await db
        .transaction('meta', 'readwrite', async (tx) => {
          await tx.put('meta', { key: 'rolled-back', value: 1 });
          throw new DOMException('quota exceeded', 'QuotaExceededError');
        })
        .catch((caught: unknown) => caught);
      expect(error).toBeInstanceOf(UserDataError);
      expect((error as UserDataError).code).toBe('QUOTA_EXCEEDED');
      expect(
        (error as UserDataError & { rollbackError?: unknown }).rollbackError,
      ).toBeInstanceOf(Error);
      const closed = await db
        .transaction('meta', 'readonly', (tx) => tx.getAll('meta'))
        .catch((caught: unknown) => caught);
      expect(closed).toBeInstanceOf(UserDataError);
      expect((closed as UserDataError).code).toBe('INVALID_INPUT');
      await expect(
        backend.deleteDatabase('rollback-failure'),
      ).resolves.toBeUndefined();
    } finally {
      db.close();
    }
  });
});
