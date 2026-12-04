import type { App } from '@omp/core';
import type { WebPlatform } from '@omp/platform-web';
import type { Toast } from '@omp/ui-web';

interface TizenApplicationApi {
  exit(): void;
}

interface TizenApi {
  application?: {
    getCurrentApplication(): TizenApplicationApi;
  };
}

const EXIT_WINDOW_MS = 2000;
// A held key repeats (every ~30ms); two deliberate presses are never that close.
// Older TV engines (Chromium 56) do not implement KeyboardEvent.repeat, so this
// interval is the fallback filter for auto-repeat there.
const MIN_PRESS_GAP_MS = 300;

/**
 * Tizen-специфика приложения.
 *
 * Отличия от webOS:
 *  - двойной Back завершает приложение через tizen.application;
 *  - Back приходит и как клавиатурный код, и как событие tizenhwkey;
 *  - приложение обязано освобождать ресурсы при уходе в фон.
 */
export function installPlatformHooks(platform: WebPlatform, app: App, toast: Toast): void {
  document.documentElement.setAttribute('data-platform', 'tizen');
  document.body.classList.add('omp-tv', 'omp-tizen');

  let lastBackAt = 0;

  const requestExit = () => {
    const tizen = (window as unknown as { tizen?: TizenApi }).tizen;
    const performExit = () => {
      if (tizen && tizen.application) {
        app.log.info('exit via tizen.application');
        tizen.application.getCurrentApplication().exit();
        return;
      }
      window.close();
    };
    // Coordinated cleanup: core shutdown releases module resources and the
    // adapter unbinds listeners before Tizen terminates the application
    // (double-Back exit flow).
    void app
      .stop('exit')
      .catch(() => undefined)
      .then(() => {
        platform.dispose();
        performExit();
      });
  };

  const handleBack = (event?: KeyboardEvent) => {
    // Only distinct presses count: a held Back key repeats, and on Tizen one
    // physical press can arrive as both a keydown and a tizenhwkey event, so
    // event.repeat (undefined on the older engines) plus the press interval keep
    // the counter at one per press.
    if (event && event.repeat === true) return;
    const now = Date.now();
    if (now - lastBackAt < MIN_PRESS_GAP_MS) return;
    if (now - lastBackAt < EXIT_WINDOW_MS) {
      // Disarm: a repeat inside the same window must not request exit again
      // without a fresh first press.
      lastBackAt = 0;
      requestExit();
      return;
    }
    lastBackAt = now;
    toast.show('Нажмите Back ещё раз для выхода');
  };

  platform.keys.on('back', handleBack);
  platform.lifecycle.on((state) => {
    if (state === 'hardwareBack') handleBack();
    if (state === 'hidden') app.log.info('app hidden: остановка фоновых задач');
    if (state === 'visible') app.log.info('app visible');
  });
}
