import type { App } from '@omp/core';
import type { WebPlatform } from '@omp/platform-web';
import type { Toast } from '@omp/ui-web';

/**
 * webOS-специфика приложения.
 *
 * Всё, что отличается от Tizen, собрано здесь: тема, поведение кнопки Back,
 * реакция на уход в фон. Ядро и модули про webOS не знают.
 */
export function installPlatformHooks(platform: WebPlatform, app: App, toast: Toast): void {
  document.documentElement.setAttribute('data-platform', 'webos');
  document.body.classList.add('omp-tv', 'omp-webos');

  platform.keys.on('back', () => {
    if (window.history.length > 1) {
      window.history.back();
      return;
    }
    // На корне экрана выходим из приложения средствами webOS.
    toast.show('Нажмите Back ещё раз, чтобы выйти', 2000);
  });

  platform.lifecycle.on((state) => {
    if (state === 'hidden') {
      app.log.info('app hidden: пауза воспроизведения и таймеров');
    }
    if (state === 'visible') {
      app.log.info('app visible');
    }
  });
}
