import { describe, expect, it } from 'vitest';
import { UserDataError } from '../errors.js';
import {
  DB_SCHEMA_VERSION,
  USER_DATA_STORES,
  type StoreSpec,
} from '../schema.js';
import { FakeSqliteDriver } from './fakeSqliteDriver.testutil.js';
import { SqliteStorageBackend } from './sqliteBackend.js';
import { LATEST_SQLITE_SCHEMA_VERSION } from './sqliteMigrations.js';
import {
  SQLITE_TABLES,
  quoteSqliteIdentifier,
  sqliteCreateIndexSql,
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
});
