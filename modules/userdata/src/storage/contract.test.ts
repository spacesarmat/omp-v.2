import { describeStorageContract } from './contract.testutil.js';
import { FakeSqliteDriver } from './fakeSqliteDriver.testutil.js';
import { SqliteStorageBackend } from './sqliteBackend.js';

describeStorageContract(
  'SQLite',
  () => new SqliteStorageBackend({ driver: new FakeSqliteDriver() }),
);
