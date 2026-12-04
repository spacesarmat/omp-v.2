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
 * Запускает зарегистрированные расширения, отфильтровав их по платформе.
 * Ошибка одного расширения не роняет приложение.
 */
export function startExtensions(app: App): Promise<ExtensionStartReport> {
  const report: ExtensionStartReport = { started: [], skipped: [], failed: [] };
  const extensions = registry.slice();
  const context = app.log.child('ext');

  return sequence(extensions, (extension) => {
    const id = extension.manifest.id;
    const platforms = extension.manifest.platforms;

    if (platforms && platforms.indexOf(app.platform.id) < 0) {
      report.skipped.push(id);
      return Promise.resolve();
    }

    try {
      return Promise.resolve(extension.setup(app)).then(
        () => {
          report.started.push(id);
          context.info('extension started: ' + id);
          // setup() may have acquired resources, so the release is handed to
          // core: dispose runs inside app.stop() and a failure joins the same
          // list app:stopped reports, instead of an extension's cleanup staying
          // invisible to the application-wide shutdown result.
          const release = extension.dispose;
          if (release) {
            app.onShutdown('ext:' + id, () => release.call(extension));
          }
        },
        (error) => {
          report.failed.push({ id, error });
          context.error('extension failed: ' + id, error);
        },
      );
    } catch (error) {
      report.failed.push({ id, error });
      context.error('extension failed: ' + id, error);
      return Promise.resolve();
    }
  }).then(() => report);
}
