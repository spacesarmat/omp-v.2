/**
 * CSPRNG source backed by SQLite `randomblob` (WP4).
 *
 * Hermes/React Native has no WebCrypto global. SQLite's PRNG is seeded from
 * the VFS xRandomness bytes (OS entropy), and op-sqlite exposes a synchronous
 * `executeSync`, so a private in-memory connection can fill a Uint8Array on
 * the JS thread. Fail-closed: any open/SQL/format failure throws
 * UserDataError INVALID_INPUT - there is no Math.random fallback (ADR-030
 * D4.1/F3).
 */

import { open as openOpSqlite, type DB } from '@op-engineering/op-sqlite';
import { UserDataError, type UuidRandomSource } from '@omp/userdata';

/** Minimal op-sqlite handle the random source uses; injectable for tests. */
export type OpSqliteRandomHandle = Pick<DB, 'executeSync' | 'close'>;

export type OpSqliteRandomOpen = (options: {
  name: string;
}) => OpSqliteRandomHandle;

export interface SqliteRandomSource extends UuidRandomSource {
  /** Closes the private in-memory connection; later calls fail closed. */
  close(): void;
}

const IN_MEMORY = ':memory:';

export function createOpSqliteRandomSource(options: {
  open?: OpSqliteRandomOpen;
} = {}): SqliteRandomSource {
  const open = options.open ?? openOpSqlite;
  let handle: OpSqliteRandomHandle | undefined;
  let closed = false;

  function getHandle(): OpSqliteRandomHandle {
    if (closed) {
      throw new UserDataError(
        'INVALID_INPUT',
        'sqlite random source is closed',
      );
    }
    if (handle === undefined) {
      handle = open({ name: IN_MEMORY });
    }
    return handle;
  }

  function randomSource(dest: Uint8Array): void {
    if (dest.length === 0) return;
    const result = getHandle().executeSync(
      'SELECT lower(hex(randomblob(?))) AS hex',
      [dest.length],
    );
    const rows = result.rows as Array<Record<string, unknown>>;
    const hex = rows[0]?.['hex'];
    if (
      typeof hex !== 'string' ||
      hex.length !== dest.length * 2 ||
      /[^0-9a-f]/.test(hex)
    ) {
      throw new UserDataError(
        'INVALID_INPUT',
        'sqlite random source returned invalid bytes',
      );
    }
    for (let i = 0; i < dest.length; i += 1) {
      dest[i] = parseInt(hex.slice(i * 2, i * 2 + 2), 16);
    }
  }

  const source = randomSource as SqliteRandomSource;
  source.close = (): void => {
    if (closed) return;
    closed = true;
    const current = handle;
    handle = undefined;
    try {
      current?.close();
    } catch {
      // best-effort close of the private in-memory connection
    }
  };
  return source;
}
