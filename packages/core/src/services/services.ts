/**
 * Простой контейнер сервисов (service locator).
 *
 * Модули регистрируют сервисы под строковым токеном и получают чужие сервисы
 * по токену. Это единственный разрешённый способ межмодульного взаимодействия
 * помимо событий.
 */
export interface ServiceContainer {
  register<T>(token: string, value: T): void;
  get<T>(token: string): T | undefined;
  require<T>(token: string): T;
  has(token: string): boolean;
  list(): string[];
}

export function createServiceContainer(): ServiceContainer {
  const services: Map<string, unknown> = new Map();

  return {
    register<T>(token: string, value: T): void {
      if (!token) throw new Error('[omp:services] token must be a non-empty string');
      if (services.has(token)) {
        console.warn('[omp:services] overriding service "' + token + '"');
      }
      services.set(token, value);
    },
    get<T>(token: string): T | undefined {
      return services.get(token) as T | undefined;
    },
    require<T>(token: string): T {
      if (!services.has(token)) {
        throw new Error('[omp:services] service "' + token + '" is not registered');
      }
      return services.get(token) as T;
    },
    has(token: string): boolean {
      return services.has(token);
    },
    list(): string[] {
      const tokens: string[] = [];
      services.forEach((_value, token) => tokens.push(token));
      return tokens.sort();
    },
  };
}
