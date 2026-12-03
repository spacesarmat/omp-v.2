import { createApp, startExtensions } from '@omp/core';
import { createWebPlatform } from '@omp/platform-web';
import { createToast } from '@omp/ui-web';
import { installPlatformHooks } from './platform-hooks.ts';
import { createHomeModule } from './modules/home-module.ts';
import { PLATFORM_SERVICE, TOAST_SERVICE } from './services.ts';

/**
 * Точка входа webOS-приложения.
 *
 * Собирается из платформенного фасада (createWebPlatform), ядра (createApp)
 * и модулей (createHomeModule). Всё остальное подключается как модуль или
 * расширение — этот файл должен оставаться коротким.
 */
const web = createWebPlatform();

const app = createApp({
  platform: web.platform,
  capabilities: web.capabilities,
  storage: web.storage,
  level: 'debug',
  scope: 'webos',
});

const mount = document.getElementById('app');
if (!mount) {
  throw new Error('[webos] #app not found');
}

const toast = createToast(mount);
app.services.register(PLATFORM_SERVICE, web);
app.services.register(TOAST_SERVICE, toast);

installPlatformHooks(web, app, toast);

app.modules.register(createHomeModule({ mount }));

app
  .start()
  .then(() => startExtensions(app))
  .then((report) => {
    if (report.started.length > 0) app.log.info('extensions', report);
  })
  .catch((error) => {
    app.log.error('failed to start', error);
    mount.textContent = 'Не удалось запустить приложение. Подробности — в консоли.';
  });
