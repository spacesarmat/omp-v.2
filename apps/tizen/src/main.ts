import { createApp, startExtensions } from '@omp/core';
import { createWebPlatform } from '@omp/platform-web';
import { createToast } from '@omp/ui-web';
import { installPlatformHooks } from './platform-hooks.ts';
import { createHomeModule } from './modules/home-module.ts';
import { PLATFORM_SERVICE, TOAST_SERVICE } from './services.ts';

/**
 * Точка входа Tizen-приложения.
 *
 * Архитектурно совпадает с webOS (ядро + модули + расширения), но состав
 * модулей и платформенные хуки свои: Tizen-приложение умеет корректно
 * завершаться по двойному Back через tizen.application.
 */
const web = createWebPlatform();

const app = createApp({
  platform: web.platform,
  capabilities: web.capabilities,
  storage: web.storage,
  level: 'debug',
  scope: 'tizen',
});

const mount = document.getElementById('app');
if (!mount) {
  throw new Error('[tizen] #app not found');
}

const toast = createToast(mount);
app.services.register(PLATFORM_SERVICE, web);
app.services.register(TOAST_SERVICE, toast);

installPlatformHooks(web, app, toast);

app.modules.register(createHomeModule({ mount }));

app
  .start()
  .then((report) => {
    // Module failures must not be swallowed: the extension phase would run on
    // top of a broken foundation and the UI would pretend startup succeeded.
    if (report.failed.length > 0) {
      for (let i = 0; i < report.failed.length; i += 1) {
        app.log.error('module failed to start', report.failed[i]);
      }
      mount.textContent = 'Startup error: modules ' + report.failed.map((entry) => entry.id).join(', ') + ' failed. Details in the console.';
      return;
    }
    return startExtensions(app).then((ext) => {
      if (ext.started.length > 0) app.log.info('extensions', ext);
    });
  })
  .catch((error) => {
    app.log.error('failed to start', error);
    mount.textContent = 'Не удалось запустить приложение. Подробности — в консоли.';
  });
