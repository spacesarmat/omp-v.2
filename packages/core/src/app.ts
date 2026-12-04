import { Emitter } from './events/emitter.ts';
import { createLogger } from './logging/logger.ts';
import { createConfig } from './config/config.ts';
import { createMemoryStorage } from './storage/storage.ts';
import { createServiceContainer } from './services/services.ts';
import { ModuleRegistry } from './modules/registry.ts';
import { detectPlatform } from './platform/detect.ts';
import { detectCapabilities } from './platform/capabilities.ts';
import { sequence } from './async/sequence.ts';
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
  /**
   * Enrolls a shutdown participant. The task runs inside stop() after module
   * cleanup, in the order opposite to enrollment, and a failure joins the same
   * list app:stopped reports, so a non-module owner of resources is not invisible
   * to the application-wide shutdown result. Returns a function that drops the
   * task again.
   */
  onShutdown(name: string, task: () => void | Promise<void>): () => void;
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
  // Single source of the refusal reason, so the check at the synchronous call
  // and the check inside the queued transition cannot drift apart.
  const restartRefusal = (): string | null =>
    unreleasedModules.length === 0
      ? null
      : '[omp:app] restart refused: modules still own resources ' +
        'from the previous stop: ' +
        unreleasedModules.join(', ');
  // Shutdown participants enrolled by name: an extension that acquired resources
  // in setup() hands its release task to core, so stop() owns it and reports a
  // failure the same way it reports a module whose cleanup failed.
  const shutdownTasks: { name: string; task: () => void | Promise<void> }[] = [];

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
      const blockedAtCall = restartRefusal();
      if (blockedAtCall !== null) {
        // Restart on this instance is refused instead of attempted: those
        // modules were never released, so starting them again would let them
        // claim their resources a second time. Recovery is a deliberate step
        // outside this contract - a fresh createApp, or an explicit release the
        // host performs for those ids - never a silent second start.
        log.error('restart refused: previous stop left modules unreleased', {
          modules: unreleasedModules,
        });
        return Promise.reject(new Error(blockedAtCall));
      }
      if (running) return Promise.resolve(EMPTY_REPORT);
      running = true;
      const id = ++transitionId;

      const task = lifecycle.then(() => {
        // The same prerequisite, re-checked where it actually counts: a stop
        // queued before this start may only report its failed cleanup later,
        // so the check above could not have seen it. Refusing here keeps the
        // queued transition from reaching startAll with modules still holding
        // their resources - it also runs before registerAll, so nothing partial
        // is registered on the way out.
        const blockedInQueue = restartRefusal();
        if (blockedInQueue !== null) {
          log.error('queued restart refused: stop failed while the start waited', {
            modules: unreleasedModules,
          });
          throw new Error(blockedInQueue);
        }
        // Registration is part of the queued transition, not the synchronous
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
          // Participants enrolled for shutdown run after module cleanup, in the
          // order opposite to enrollment: whoever acquired resources later
          // releases them first. A failure joins the same list, so the outcome
          // core reports covers the whole application instead of only modules.
          const enrolled = shutdownTasks.slice().reverse();
          const taskFailures: string[] = [];
          // Enrolled once per acquired resource: the list drains here, a host
          // that starts again re-enrolls through its own setup path.
          shutdownTasks.length = 0;
          return sequence(
            enrolled,
            (entry) =>
              Promise.resolve()
                .then(() => entry.task())
                .then(
                  () => undefined,
                  (error) => {
                    taskFailures.push(entry.name);
                    log.warn('shutdown task cleanup failed', {
                      task: entry.name,
                      reason: error instanceof Error ? error.message : String(error),
                    });
                  },
                ),
          ).then(() => {
            const incomplete = failedIds.concat(taskFailures);
            unreleasedModules = incomplete;
            if (failedIds.length > 0) {
              // Shutdown is not clean: these modules may still own resources.
              log.warn('module cleanup failed', { modules: failedIds });
            }
            events.emit('app:stopped', {
              reason: reason ? reason : 'manual',
              failed: incomplete,
            });
          });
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

    onShutdown(name: string, task: () => void | Promise<void>): () => void {
      const entry = { name, task };
      shutdownTasks.push(entry);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        const at = shutdownTasks.indexOf(entry);
        if (at >= 0) shutdownTasks.splice(at, 1);
      };
    },
  };

  return app;
}
