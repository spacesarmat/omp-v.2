import { sequence } from '../async/sequence.ts';
import type { PlatformId } from '../types.ts';
import type { AppModule, ModuleContext } from './module.ts';

export interface ModuleStartReport {
  started: string[];
  skipped: { id: string; reason: string }[];
  failed: { id: string; error: unknown }[];
}

/**
 * Реестр модулей.
 *
 * Отвечает за регистрацию, проверку зависимостей, порядок запуска и остановку.
 * Сам модуль ничего не знает о других модулях — только о своём контексте.
 */
export class ModuleRegistry {
  private modules: Map<string, AppModule>;
  // Forward order of the last successful startAll() resolution. stopAll()
  // without a platform argument reuses it (reversed) instead of dropping back
  // to registration order, which would lose the dependency-based release order.
  private startedOrder: AppModule[];

  constructor() {
    this.modules = new Map();
    this.startedOrder = [];
  }

  register(module: AppModule): void {
    const id = module.manifest.id;
    if (!id) throw new Error('[omp:modules] module manifest.id is required');
    if (this.modules.has(id)) throw new Error('[omp:modules] duplicate module id "' + id + '"');
    this.modules.set(id, module);
  }

  registerAll(modules: AppModule[]): void {
    // Atomic batch: validate every entry before inserting any. A rejected batch
    // (duplicate id, missing id) must not leave partial registrations behind,
    // otherwise a caller retrying the same batch hits duplicate-id errors on
    // entries the failed attempt already committed.
    const seen = new Set<string>();
    for (let i = 0; i < modules.length; i += 1) {
      const module = modules[i];
      if (!module) continue;
      const id = module.manifest.id;
      if (!id) throw new Error('[omp:modules] module manifest.id is required');
      if (seen.has(id)) throw new Error('[omp:modules] duplicate module id "' + id + '" in batch');
      if (this.modules.has(id)) throw new Error('[omp:modules] duplicate module id "' + id + '"');
      seen.add(id);
    }
    for (let i = 0; i < modules.length; i += 1) {
      const module = modules[i];
      if (module) this.register(module);
    }
  }

  /**
   * Pre-validates a start batch against the dependency graph without
   * committing anything.
   *
   * Runs the same traversal resolveOrder uses, over the combined view: the
   * registered modules plus the batch that is about to register. stopAll
   * never unregisters, so a candidate may legitimately require a module an
   * earlier cycle left registered - resolving the combined view is what
   * keeps that dependency from looking unknown. A graph error here means
   * the batch is refused before registerAll runs, so a rejected batch can
   * never leave committed registrations behind to poison later cycles.
   * Duplicate ids are not screened here: that stays registerAll's job, one
   * rule in one place.
   */
  validateBatch(platform: PlatformId, candidates: AppModule[]): void {
    const pool = new Map(this.modules);
    for (let i = 0; i < candidates.length; i += 1) {
      const module = candidates[i];
      if (module) pool.set(module.manifest.id, module);
    }
    // Nothing is committed and nothing is logged: the caller owns the
    // outcome of the check.
    this.resolveIn(pool, platform);
  }

  has(id: string): boolean {
    return this.modules.has(id);
  }

  get(id: string): AppModule | undefined {
    return this.modules.get(id);
  }

  list(): AppModule[] {
    const result: AppModule[] = [];
    this.modules.forEach((module) => result.push(module));
    return result;
  }

  size(): number {
    return this.modules.size;
  }

  /**
   * Порядок запуска: топологическая сортировка по manifest.requires.
   * Бросает исключение при неизвестной зависимости или цикле — это ошибка
   * конфигурации, её нужно ловить на этапе разработки, а не в проде.
   */
  resolveOrder(platform: PlatformId): AppModule[] {
    const resolved = this.resolveIn(this.modules, platform);
    if (resolved.skipped.length > 0) {
      console.info('[omp:modules] skipped on this platform: ' + resolved.skipped.map((item) => item.id).join(', '));
    }
    return resolved.ordered;
  }

