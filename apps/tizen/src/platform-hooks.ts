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

  // Upper bound on how long a module shutdown may hold up the cleanup of a
  // widget that is already closing; past this the case is logged and nothing
  // waits further.
  const CLOSE_WAIT_MS = 3000;

  // Runs at most once: the platform can report the close more than once, and a
  // second pass would only re-enter a shutdown that already drained the modules.
  let shuttingDown = false;

  const shutdownOnce = (reason: string) => {
    if (shuttingDown) return;
    shuttingDown = true;

    // A resolved stop() is not the same as a clean one: core also resolves when
    // modules failed to release their resources and reports those ids on the
    // app:stopped event. And that event is not guaranteed at all: core emits it
    // only when the call performs the transition, and joins the pending shutdown
    // silently when the app is already stopped. The count therefore stays -1
    // until the result is really observed, so an unconfirmed shutdown is named
    // rather than reported as clean.
    let failedCount = -1;
    let failedModules: string[] = [];
    const offStopped = app.events.on('app:stopped', (payload) => {
      failedModules = payload.failed.slice();
      failedCount = failedModules.length;
    });

    let settle: (how: string) => void = () => undefined;
    const settled = new Promise<string>((resolve) => {
      settle = resolve;
    });
    const wasRunning = app.isRunning();
    void app.stop(reason).then(
      () => {
        if (failedCount < 0) {
          settle(wasRunning ? 'unobserved' : 'already-stopped');
          return;
        }
        settle(failedCount === 0 ? 'clean' : 'modules-failed');
      },
      () => settle('stop-failed'),
    );
    void setTimeout(() => settle('cleanup-timeout'), CLOSE_WAIT_MS);

    void settled.then((how) => {
      offStopped();
      if (how === 'clean') return;
      // The widget is already going away, so this stays a diagnostic and never
      // blocks the host exit; core keeps its own line naming the modules, and
      // the ids are repeated here with the reason the wait ended. A negative
      // count means core never reported an outcome, so the field is reported
      // as missing rather than as an empty module list.
      app.log.warn('closed without a confirmed clean shutdown', {
        how,
        modules: failedCount < 0 ? null : failedModules,
      });
    });
  };

  const requestExit = () => {
    const tizen = (window as unknown as { tizen?: TizenApi }).tizen;
    if (!tizen || !tizen.application) {
      // Development browser: window.close() only works for a window this page
      // opened itself, so the request usually has nothing to close. Nothing is
      // stopped first: the app stays fully interactive and Back can be pressed
      // again.
      window.close();
      return;
    }
    // The runtime is asked to close before anything local is torn down. A refusal
    // then leaves the started modules and the shared listeners exactly as they
    // were, which is the only state where the user can confirm the exit again
    // and still navigate.
    app.log.info('exit via tizen.application');
    try {
      tizen.application.getCurrentApplication().exit();
    } catch {
      app.log.error('tizen refused the close, app stays intact');
      return;
    }
    // Nothing local is torn down here, and that is deliberate. A return from
    // exit() does not prove the widget is gone - only the platform proves that,
    // by emitting lifecycle 'terminating', which is where the shutdown runs
    // (see the lifecycle handler below). So a runtime that accepted the request
    // and still kept the widget alive keeps its modules, its navigation handlers
    // and its controls, and Back can be pressed again; a widget that is really
    // closing is cleaned up when the platform says so.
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
    if (state === 'terminating') {
      // The adapter emits 'terminating' for a pagehide whose document cannot be
      // restored, which is the only moment the close is actually known. Core
      // shutdown belongs here: it also covers a widget being destroyed without
      // any Back press, a path the exit request cannot see.
      app.log.info('app terminating: core shutdown before close');
      shutdownOnce('terminating');
    }
  });
}
