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
   * task again. If ready is supplied, enrollment waits for it to fulfill;
   * rejection drops the task. A restart waits for pending enrollments from
   * the stopped cycle, even when stop() has already returned.
   */
  onShutdown(name: string, task: () => void | Promise<void>, ready?: Promise<void>): () => void;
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
  // Ids whose cleanup failed: modules that threw in stop() plus the shutdown
  // participants below. Accumulated rather than replaced, so a later clean or
  // empty stop cannot erase an earlier failure and lift the restart refusal
  // that keeps an unreleased resource from being armed a second time.
  let unreleasedModules: string[] = [];
  const recordUnreleased = (ids: string[]): void => {
    // Every entry counts: a failed release must never be invisible to the
    // refusal just because the participant's name was blank. Names are
    // normalised at enrollment so an empty one can never reach this list.
    for (const id of ids) {
      if (unreleasedModules.indexOf(id) < 0) unreleasedModules.push(id);
    }
  };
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
  // failure the same way it reports a module whose cleanup failed. `active`
  // rides on the entry so a cancel that lands after the batch was copied out
  // of this queue is still honored: releaseTask re-checks it in the same step
  // that calls the task.
  const shutdownTasks: {
    name: string;
    task: () => void | Promise<void>;
    active: boolean;
  }[] = [];
  // True once the current stopped cycle has had its release pass. Enrollment
  // after that releases on arrival instead of parking a task nothing drains.
  let shutdownDrained = false;
  // True once a queued start cycle passed its prerequisite gate and committed
  // to registration: only that cycle's stop owns module cleanup. A start
  // refused at the gate leaves the flag untouched, so a stop queued behind it
  // cannot re-run stopAll over modules the previous cycle already cleaned.
  let startCycleArmed = false;
  // Releases enrolled in flight outside the current pass, so a later stop()
  // still waits for them and still reports their failure. The name rides
  // along because a start() that gives up waiting records these names as the
  // unconfirmed releases behind its refusal.
  type PendingRelease = { name: string; settled: Promise<void> };
  const lateReleases: PendingRelease[] = [];
  const pendingEnrollments: PendingRelease[] = [];
  // Names of late releases whose cleanup failed. A late failure that a stop()
  // waited for belongs to that stop's reported outcome, not only to the restart
  // refusal, so the running stop adds this list to app:stopped.failed. A new
  // cycle clears it: those names are not that cycle's history.
  const lateFailures: string[] = [];
  // One release attempt per enrolled participant, with failures recorded into
  // the caller's list instead of thrown: shutdown must reach every participant.
  // The optional cancel check is evaluated here, in the same step that calls
  // the task: a cancel posted after this promise was scheduled still prevents
  // a task that has not started. Once task() has been called nothing revokes
  // the release - its result is awaited and recorded like any other.
  const releaseTask = (
    entry: { name: string; task: () => void | Promise<void> },
    failures: string[],
    isCancelled?: () => boolean,
  ): Promise<void> =>
    Promise.resolve()
      .then(() => {
        if (isCancelled && isCancelled()) return undefined;
        return entry.task();
      })
      .then(
        () => undefined,
        (error) => {
          failures.push(entry.name);
          // String(reason) itself can throw (e.g. a null-prototype rejection
          // value), which would skip the remaining tasks of this pass. The
          // failure is already recorded above; formatting must never do that.
          let reasonText = 'unformattable reason';
          try {
            reasonText = error instanceof Error ? error.message : String(error);
          } catch (formatError) {
            // Keep the fallback above; the formatting error adds nothing.
            void formatError;
          }
          log.warn('shutdown task cleanup failed', {
            task: entry.name,
            reason: reasonText,
          });
        },
      );
  // A release pass runs to completion even when a disposer is enrolled while it
  // is in flight: whoever acquires resources during a shutdown still has to let
  // them go before this shutdown is reported. The loop is bounded so a task that
  // keeps enrolling further tasks cannot keep a shutdown open forever; what is
  // left over is recorded like any other release that did not happen.
  const MAX_DRAIN_PASSES = 4;
  const drainShutdownTasks = (failures: string[], pass: number): Promise<void> => {
    if (shutdownTasks.length === 0) {
      // Close the pass at the exact moment the queue is seen empty. Flipping
      // the flag after this promise resolves would leave a window where a late
      // enrollment is parked in a list that nothing drains again.
      shutdownDrained = true;
      return Promise.resolve();
    }
    if (pass >= MAX_DRAIN_PASSES) {
      for (const left of shutdownTasks) failures.push(left.name);
      log.warn('shutdown drain gave up, resources may still be held', {
        tasks: shutdownTasks.slice().map((entry) => entry.name),
      });
      shutdownTasks.length = 0;
      shutdownDrained = true;
      return Promise.resolve();
    }
    const batch = shutdownTasks.slice().reverse();
    shutdownTasks.length = 0;
    // The cancel check runs in the same step that calls the task, exactly like
    // the late-release path: an entry cancelled after this batch was copied
    // out of the queue is skipped instead of running a release the caller
    // already withdrew.
    return sequence(batch, (entry) =>
      releaseTask(entry, failures, () => !entry.active),
    ).then(() => drainShutdownTasks(failures, pass + 1));
  };
  // Waiting for late releases repeats while more keep arriving: a release
  // enrolled while a stop()/start() was already waiting must still finish
  // before that transition reports its outcome, and a failure it records has
  // to be visible to the prerequisite that transition re-checks. A one-shot
  // snapshot could not see them. Bounded like the drain pass - late releases
  // that keep enrolling further late releases cannot hold a transition open
  // forever. This wait serves stop(): past the bound it only stops waiting -
  // each remaining release still records its failure inside its own promise,
  // so the restart refusal keeps working. start() does not rely on this give-
  // up: its own gate (runStartCycle below) refuses instead of arming modules
  // over a release that never confirmed.
  const waitForLateReleases = (pass: number): Promise<void> => {
    if (lateReleases.length === 0) return Promise.resolve();
    if (pass >= MAX_DRAIN_PASSES) {
      log.warn('late release wait gave up, cleanup may still be in flight', {
        pending: lateReleases.length,
      });
      return Promise.resolve();
    }
    return Promise.all(lateReleases.map((entry) => entry.settled)).then(() =>
      waitForLateReleases(pass + 1),
    );
  };
  // The start gate also waits for setups from the stopped cycle that have
  // yet to enroll their disposers. Until the gate opens, those disposers
  // enroll as late releases and the next pass waits for them. The final
  // in-flight check and startAll() cannot be separated by a microtask,
  // so a release enrolled between the two cannot slip under the start, and a
  // release that never confirms cannot be armed over either. Bounded like the
  // drain pass: past the bound the remaining names are recorded as the
  // unconfirmed releases behind the refusal, and the prerequisite check below
  // refuses in this same step instead of starting.
  const runStartCycle = (
    initial: AppModule[] | undefined,
    pass: number,
  ): Promise<ModuleStartReport> => {
    const pending = shutdownDrained ? lateReleases.concat(pendingEnrollments) : lateReleases;
    if (pending.length > 0) {
      if (pass >= MAX_DRAIN_PASSES) {
        const unconfirmed = pending.map((entry) => entry.name);
        recordUnreleased(unconfirmed);
        log.warn('late releases still in flight past the drain bound, start refused', {
          releases: unconfirmed,
        });
        // Fall through: restartRefusal() below now sees these names and
        // refuses in this same synchronous step.
      } else {
        return Promise.all(pending.map((entry) => entry.settled)).then(() =>
          runStartCycle(initial, pass + 1),
        );
      }
    }
    // The same prerequisite, re-checked where it actually counts: a stop
    // queued before this start may only report its failed cleanup later,
    // so the check above could not have seen it. Refusing here keeps the
    // queued transition from reaching startAll with modules still holding
    // their resources - it also runs before registerAll, so nothing partial
    // is registered on the way out.
    const blockedInQueue = restartRefusal();
    if (blockedInQueue !== null) {
      log.error('queued restart refused: stop failed while the start waited', {
        modules: unreleasedModules.slice(),
      });
      throw new Error(blockedInQueue);
    }
    // Graph pre-validation runs before this cycle touches any state: a batch
    // whose dependencies cannot resolve is refused here, with the registry,
    // the drained marker and the arming untouched. The bad graph never
    // enters the registry, so a rejected batch cannot outlive this cycle -
    // no duplicate-id trap when the host retries the same ids, no poisoned
    // registry rejecting every later clean batch, and no armed cleanup pass
    // over modules that were never started. The check reuses resolveOrder's
    // traversal over the combined view (registered + candidate); duplicate
    // ids stay registerAll's job, one rule in one place.
    if (initial) modules.validateBatch(platform.id, initial);
    // Registration is part of the queued transition, not the synchronous
    // call: start([A]) -> stop() -> start([B]) used to register B while the
    // queued stopAll for A was still pending, letting startAll start B after
    // cleanup was already scheduled (B never cleaned up). registerAll +
    // startAll now form one atomic transition.
    //
    // A new cycle may enroll participants again, so the marker that a release
    // pass already happened belongs to the cycle behind us - and so do any
    // late failures it left behind, which are not this cycle's outcome.
    shutdownDrained = false;
    lateFailures.length = 0;
    if (initial) modules.registerAll(initial);
    // The cycle committed: registration took (or there was none to take), so
    // from here on this cycle's stop owns module cleanup. Arming after
    // registerAll keeps a batch rejected for a duplicate id from arming a
    // cleanup pass over modules an earlier cycle already released.
    startCycleArmed = true;
    return modules.startAll(platform.id, contextFor).then((report) => {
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
    });
  };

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
          modules: unreleasedModules.slice(),
        });
        return Promise.reject(new Error(blockedAtCall));
      }
      if (running) return Promise.resolve(EMPTY_REPORT);
      running = true;
      const id = ++transitionId;

      // The queued transition runs through the start gate: it waits for every
      // late release still in flight - including ones enrolled while the wait
      // was running - and takes the prerequisite decision in the same
      // synchronous step as startAll, so nothing in flight can slip under the
      // start. See runStartCycle above.
      const task = lifecycle.then(() => runStartCycle(initial, 0));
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
        // before assuming resources were released. This cleanup is itself a
        // queued lifecycle transition, so a start() that arrives next lines up
        // behind it: its in-queue prerequisite check then sees either a
        // completed release or the failure that release recorded.
        //
        // A participant enrolled after that pass - by a setup() that resolved
        // late, or by a start() whose transition rejected after enrolling it -
        // still gets released here. It happened after this cycle's app:stopped,
        // so its failure is recorded and logged rather than reported a second
        // time: the exit hook that reads app:stopped consumes it once.
        const task = lifecycle
          .then(() => {
            const failures: string[] = [];
            return drainShutdownTasks(failures, 0).then(() => {
              if (failures.length === 0) return undefined;
              recordUnreleased(failures);
              log.warn('shutdown cleanup failed after this cycle stopped', {
                tasks: failures.slice(),
              });
              return undefined;
            });
          })
          .then(() => waitForLateReleases(0))
          .then(() => undefined);
        lifecycle = task.then(
          () => undefined,
          () => undefined,
        );
        return task;
      }
      running = false;
      const task = lifecycle.then(() => {
        // Only a cycle that armed its modules owns cleanup here. A start
        // refused at the gate - or rejected by its own registration - began
        // nothing, and the previous cycle's modules were already cleaned when
        // that cycle stopped; stopAll does not unregister, so running it again
        // would call stop() on modules that already released (or tried to).
        // Such a stop still joins the drain and waits for late releases, like
        // the !running branch above, and still records what it finds there,
        // but it has no cycle outcome of its own: no module cleanup, and no
        // second app:stopped - the exit hook consumes the failed cycle's event
        // once, and a clean event here would contradict the recorded refusal.
        if (!startCycleArmed) {
          const failures: string[] = [];
          return drainShutdownTasks(failures, 0)
            .then(() => waitForLateReleases(0))
            .then(() => {
              if (failures.length > 0) {
                log.warn('shutdown cleanup failed after this cycle stopped', {
                  tasks: failures.slice(),
                });
              }
              return failures;
            });
        }
        startCycleArmed = false;
        return modules.stopAll(platform.id).then((failedIds) => {
          // Participants enrolled for shutdown run after module cleanup, in the
          // order opposite to enrollment: whoever acquired resources later
          // releases them first. A failure joins the same list, so the outcome
          // core reports covers the whole application instead of only modules.
          const failures: string[] = [];
          // Enrolled once per acquired resource: the list drains here, a host
          // that starts again re-enrolls through its own setup path. The pass
          // repeats while enrollment keeps arriving, so a disposer registered
          // during this shutdown still joins it.
          return drainShutdownTasks(failures, 0)
            .then(() => waitForLateReleases(0))
            .then(() => {
              // A late release this stop waited for failed? Its name joins the
              // reported list: the event must not claim a clean cleanup for a
              // release the stop itself stayed alive for.
              const incomplete = failedIds.concat(failures, lateFailures);
              // A release enrolled after the wait above saw the queue empty is
              // still in flight in this microtask window. The check below runs
              // in the same synchronous step as the emit, so it cannot miss
              // one: pending names join the event payload, which must not
              // claim a clean stop over a release still running. They stay out
              // of `incomplete` - nothing has failed yet, and a release that
              // succeeds must not arm the restart refusal.
              const reported =
                lateReleases.length === 0
                  ? incomplete
                  : incomplete.concat(lateReleases.map((entry) => entry.name));
              if (failedIds.length > 0) {
                // Shutdown is not clean: these modules may still own resources.
                log.warn('module cleanup failed', { modules: failedIds });
              }
              // The event payload must be the caller's copy: a subscriber that
              // rewrites the list it was handed cannot lift the refusal that
              // decides whether a start is allowed.
              events.emit('app:stopped', {
                reason: reason ? reason : 'manual',
                failed: reported.slice(),
              });
              return incomplete;
            });
        });
      });
      lifecycle = task.then(
        () => undefined,
        () => undefined,
      );
      return task.then((incomplete) => {
        recordUnreleased(incomplete);
      });
    },

    isRunning(): boolean {
      return running;
    },

    onShutdown(name: string, task: () => void | Promise<void>, ready?: Promise<void>): () => void {
      // An unnamed participant must still be accountable: it is recorded under
      // a fixed marker, so a failing release cannot hide behind a blank name.
      const entry = {
        name: typeof name === 'string' && name !== '' ? name : '<unnamed>',
        task,
        active: true,
      };
      if (ready) {
        let finish: () => void = () => {};
        const settled = new Promise<void>((resolve) => {
          finish = resolve;
        });
        const pending = { name: entry.name, settled };
        pendingEnrollments.push(pending);
        const removePending = () => {
          const at = pendingEnrollments.indexOf(pending);
          if (at < 0) return false;
          pendingEnrollments.splice(at, 1);
          finish();
          return true;
        };
        let cancel: () => void = removePending;
        void ready.then(
          () => {
            if (removePending()) cancel = app.onShutdown(entry.name, task);
          },
          removePending,
        );
        return () => cancel();
      }
      if (shutdownDrained) {
        // Enrollment after this cycle's release pass: run it now rather than park
        // it in a list no stop() is obliged to drain, and keep the promise so the
        // next stop()/start() waits for it. Its failure is recorded here, inside
        // that same promise, so a stop() awaiting it sees the refusal in place.
        const failures: string[] = [];
        let cancelled = false;
        // releaseTask defers the actual call by one microtask and re-checks
        // cancellation there, in the same step that makes the call: the
        // returned function keeps its promise to "drop the task" for every
        // cancel that lands before it. Once the task has been called,
        // cancellation cannot revoke a release - it completes, is recorded,
        // and leaves the bookkeeping list on its own.
        const settled = releaseTask(entry, failures, () => cancelled).then(() => {
          if (failures.length === 0) return undefined;
          recordUnreleased(failures);
          // A stop() that waits for this release reports its failure in
          // app:stopped.failed, not only the restart refusal.
          for (const name of failures) lateFailures.push(name);
          return undefined;
        });
        const late = { name: entry.name, settled };
        lateReleases.push(late);
        // Always drop the settled promise from the list, cancelled or not: a
        // completed entry left behind would be awaited by every later stop().
        void settled.then(() => {
          const at = lateReleases.indexOf(late);
          if (at >= 0) lateReleases.splice(at, 1);
        });
        return () => {
          cancelled = true;
        };
      }
      shutdownTasks.push(entry);
      return () => {
        if (!entry.active) return;
        entry.active = false;
        const at = shutdownTasks.indexOf(entry);
        if (at >= 0) shutdownTasks.splice(at, 1);
      };
    },
  };

  return app;
}
