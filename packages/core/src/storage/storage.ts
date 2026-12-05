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
  const data: Record<string, string> = {};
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
      backing.setItem(fullKey(key), JSON.stringify(value));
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
        if (key) backing.removeItem(fullKey(key));
      }
    },
  };
}
