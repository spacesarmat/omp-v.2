/**
 * Пример расширения.
 *
 * Контракт: файл регистрирует расширение при загрузке и получает App в setup.
 * Такое расширение может жить в отдельном репозитории и подключаться через
 * vendor/ (см. docs/THIRD_PARTY.md) — сборка просто добавляет его index.ts.
 */
import { registerExtension } from '@omp/core';
import type { Unsubscribe } from '@omp/core';

let navUnsubscribe: Unsubscribe | null = null;

registerExtension({
  manifest: {
    id: 'example-hello',
    name: 'Hello Extension',
    version: '0.1.0',
    platforms: ['webos', 'tizen'],
    description: 'Демонстрационное расширение: пишет в лог и показывает toast',
  },

  setup(app) {
    app.log.info('example-hello подключено', { platform: app.platform.id });

    // Обращаемся к сервису, который зарегистрировало приложение, без прямого импорта.
    const toast = app.services.get<{ show(message: string, durationMs?: number): void }>('ui.toast');
    if (toast) toast.show('Расширение example-hello подключено', 3000);

    // Слушаем события ядра — так расширение реагирует на навигацию.
    navUnsubscribe = app.events.on('nav:changed', (payload) => {
      app.log.debug('extension: nav -> ' + payload.screen);
    });
  },

  dispose() {
    if (navUnsubscribe) navUnsubscribe();
  },
});
