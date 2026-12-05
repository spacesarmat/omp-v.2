/**
 * Публичный API ядра @omp/core.
 *
 * Платформенные пакеты и приложения импортируют только отсюда — внутренняя
 * раскладка файлов остаётся деталью реализации.
 */
export type {
  Capabilities,
  FormFactor,
  InputMethod,
  LogLevel,
  PlatformDescriptor,
  PlatformEnv,
  PlatformId,
} from './types.ts';

export { detectPlatform } from './platform/detect.ts';
export { detectCapabilities } from './platform/capabilities.ts';

export { Emitter } from './events/emitter.ts';
export type { EventMap, Listener, Unsubscribe } from './events/emitter.ts';

export { createLogger, consoleSink } from './logging/logger.ts';
export type { Logger, LoggerFactory, LoggerOptions, LogRecord, LogSink } from './logging/logger.ts';

export { createConfig, getConfigValue } from './config/config.ts';
export type { AppConfig } from './config/config.ts';

export { createMemoryStorage, createMemoryKeyValue, createJsonStorage } from './storage/storage.ts';
export type { KeyValueStore, StorageAdapter } from './storage/storage.ts';

export { createServiceContainer } from './services/services.ts';
export type { ServiceContainer } from './services/services.ts';

export { ModuleRegistry } from './modules/registry.ts';
export type { ModuleStartReport } from './modules/registry.ts';
export type { AppModule, ModuleContext, ModuleManifest } from './modules/module.ts';
export type { AppEvents } from './modules/app-events.ts';

export { createApp } from './app.ts';
export type { App, CreateAppOptions } from './app.ts';

export { registerExtension, listExtensions, startExtensions } from './extensions/extensions.ts';
export type { Extension, ExtensionManifest, ExtensionStartReport } from './extensions/extensions.ts';
