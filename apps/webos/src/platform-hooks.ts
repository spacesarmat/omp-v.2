import type { App } from '@omp/core';
import { createBackPressCounter } from '@omp/platform-web';
import type { WebPlatform } from '@omp/platform-web';
import type { Toast } from '@omp/ui-web';

interface WebOSApi {
  /** From webOSTV.js: platform Back - Home launcher on webOS <= 5.0, exit popup on 6.0+. */
  platformBack?(): void;
}

interface WebOSWindow extends Window {
  webOS?: WebOSApi;
}

/**
 * webOS-специфика приложения.
 *
 * Всё, что отличается от Tizen, собрано здесь: тема, поведение кнопки Back,
 * реакция на уход в фон. Ядро и модули про webOS не знают.
 */
export function installPlatformHooks(platform: WebPlatform, app: App, toast: Toast): void {
  document.documentElement.setAttribute('data-platform', 'webos');
  document.body.classList.add('omp-tv', 'omp-webos');

  // Shared counter from platform-web, tested in packages/platform-web/test:
  // it separates a held key (and a duplicate event) from two deliberate presses.
  const backPress = createBackPressCounter();

  const requestExit = () => {
    const api = (window as unknown as WebOSWindow).webOS;
    if (api && typeof api.platformBack === 'function') {
      // webOS 6.0+ shows a confirmation popup and the user may cancel it:
      // the app must stay fully alive (core running, listeners intact), so
      // cleanup is bound to the real close (lifecycle 'terminating' below),
      // not to the exit request.
      app.log.info('exit via webOS.platformBack');
      api.platformBack();
      return;
    }
    window.close();
  };

  const handleBack = (event?: KeyboardEvent) => {
    // The counter decides per event: 'repeat' is not a press (auto-repeat of a
    // held Back key, or an event arriving too close to the previous one).
    const outcome = backPress.press(event);
    if (outcome === 'repeat') return;
    if (window.history.length > 1) {
      // Back navigates inside the app, so the exit prompt must not stay armed.
      backPress.reset();
      window.history.back();
      return;
    }
    if (outcome === 'second') {
      // Confirmed: second distinct press inside the exit window.
      requestExit();
      return;
    }
    // На корне экрана выходим из приложения средствами webOS.
    // TODO(i18n): the exit hint below is an English placeholder until the
    // locale catalog is wired in - see docs/tasks/i18n.md
    toast.show('Press Back again to exit', 2000);
  };

  // The key controller hands handlers (action, event): the action is already
  // known here, and the event is what carries the engine's repeat flag.
  platform.keys.on('back', (_action, event) => handleBack(event));
  platform.lifecycle.on((state) => {
    if (state === 'hidden') {
      app.log.info('app hidden: пауза воспроизведения и таймеров');
    }
    if (state === 'visible') {
      app.log.info('app visible');
    }
    if (state === 'terminating') {
      // Real close: platform-web reports 'terminating' only for a pagehide whose
      // document cannot be restored (persisted false). This is the only moment
      // core shutdown is safe here - platformBack may have been cancelled by the
      // user, the close was not.
      app.log.info('app terminating: core shutdown before close');
      void app.stop('terminating');
    }
  });
}
