import { IDBFactory } from 'fake-indexeddb';
import { describe, expect, it } from 'vitest';
import { UserDataError } from '../errors.js';
import { describeStorageContract } from './contract.testutil.js';
import { IdbStorageBackend } from './idbBackend.js';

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
});
