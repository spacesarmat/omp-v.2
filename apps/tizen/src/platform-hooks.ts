import type { App } from '@omp/core';
import { createBackPressCounter } from '@omp/platform-web';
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

  // Shared counter from platform-web, tested in packages/platform-web/test:
  // it separates a held key (and the duplicate tizenhwkey event) from two
  // deliberate presses.
  const backPress = createBackPressCounter();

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
    // One physical press can arrive twice (keydown 10009 plus tizenhwkey) and a
    // held key produces a repeat stream; both come back as 'repeat', so only
    // genuine presses move the exit confirmation forward.
    const outcome = backPress.press(event);
    if (outcome === 'repeat') return;
    if (outcome === 'second') {
      requestExit();
      return;
    }
    toast.show('Нажмите Back ещё раз для выхода');
  };

  platform.keys.on('back', handleBack);
  platform.lifecycle.on((state) => {
    if (state === 'hardwareBack') handleBack();
    if (state === 'hidden') app.log.info('app hidden: остановка фоновых задач');
    if (state === 'visible') app.log.info('app visible');
  });
}
