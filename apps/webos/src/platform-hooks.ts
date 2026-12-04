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
// A held key repeats (every ~30ms); two deliberate presses are never that close.
// Older TV engines (Chromium 56) do not implement KeyboardEvent.repeat, so this
// interval is the fallback filter for auto-repeat there.
const MIN_PRESS_GAP_MS = 300;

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

  const handleBack = (event: KeyboardEvent) => {
    // Only distinct presses count: auto-repeat of a held Back key must not reach
    // the exit request (event.repeat is undefined on the older TV engines, which
    // is why the press interval is checked as well).
    if (event.repeat === true) return;
    const now = Date.now();
    if (now - lastBackAt < MIN_PRESS_GAP_MS) return;
    if (window.history.length > 1) {
      window.history.back();
      lastBackAt = 0;
      return;
    }
    if (now - lastBackAt < EXIT_WINDOW_MS) {
      // Disarm: a repeat inside the same window must not request exit again
      // without a fresh first press.
      lastBackAt = 0;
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
