import { describe, expect, it, vi } from 'vitest';

// Node test env has no native op-sqlite: every test injects `open`.
vi.mock('@op-engineering/op-sqlite', () => ({ open: vi.fn() }));

import { createOpSqliteRandomSource, type OpSqliteRandomHandle } from './randomSource';

function createFakeHandle(hex: string) {
  const calls: Array<{ sql: string; params?: unknown }> = [];
  let closed = false;
  const handle: OpSqliteRandomHandle = {
    executeSync: ((sql: string, params?: unknown[]) => {
      calls.push({ sql, params });
      return { rows: [{ hex }] };
    }) as unknown as OpSqliteRandomHandle['executeSync'],
    close: () => {
      closed = true;
    },
  };
  return { handle, calls, isClosed: () => closed };
}

describe('createOpSqliteRandomSource', () => {
  it('fills the buffer from SQLite randomblob in an in-memory database', () => {
    const fake = createFakeHandle('00112233');
    const opens: string[] = [];
    const source = createOpSqliteRandomSource({
      open: (options) => {
        opens.push(options.name);
        return fake.handle;
      },
    });

    const dest = new Uint8Array(4);
    source(dest);
    expect(Array.from(dest)).toEqual([0x00, 0x11, 0x22, 0x33]);
    expect(opens).toEqual([':memory:']);
    expect(fake.calls[0]?.params).toEqual([4]);
    expect(fake.calls[0]?.sql).toContain('randomblob');

    // Repeated draws reuse the same private connection.
    source(new Uint8Array(4));
    expect(opens).toEqual([':memory:']);
    source.close();
    expect(fake.isClosed()).toBe(true);
  });

  it('fails closed on invalid SQLite output', () => {
    const fake = createFakeHandle('zzzz');
    const source = createOpSqliteRandomSource({ open: () => fake.handle });
    expect(() => source(new Uint8Array(2))).toThrow(/invalid bytes/);
  });

  it('fails closed after close()', () => {
    const fake = createFakeHandle('aabb');
    const source = createOpSqliteRandomSource({ open: () => fake.handle });
    source(new Uint8Array(2));
    source.close();
    expect(() => source(new Uint8Array(2))).toThrow(/closed/);
  });
});
