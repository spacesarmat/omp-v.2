import { createJsonStorage, createMemoryKeyValue } from '@omp/core';
import type { KeyValueStore, StorageAdapter } from '@omp/core';

/**
 * localStorage может быть недоступен (приватный режим, квоты, старые прошивки).
 * В этом случае молча уходим в память, чтобы приложение не падало.
 */
export function createWebStorage(target: Window): StorageAdapter {
  let backing: KeyValueStore;
  try {
    const ls = target.localStorage;
    // Проверка на запись: в некоторых прошивках localStorage есть, но бросает.
    const probe = '__omp_probe__';
    ls.setItem(probe, '1');
    ls.removeItem(probe);
    backing = ls;
  } catch (error) {
    console.warn('[omp:storage] localStorage недоступен, используется память', error);
    backing = createMemoryKeyValue();
  }
  return createJsonStorage(backing);
}
