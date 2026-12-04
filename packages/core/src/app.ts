import { Emitter } from './events/emitter.ts';
import { createLogger } from './logging/logger.ts';
import { createConfig } from './config/config.ts';
import { createMemoryStorage } from './storage/storage.ts';
import { createServiceContainer } from './services/services.ts';
import { ModuleRegistry } from './modules/registry.ts';
import { detectPlatform } from './platform/detect.ts';
import { detectCapabilities } from './platform/capabilities.ts';
import type { AppEvents } from './modules/app-events.ts';
import type { AppModule, ModuleContext } from './modules/module.ts';
import type { ModuleStartReport } from './modules/registry.ts';
import type { AppConfig } from './config/config.ts';
import type { LoggerFactory, LogSink } from './logging/logger.ts';
import type { ServiceContainer } from './services/services.ts';
import type { StorageAdapter } from './storage/storage.ts';
import type { Capabilities, LogLevel, PlatformDescriptor, PlatformEnv } from './types.ts';

export interface CreateAppOptions {
  /** Окружение для автоопределения платформы (браузер/ТВ). */
  env?: PlatformEnv;
  /** Явное описание платформы — обязательно для нативных приложений (Android). */
  platform?: PlatformDescriptor;
  capabilities?: Capabilities;
  /** Конфиг по умолчанию, затем прикладные слои. */
  defaults?: AppConfig;
  config?: AppConfig;
  storage?: StorageAdapter;
  level?: LogLevel;
  sink?: LogSink;
  scope?: string;
}

export interface App {
  readonly platform: PlatformDescriptor;
  readonly capabilities: Capabilities;
  readonly config: AppConfig;
  readonly log: LoggerFactory;
  readonly events: Emitter<AppEvents>;
  readonly storage: StorageAdapter;
  readonly services: ServiceContainer;
  readonly modules: ModuleRegistry;
  start(initial?: AppModule[]): Promise<ModuleStartReport>;
  stop(reason?: string): Promise<void>;
  isRunning(): boolean;
}

const EMPTY_REPORT: ModuleStartReport = { started: [], skipped: [], failed: [] };

/**
 * Точка сборки приложения: платформа + конфиг + лог + события + модули.
 * Один и тот же createApp используется всеми платформами; отличается только
 * источник platform (UA в браузере, константа в Android).
 *
 * Возвращает промисы, а не async-функции: см. packages/core/src/async/sequence.ts.
 */
export function createApp(options: CreateAppOptions): App {
  const opts = options;
  const env: PlatformEnv = opts.env ? opts.env : { userAgent: '' };
  const platform = opts.platform ? opts.platform : detectPlatform(env);
  const capabilities = opts.capabilities ? opts.capabilities : detectCapabilities(platform);
  const config = createConfig(opts.defaults, opts.config);
  const log = createLogger({
    scope: opts.scope ? opts.scope : 'app',
    level: opts.level ? opts.level : 'info',
    sink: opts.sink,
  });
  const events = new Emitter<AppEvents>();
  const storage = opts.storage ? opts.storage : createMemoryStorage();
  const services = createServiceContainer();
  const modules = new ModuleRegistry();

  let running = false;
  // Lifecycle transitions run through one promise queue: a stop never cleans
  // up a module while its startup is still in flight, and a later start cannot
  // overlap a pending stop. Events land in call order (ready/failed before
  // stopped), so callers can rely on shutdown-before-retry.
  let lifecycle: Promise<void> = Promise.resolve();
  // Identifies the latest lifecycle transition: an older start's rejection
  // handler must not reset the running flag that belongs to a newer cycle.
  let transitionId = 0;
  // Ids of the modules whose stop() failed in the most recent shutdown. The
  // outcome is kept after stop() resolves, so the instance still knows its own
  // release was incomplete rather than discovering it only inside an event.
  let unreleasedModules: string[] = [];

  const contextFor = (module: AppModule): ModuleContext => ({
    platform,
    capabilities,
    config,
    storage,
    services,
    events,
    log: log.child(module.manifest.id),
  });

  const app: App = {
    platform,
    capabilities,
    config,
    log,
    events,
    storage,
    services,
    modules,

    start(initial?: AppModule[]): Promise<ModuleStartReport> {
      if (unreleasedModules.length > 0) {
        // Restart on this instance is refused instead of attempted: those
        // modules were never released, so starting them again would let them
        // claim their resources a second time. Recovery is a deliberate step
        // outside this contract - a fresh createApp, or an explicit release the
        // host performs for those ids - never a silent second start.
        log.error('restart refused: previous stop left modules unreleased', {
          modules: unreleasedModules,
        });
        return Promise.reject(
          new Error(
            '[omp:app] restart refused: modules still own resources ' +
              'from the previous stop: ' +
              unreleasedModules.join(', '),
          ),
        );
      }
      if (running) return Promise.resolve(EMPTY_REPORT);
      running = true;
      const id = ++transitionId;

      const task = lifecycle.then(() => {
        // Registration is part of the queued transition, not the synchronous
        // call: start([A]) -> stop() -> start([B]) used to register B while the
        // queued stopAll for A was still pending, letting startAll start B after
        // cleanup was already scheduled (B never cleaned up). registerAll +
        // startAll now form one atomic transition.
        if (initial) modules.registerAll(initial);
        return modules.startAll(platform.id, contextFor).then(
          (report) => {
            log.info('started', {
              platform: platform.id,
              modules: report.started.length,
              failed: report.failed.length,
            });
            // 'app:ready' only after a clean startup: a failed required module
            // means the foundation is broken, hosts must see 'app:failed' instead
            // and render a startup error (never the ready path).
            if (report.failed.length === 0) {
              events.emit('app:ready', { platform });
            } else {
              const ids = report.failed.map((entry) => entry.id);
              events.emit('app:failed', { platform, modules: ids });
            }
            return report;
          },
        );
      });
      lifecycle = task.then(
        () => undefined,
        () => undefined,
      );
      return task.then(
        (report) => report,
        (error) => {
          // Only the newest transition may clear the flag: a rejection from an
          // older queued start must not clobber a newer cycle's running state.
          if (transitionId === id) running = false;
          throw error;
        },
      );
    },

    stop(reason?: string): Promise<void> {
      if (!running) {
        // Join the pending shutdown instead of resolving early: the first stop
        // may still be draining module cleanup, and a caller must observe it
        // before assuming resources were released.
        return lifecycle;
      }
      running = false;
      const task = lifecycle.then(() =>
        modules.stopAll().then((failedIds) => {
          unreleasedModules = failedIds.slice();
          if (failedIds.length > 0) {
            // Shutdown is not clean: these modules may still own resources.
            log.warn('module cleanup failed', { modules: failedIds });
          }
          events.emit('app:stopped', { reason: reason ? reason : 'manual', failed: failedIds });
        }),
      );
      lifecycle = task.then(
        () => undefined,
        () => undefined,
      );
      return task;
    },

    isRunning(): boolean {
      return running;
    },
  };

  return app;
}
