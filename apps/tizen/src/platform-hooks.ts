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

  const handleBack = () => {
    const now = Date.now();
    if (now - lastBackAt < EXIT_WINDOW_MS) {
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
