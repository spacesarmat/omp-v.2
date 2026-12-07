/**
 * Абстракция хранилища.
 *
 * Ядро не знает, где лежат данные: localStorage на webOS/Tizen, SharedPreferences
 * на Android, память в тестах. Платформенные пакеты предоставляют реализацию.
 */
export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
  key(index: number): string | null;
  readonly length: number;
}

export interface StorageAdapter {
  get<T>(key: string): T | null;
  set<T>(key: string, value: T): void;
  remove(key: string): void;
  keys(): string[];
  clear(): void;
}

const PREFIX = 'omp:';

/** Хранилище в памяти — для тестов, SSR и устройств без localStorage. */
export function createMemoryStorage(): StorageAdapter {
  return createJsonStorage(createMemoryKeyValue());
}

/** KeyValueStore в памяти (реализует интерфейс, совместимый с localStorage). */
export function createMemoryKeyValue(): KeyValueStore {
  // Null-prototype map: keys like '__proto__' or 'constructor' must be
  // ordinary entries. On a plain object the assignment hits the inherited
  // accessor instead of creating an own property, so the entry would be
  // silently lost from keys()/length while still answering as "present".
  const data: Record<string, string> = Object.create(null);
  return {
    getItem: (key) => (Object.prototype.hasOwnProperty.call(data, key) ? data[key] : null),
    setItem: (key, value) => {
      data[key] = value;
    },
    removeItem: (key) => {
      delete data[key];
    },
    key: (index) => {
      const keys = Object.keys(data);
      return index >= 0 && index < keys.length ? keys[index] : null;
    },
    get length() {
      return Object.keys(data).length;
    },
  };
}

/**
 * JSON-обёртка над KeyValueStore. Все ключи приложения живут под префиксом "omp:",
 * чтобы не конфликтовать с данными платформы.
 */
export function createJsonStorage(backing: KeyValueStore, prefix?: string): StorageAdapter {
  const ns = prefix === undefined ? PREFIX : prefix;
  const fullKey = (key: string) => ns + key;

  return {
    get<T>(key: string): T | null {
      const raw = backing.getItem(fullKey(key));
      if (raw === null) return null;
      try {
        return JSON.parse(raw) as T;
      } catch (error) {
        console.warn('[omp:storage] broken JSON for key "' + key + '"', error);
        return null;
      }
    },
    set<T>(key: string, value: T): void {
      // A passing probe write only proves localStorage exists, not that it
      // keeps accepting writes: quota can be exceeded later. A failing
      // write (or an unserializable value) degrades to a warning instead
      // of crashing the caller, e.g. a locale persist mid-navigation.
      try {
        backing.setItem(fullKey(key), JSON.stringify(value));
      } catch (error) {
        console.warn('[omp:storage] write failed for key "' + key + '"', error);
      }
    },
    remove(key: string): void {
      backing.removeItem(fullKey(key));
    },
    keys(): string[] {
      const result: string[] = [];
      for (let i = 0; i < backing.length; i += 1) {
        const key = backing.key(i);
        if (key && key.indexOf(ns) === 0) result.push(key.slice(ns.length));
      }
      return result.sort();
    },
    clear(): void {
      const keys = this.keys();
      for (let i = 0; i < keys.length; i += 1) {
        const key = keys[i];
        // null means "no such index", not "empty key": an empty-string key
        // (stored under the bare prefix) must still be removable here.
        if (key !== null) backing.removeItem(fullKey(key));
      }
    },
  };
}
