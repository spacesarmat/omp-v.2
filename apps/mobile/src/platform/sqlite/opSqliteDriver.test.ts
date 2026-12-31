import { beforeEach, describe, expect, it, vi } from 'vitest';

interface FakeHandle {
  calls: Array<{ method: string; sql?: string; params?: unknown }>;
  rows: Array<Record<string, unknown>>;
  closed: boolean;
  deleted: boolean;
  failingDelete: boolean;
  execute: (sql: string, params?: unknown[]) => Promise<{ rows: Array<Record<string, unknown>> }>;
  close: () => void;
  delete: () => void;
}

const fake = vi.hoisted(() => {
  const handles = new Map<string, FakeHandle>();
  const opens: Array<{ name: string; location?: string }> = [];

  const open = (options: { name: string; location?: string }): FakeHandle => {
    opens.push(options);
    const handle: FakeHandle = {
      calls: [],
      rows: [],
      closed: false,
      deleted: false,
      failingDelete: false,
      execute: (sql: string, params?: unknown[]) => {
        handle.calls.push({ method: 'execute', sql, params });
        return Promise.resolve({ rows: handle.rows });
      },
      close: () => {
        handle.calls.push({ method: 'close' });
        handle.closed = true;
      },
      delete: () => {
        handle.calls.push({ method: 'delete' });
        if (handle.failingDelete) throw new Error('delete failed');
        handle.deleted = true;
      },
    };
    handles.set(options.name, handle);
    return handle;
  };

  return { handles, opens, open };
});

vi.mock('@op-engineering/op-sqlite', () => ({ open: fake.open }));

import { createOpSqliteDriver, type OpSqliteHandle } from './opSqliteDriver';

describe('createOpSqliteDriver', () => {
  beforeEach(() => {
    fake.handles.clear();
    fake.opens.length = 0;
  });

  it('opens the named database and forwards execute without a result', async () => {
    const driver = createOpSqliteDriver();
    const connection = await driver.open('omp-userdata-acc1');

    expect(fake.opens).toEqual([{ name: 'omp-userdata-acc1' }]);
    await expect(connection.execute('PRAGMA busy_timeout = 5000')).resolves.toBeUndefined();

    const handle = fake.handles.get('omp-userdata-acc1');
    expect(handle?.calls[0]).toEqual({
      method: 'execute',
      sql: 'PRAGMA busy_timeout = 5000',
      params: undefined,
    });
  });

  it('forwards query params and returns the result rows', async () => {
    const driver = createOpSqliteDriver();
    const connection = await driver.open('omp-userdata-acc2');
    const rows = [{ user_version: 3 }, { user_version: 2 }];
    const handle = fake.handles.get('omp-userdata-acc2');
    if (handle !== undefined) handle.rows = rows;

    const result = await connection.query('SELECT "data" FROM progress WHERE id = ?', [
      'p1',
      550,
      null,
    ]);

    expect(result).toEqual(rows);
    expect(handle?.calls[0]).toEqual({
      method: 'execute',
      sql: 'SELECT "data" FROM progress WHERE id = ?',
      params: ['p1', 550, null],
    });
  });

  it('close() closes the native handle', async () => {
    const driver = createOpSqliteDriver();
    const connection = await driver.open('omp-userdata-close');
    connection.close();
    expect(fake.handles.get('omp-userdata-close')?.closed).toBe(true);
  });

  it('deleteDatabase closes then deletes the database file', async () => {
    const driver = createOpSqliteDriver();
    await driver.deleteDatabase('omp-userdata-acc3');

    const handle = fake.handles.get('omp-userdata-acc3');
    expect(handle?.calls.map((call) => call.method)).toEqual(['close', 'delete']);
    expect(handle?.closed).toBe(true);
    expect(handle?.deleted).toBe(true);
  });

  it('propagates a delete failure after closing', async () => {
    const driver = createOpSqliteDriver({
      open: (options) => {
        const handle = fake.open(options);
        handle.failingDelete = true;
        return handle as unknown as OpSqliteHandle;
      },
    });
    await expect(driver.deleteDatabase('omp-userdata-fail')).rejects.toThrow('delete failed');
    const handle = fake.handles.get('omp-userdata-fail');
    expect(handle?.closed).toBe(true);
    expect(handle?.deleted).toBe(false);
  });

  it('uses an injected open function', async () => {
    const opens: Array<{ name: string }> = [];
    const driver = createOpSqliteDriver({
      open: (options) => {
        opens.push({ name: options.name });
        return {
          execute: () => Promise.resolve({ rows: [] }),
          close: () => undefined,
          delete: () => undefined,
        } as unknown as OpSqliteHandle;
      },
    });

    await driver.open('injected-db');
    expect(opens).toEqual([{ name: 'injected-db' }]);
  });
});
