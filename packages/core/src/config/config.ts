/** Конфигурация приложения: плоский словарь, который собирается слоями. */
export type AppConfig = Record<string, unknown>;

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
  if (typeof value !== 'object' || value === null) return false;
  const proto = Object.getPrototypeOf(value);
  return proto === Object.prototype || proto === null;
};

/**
 * Создаёт конфиг из набора слоёв: значения из последних слоёв перекрывают
 * предыдущие. Вложенные объекты сливаются рекурсивно, массивы заменяются
 * целиком. Исходные объекты не мутируются.
 */
export function createConfig(...layers: (AppConfig | undefined)[]): AppConfig {
  const result: AppConfig = {};
  for (const layer of layers) {
    if (!layer) continue;
    mergeInto(result, layer);
  }
  return result;
}

function mergeInto(target: AppConfig, source: AppConfig): void {
  const keys = Object.keys(source);
  for (const key of keys) {
    const value = source[key];
    const current = target[key];
    if (isPlainObject(value) && isPlainObject(current)) {
      mergeInto(current, value);
    } else if (isPlainObject(value)) {
      const copy: AppConfig = {};
      mergeInto(copy, value);
      target[key] = copy;
    } else {
      target[key] = value;
    }
  }
}

/** Чтение значения по пути "player.buffer.maxSeconds". */
export function getConfigValue<T>(config: AppConfig, path: string, fallback: T): T {
  const parts = path.split('.');
  let node: unknown = config;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i];
    if (!part) return fallback;
    if (typeof node !== 'object' || node === null) return fallback;
    node = (node as Record<string, unknown>)[part];
  }
  return node === undefined ? fallback : (node as T);
}
