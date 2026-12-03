import type { AppModule } from '@omp/core';
import { createCard, createFocusManager, createRow, createScreen, el, renderInto } from '@omp/ui-web';
import type { Toast } from '@omp/ui-web';
import type { WebPlatform } from '@omp/platform-web';
import { demoRows } from '../data/demo.ts';
import { PLATFORM_SERVICE, TOAST_SERVICE } from '../services.ts';

export interface HomeModuleDeps {
  mount: HTMLElement;
}

/**
 * Главный экран Tizen-приложения.
 *
 * Отличается от webOS-версии композицией: сверху — приветственный блок
 * (как принято в приложениях Samsung), ниже — ряды контента.
 */
export function createHomeModule(deps: HomeModuleDeps): AppModule {
  const cleanups: (() => void)[] = [];

  return {
    manifest: {
      id: 'home',
      name: 'Главный экран',
      version: '0.1.0',
      platforms: ['tizen'],
      description: 'Приветственный блок и ряды контента',
    },

    start(ctx) {
      const platform = ctx.services.require<WebPlatform>(PLATFORM_SERVICE);
      const toast = ctx.services.get<Toast>(TOAST_SERVICE);

      const screen = createScreen({ title: 'OMP' });
      screen.setSubtitle('Samsung Tizen' + (ctx.platform.osVersion ? ' ' + ctx.platform.osVersion : ''));

      const hero = el('div', { className: 'omp-tizen-hero' }, [
        el('div', { className: 'omp-tizen-hero__kicker', text: 'Добро пожаловать' }),
        el('div', { className: 'omp-tizen-hero__title', text: 'Всё, что вы смотрели, — в одном месте' }),
        el('div', {
          className: 'omp-tizen-hero__hint',
          text: 'Выбирайте пультом: стрелки — навигация, OK — открыть',
        }),
      ]);

      const onSelect = (title: string) => {
        ctx.events.emit('nav:changed', { screen: title });
        if (toast) toast.show('Открываю: ' + title);
      };

      const rows = demoRows.map((row) => {
        const cards = row.items.map((item) =>
          createCard({
            title: item.title,
            subtitle: item.subtitle,
            badge: item.badge,
            image: item.image,
            wide: item.wide,
            onSelect,
          }),
        );
        return createRow({ title: row.title, count: cards.length, items: cards });
      });

      renderInto(deps.mount, [screen.root]);
      renderInto(screen.content, [hero].concat(rows));

      if (ctx.capabilities.focusNavigation) {
        const manager = createFocusManager({ root: screen.content });
        cleanups.push(() => manager.dispose());
        cleanups.push(platform.keys.on('left', () => manager.move('left')));
        cleanups.push(platform.keys.on('right', () => manager.move('right')));
        cleanups.push(platform.keys.on('up', () => manager.move('up')));
        cleanups.push(platform.keys.on('down', () => manager.move('down')));
        manager.focusFirst();
      }

      ctx.log.info('home rendered', { rows: rows.length, platform: ctx.platform.id });
    },

    stop() {
      while (cleanups.length > 0) {
        const cleanup = cleanups.pop();
        if (cleanup) cleanup();
      }
    },
  };
}
