import type { Emitter } from '../events/emitter.ts';
import type { AppEvents } from './app-events.ts';
import type { Capabilities, PlatformDescriptor, PlatformId } from '../types.ts';
import type { Logger } from '../logging/logger.ts';
import type { AppConfig } from '../config/config.ts';
import type { StorageAdapter } from '../storage/storage.ts';
import type { ServiceContainer } from '../services/services.ts';

/**
 * Контракт модуля.
 *
 * Каждый модуль — отдельная папка со своим манифестом и точкой входа.
 * Модуль не импортирует другие модули напрямую: зависимости объявляются
 * в manifest.requires, а общение идёт через события и сервисы контекста.
 */
export interface ModuleManifest {
  /** Уникальный идентификатор, kebab-case: "player", "catalog", "settings". */
  id: string;
  name: string;
  version: string;
  /** На каких платформах модуль активен. "all" — на всех. */
  platforms: PlatformId[] | 'all';
  /** Идентификаторы модулей, которые должны стартовать раньше. */
  requires?: string[];
  description?: string;
}

/** Общий контекст, который ядро выдаёт каждому модулю при старте. */
export interface ModuleContext {
  platform: PlatformDescriptor;
  capabilities: Capabilities;
  events: Emitter<AppEvents>;
  log: Logger;
  config: AppConfig;
  storage: StorageAdapter;
  services: ServiceContainer;
}

export interface AppModule {
  manifest: ModuleManifest;
  /** Вызывается один раз при старте приложения. */
  start(context: ModuleContext): void | Promise<void>;
  /** Вызывается при остановке приложения — освобождение ресурсов. */
  stop?(): void | Promise<void>;
}