  /**
   * Topological order over an arbitrary module pool.
   *
   * Single source of truth for the graph rules - unknown dependency, cycle,
   * dependency filtered out by this platform - so startAll and the batch
   * pre-validation cannot drift apart. Returns the ordered modules plus the
   * ones this platform skips; what to do with the skipped list (log it,
   * ignore it) is the caller's decision.
   */
  private resolveIn(
    pool: Map<string, AppModule>,
    platform: PlatformId,
  ): { ordered: AppModule[]; skipped: { id: string; reason: string }[] } {
    const active: AppModule[] = [];
    const skipped: { id: string; reason: string }[] = [];

    pool.forEach((module) => {
      const manifest = module.manifest;
      const allowed = manifest.platforms === 'all' || manifest.platforms.indexOf(platform) >= 0;
      if (allowed) active.push(module);
      else skipped.push({ id: manifest.id, reason: 'platform:' + platform });
    });

    // Set, not an object: a module id is user input ("toString" is legal), and
    // a property lookup on a plain object would answer from Object.prototype.
    const activeIds = new Set<string>();
    for (let i = 0; i < active.length; i += 1) {
      const module = active[i];
      if (module) activeIds.add(module.manifest.id);
    }

    const ordered: AppModule[] = [];
    const state: Record<string, 'visiting' | 'done'> = {};
    const stack: string[] = [];

    const visit = (module: AppModule): void => {
      const id = module.manifest.id;
      if (state[id] === 'done') return;
      if (state[id] === 'visiting') {
        const from = stack.indexOf(id);
        const cycle = stack.slice(from >= 0 ? from : 0).concat(id).join(' -> ');
        throw new Error('[omp:modules] dependency cycle: ' + cycle);
      }

      state[id] = 'visiting';
      stack.push(id);

      const requires = module.manifest.requires ? module.manifest.requires : [];
      for (let i = 0; i < requires.length; i += 1) {
        const dependencyId = requires[i];
        if (!dependencyId) continue;
        const dependency = pool.get(dependencyId);
        if (!dependency) {
          throw new Error(
            '[omp:modules] module "' + id + '" requires unknown module "' + dependencyId + '"',
          );
        }
        if (!activeIds.has(dependencyId)) {
          throw new Error(
            '[omp:modules] module "' +
              id +
              '" requires "' +
              dependencyId +
              '", which is not available on ' +
              platform,
          );
        }
        visit(dependency);
      }

      stack.pop();
      state[id] = 'done';
      ordered.push(module);
    };

    for (let i = 0; i < active.length; i += 1) {
      const module = active[i];
      if (module) visit(module);
    }

    return { ordered, skipped };
  }

