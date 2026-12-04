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

  // Cleanup is best effort: a module whose stop never settles must not trap the
  // viewer in an app that answers no key at all, so the close is attempted after
  // this much waiting either way.
  const CLOSE_WAIT_MS = 3000;

  const requestExit = () => {
    let settle: (how: string) => void = () => undefined;
    const settled = new Promise<string>((resolve) => {
      settle = resolve;
    });
    void app.stop('exit').then(
      () => settle('clean'),
      () => settle('stop-failed'),
    );
    void setTimeout(() => settle('cleanup-timeout'), CLOSE_WAIT_MS);

    void settled.then((how) => {
      if (how !== 'clean') {
        // Shutdown did not finish cleanly; core already reported which modules
        // kept resources, and the app is closed anyway rather than left deaf.
        app.log.warn('exit with cleanup incomplete', { how });
      }
      const tizen = (window as unknown as { tizen?: TizenApi }).tizen;
      if (!tizen || !tizen.application) {
        // Development browser: window.close() only works for windows this page
        // opened itself, so the request usually has no effect. Nothing is
        // disposed: the app stays interactive and Back can be pressed again.
        window.close();
        return;
      }
      app.log.info('exit via tizen.application');
      try {
        tizen.application.getCurrentApplication().exit();
      } catch {
        // The runtime refused the close: listeners stay bound on purpose, so the
        // user can confirm the exit again instead of facing a dead screen.
        app.log.error('tizen refused the close, app stays interactive');
        return;
      }
      // The runtime accepted the close, so releasing the shared listeners here
      // cannot leave a live app without its controls.
      platform.dispose();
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

  // The key controller hands handlers (action, event): the action is already
  // known here, and the event is what carries the engine's repeat flag.
  platform.keys.on('back', (_action, event) => handleBack(event));
  platform.lifecycle.on((state) => {
    if (state === 'hardwareBack') handleBack();
    if (state === 'hidden') app.log.info('app hidden: остановка фоновых задач');
    if (state === 'visible') app.log.info('app visible');
  });
}
