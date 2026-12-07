import { sequence } from '../async/sequence.ts';
import type { App } from '../app.ts';
import type { PlatformId } from '../types.ts';

/**
 * Точка расширения.
 *
 * Расширение — это отдельный модуль (в т.ч. подключённый из стороннего
 * репозитория), который регистрируется при загрузке и получает доступ к App.
 * Так подключаются сторонние программы без правки ядра приложения.
 */
export interface ExtensionManifest {
  id: string;
  name: string;
  version: string;
  /** Где расширение имеет смысл. Не задано — везде. */
  platforms?: PlatformId[];
  description?: string;
}

export interface Extension {
  manifest: ExtensionManifest;
  setup(app: App): void | Promise<void>;
  dispose?(): void | Promise<void>;
}

const registry: Extension[] = [];

/** Вызывается расширением на верхнем уровне своего файла. */
export function registerExtension(extension: Extension): void {
  if (!extension.manifest || !extension.manifest.id) {
    throw new Error('[omp:extensions] manifest.id is required');
  }
  for (let i = 0; i < registry.length; i += 1) {
    const existing = registry[i];
    if (existing && existing.manifest.id === extension.manifest.id) {
      throw new Error('[omp:extensions] duplicate extension id "' + extension.manifest.id + '"');
    }
  }
  registry.push(extension);
}

export function listExtensions(): Extension[] {
  return registry.slice();
}

export interface ExtensionStartReport {
  started: string[];
  skipped: string[];
  failed: { id: string; error: unknown }[];
}

/**
 * Starts the registered extensions, filtered by platform.
 * A failure of one extension does not take the app down.
 *
 * Passes are serialized through a module-level chain: the registry (and every
 * Extension object in it) is shared across calls and App instances, so a later
 * call's setup() must not overwrite extension.dispose while an earlier call has
 * not yet captured it. Each pass is also bound to the app cycle: after
 * app:stopped, extensions not started yet in this pass are skipped.
 */
let startChain: Promise<unknown> = Promise.resolve();

export function startExtensions(app: App): Promise<ExtensionStartReport> {
  const run = (): Promise<ExtensionStartReport> => {
    const report: ExtensionStartReport = { started: [], skipped: [], failed: [] };
    const extensions = registry.slice();
    const context = app.log.child('ext');

    // Cycle binding: if the app stopped while this pass was still running
    // (e.g. setup() itself triggered shutdown), the remaining extensions of
    // this cycle were not started and must not start afterwards - they would
    // create resources after their modules were released. They are marked
    // skipped. Setups already in flight keep their cleanup: their shutdown
    // tasks were enrolled before setup() ran. isRunning() alone is not
    // enough: a new cycle could flip it back to true before this pass checks.
    let cycleStopped = false;
    const offStopped = app.events.on('app:stopped', () => {
      cycleStopped = true;
    });

    return sequence(extensions, (extension) => {
      const id = extension.manifest.id;
      const platforms = extension.manifest.platforms;

      if (platforms && platforms.indexOf(app.platform.id) < 0) {
        report.skipped.push(id);
        return Promise.resolve();
      }

      if (cycleStopped) {
        report.skipped.push(id);
        context.info('extension skipped, cycle stopped: ' + id);
        return Promise.resolve();
      }

      // Track the setup before invoking extension code, which may itself start a
      // shutdown. The disposer becomes eligible only after successful setup.
      const ready = Promise.resolve().then(() => extension.setup(app));
      // Capture the disposer once this setup has run, not at release time: the
      // extension object is shared, so a later startExtensions() re-runs setup()
      // and may assign a new dispose. Reading it at release time would let every
      // release task release the newest handle and leak this setup's own. The
      // enrollment is gated on the capture, so a task can never observe a setup
      // that succeeded without its disposer captured; a rejected setup rejects
      // the capture and drops the task, keeping "setup failed: no release task".
      let disposer: (() => void | Promise<void>) | undefined;
      let disposeReadError: unknown;
      let disposeReadFailed = false;
      const acquired = ready.then(() => {
        try {
          disposer = extension.dispose;
        } catch (error) {
          // A getter that throws after successful setup is not a setup failure:
          // keep the enrollment alive and surface the read error through the
          // shutdown task so the stop reports it and blocks restart.
          disposeReadFailed = true;
          disposeReadError = error;
        }
      });
      // A release that finds no disposer (setup() assigned none) completes the
      // task without action. A disposer read that threw is re-thrown here so the
      // stop records the failure instead of silently dropping the enrollment.
      app.onShutdown(
        'ext:' + id,
        () => {
          if (disposeReadFailed) throw disposeReadError;
          if (!disposer) return undefined;
          return disposer.call(extension);
        },
        acquired,
      );
      return ready.then(
        () => {
          report.started.push(id);
          context.info('extension started: ' + id);
        },
        (error) => {
          report.failed.push({ id, error });
          context.error('extension failed: ' + id, error);
        },
      );
    }).then(
      () => {
        offStopped();
        return report;
      },
      (error) => {
        offStopped();
        throw error;
      },
    );
  };

  // Serialization: the registry (and every Extension object in it) is shared
  // across calls and App instances. A later pass must not run setup() - and
  // reassign extension.dispose - before an earlier pass has captured the
  // disposer it enrolled. Chaining the passes makes that ordering a guarantee
  // instead of a race. run() is invoked on both settle paths so a rejected
  // earlier pass cannot stall the chain; the chain itself never rejects.
  const queued = startChain.then(run, run);
  startChain = queued.catch(() => undefined);
  return queued;
}