  /**
   * Запускает модули в порядке зависимостей. Ошибка старта одного модуля
   * не прерывает остальные: она попадает в отчёт и в событие module:failed.
   */
  startAll(
    platform: PlatformId,
    contextFor: (module: AppModule) => ModuleContext,
  ): Promise<ModuleStartReport> {
    const report: ModuleStartReport = { started: [], skipped: [], failed: [] };

    let ordered: AppModule[];
    try {
      ordered = this.resolveOrder(platform);
    } catch (error) {
      return Promise.reject(error);
    }
    // Remember the computed order: stopAll() must release in its reverse even
    // when the caller has no platform id to hand back.
    this.startedOrder = ordered;

    // Required initialization vs. optional failure: startup order follows
    // manifest.requires, so when a required dependency ended up failed (or itself
    // blocked), its dependents must not start on top of it. Blocked modules land
    // in report.skipped with reason "dependency-failed:<id>" - hosts can tell
    // the difference from a platform-skipped module.
    const blocked = new Map<string, string>();

    return sequence(ordered, (module) => {
      const id = module.manifest.id;

      const requires = module.manifest.requires ? module.manifest.requires : [];
      let blocker = '';
      for (let i = 0; i < requires.length; i += 1) {
        const dependencyId = requires[i];
        if (dependencyId && blocked.has(dependencyId)) {
          blocker = dependencyId;
          break;
        }
      }
      if (blocker) {
        blocked.set(id, blocker);
        report.skipped.push({ id, reason: 'dependency-failed:' + blocker });
        return Promise.resolve();
      }

      try {
        return Promise.resolve(module.start(contextFor(module))).then(
          () => {
            report.started.push(id);
          },
          (error) => {
            report.failed.push({ id, error });
            blocked.set(id, id);
            console.error('[omp:modules] failed to start "' + id + '"', error);
            // The class comment promises a module:failed event; hosts subscribe
            // to it instead of polling the report. Emitter.emit isolates
            // listener errors, so a broken listener cannot stop this sequence:
            // independent modules still start. The emitter itself is guarded:
            // a host-supplied contextFor may hand back a context without one
            // (test fixtures cast partial objects), and a missing emitter must
            // not turn a start failure into a registry crash.
            const events = contextFor(module).events;
            if (events && typeof events.emit === 'function') {
              events.emit('module:failed', { id, error });
            }
          },
        );
      } catch (error) {
        report.failed.push({ id, error });
        blocked.set(id, id);
        console.error('[omp:modules] failed to start "' + id + '"', error);
        // Same emitter guard as the async path above.
        const events = contextFor(module).events;
        if (events && typeof events.emit === 'function') {
          events.emit('module:failed', { id, error });
        }
        return Promise.resolve();
      }
    }).then(() => report);
  }

  /** Останавливает модули в обратном порядке, изолируя ошибки. */
  stopAll(platform?: PlatformId): Promise<string[]> {
    // Startup order follows manifest.requires (resolveOrder), so release runs in
    // the reverse of that order: a provider is let go only after everything that
    // needed it has released. Without a platform argument the last computed
    // start order is reused; reverse registration order stays as a fallback for
    // when no order exists yet - a module graph that cannot be resolved must
    // never block a shutdown.
    let ordered: AppModule[];
    try {
      if (platform) {
        ordered = this.resolveOrder(platform).reverse();
      } else if (this.startedOrder.length > 0) {
        ordered = this.startedOrder.slice().reverse();
      } else {
        ordered = this.list().reverse();
      }
    } catch (error) {
      ordered = this.list().reverse();
      console.warn('[omp:modules] stop order falls back to registration order', error);
    }
    // resolveOrder leaves out the modules this platform filters out. They were
    // never started, so releasing them too costs nothing, and it keeps ordering
    // from ever deciding that a cleanup is skipped.
    const every = this.list().reverse();
    if (ordered.length !== every.length) {
      // Set, not an object: a module id like "toString" would answer through
      // Object.prototype and silently drop that module from the release pass.
      const planned = new Set<string>();
      for (let i = 0; i < ordered.length; i += 1) {
        const entry = ordered[i];
        if (entry) planned.add(entry.manifest.id);
      }
      for (let i = 0; i < every.length; i += 1) {
        const extra = every[i];
        if (extra && !planned.has(extra.manifest.id)) ordered.push(extra);
      }
    }
    const modules = ordered;
    // Cleanup failures are no longer fully absorbed: the ids land in the
    // returned list so app.stop() (and hosts) can tell a clean shutdown from
    // one that may still own module resources.
    const failed: string[] = [];

    return sequence(modules, (module) => {
      if (typeof module.stop !== 'function') return Promise.resolve();
      const id = module.manifest.id;
      try {
        return Promise.resolve(module.stop()).then(
          () => undefined,
          (error) => {
            failed.push(id);
            console.error('[omp:modules] failed to stop "' + id + '"', error);
          },
        );
      } catch (error) {
        failed.push(id);
        console.error('[omp:modules] failed to stop "' + id + '"', error);
        return Promise.resolve();
      }
    }).then(() => failed);
  }
}
