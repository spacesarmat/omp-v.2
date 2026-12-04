import type { App } from '@omp/core';
import type { WebPlatform } from '@omp/platform-web';
import type { Toast } from '@omp/ui-web';

interface WebOSApi {
  /** From webOSTV.js: platform Back - Home launcher on webOS <= 5.0, exit popup on 6.0+. */
  platformBack?(): void;
}

interface WebOSWindow extends Window {
  webOS?: WebOSApi;
}

const EXIT_WINDOW_MS = 2000;

/**
 * webOS-специфика приложения.
 *
 * Всё, что отличается от Tizen, собрано здесь: тема, поведение кнопки Back,
 * реакция на уход в фон. Ядро и модули про webOS не знают.
 */
export function installPlatformHooks(platform: WebPlatform, app: App, toast: Toast): void {
  document.documentElement.setAttribute('data-platform', 'webos');
  document.body.classList.add('omp-tv', 'omp-webos');

  let lastBackAt = 0;

  const requestExit = () => {
    const api = (window as unknown as WebOSWindow).webOS;
    const performExit = () => {
      if (api && typeof api.platformBack === 'function') {
        app.log.info('exit via webOS.platformBack');
        api.platformBack();
        return;
      }
      window.close();
    };
    // Coordinated cleanup: core shutdown releases module resources and the
    // adapter unbinds listeners before the platform tears the session down -
    // a webOS Back does not always close the app immediately.
    void app
      .stop('exit')
      .catch(() => undefined)
      .then(() => {
        platform.dispose();
        performExit();
      });
  };

  const handleBack = () => {
    if (window.history.length > 1) {
      window.history.back();
      lastBackAt = 0;
      return;
    }
    const now = Date.now();
    if (now - lastBackAt < EXIT_WINDOW_MS) {
      requestExit();
      return;
    }
    lastBackAt = now;
    // На корне экрана выходим из приложения средствами webOS.
    toast.show('Нажмите Back ещё раз, чтобы выйти', 2000);
  };

  platform.keys.on('back', handleBack);
  platform.lifecycle.on((state) => {
    if (state === 'hidden') {
      app.log.info('app hidden: пауза воспроизведения и таймеров');
    }
    if (state === 'visible') {
      app.log.info('app visible');
    }
  });
}
