import type { AppModule } from '@omp/core';
import { createCard, createFocusManager, createRow, createScreen, renderInto } from '@omp/ui-web';
import type { FocusManager, Toast } from '@omp/ui-web';
import type { WebPlatform } from '@omp/platform-web';
import { demoRows } from '../data/demo.ts';
import { PLATFORM_SERVICE, TOAST_SERVICE } from '../services.ts';

export interface HomeModuleDeps {
  mount: HTMLElement;
}

/**
 * Главный экран.
 *
 * Модуль не знает, webOS это или Tizen: платформа приходит через сервис,
 * а все различия (тема, клавиши) уже учтены в platform-hooks и токенах.
 */
export function createHomeModule(deps: HomeModuleDeps): AppModule {
  const cleanups: (() => void)[] = [];
  let focusManager: FocusManager | null = null;

  return {
    manifest: {
      id: 'home',
      name: 'Главный экран',
      version: '0.1.0',
      platforms: ['webos', 'tizen'],
      description: 'Ряды контента и навигация фокусом',
    },

    start(ctx) {
      const platform = ctx.services.require<WebPlatform>(PLATFORM_SERVICE);
      const toast = ctx.services.get<Toast>(TOAST_SERVICE);

      const screen = createScreen({ title: 'OMP' });
      screen.setSubtitle('LG webOS' + (ctx.platform.osVersion ? ' ' + ctx.platform.osVersion : ''));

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
      renderInto(screen.content, rows);

      if (ctx.capabilities.focusNavigation) {
        const manager = createFocusManager({
          root: screen.content,
          onChange: (element) => {
            const label = element.getAttribute('aria-label');
            if (label) ctx.events.emit('nav:changed', { screen: label });
          },
        });
        focusManager = manager;
        cleanups.push(() => manager.dispose());

        cleanups.push(platform.keys.on('left', () => manager.move('left')));
        cleanups.push(platform.keys.on('right', () => manager.move('right')));
        cleanups.push(platform.keys.on('up', () => manager.move('up')));
        cleanups.push(platform.keys.on('down', () => manager.move('down')));

        manager.focusFirst();
      }

      ctx.log.info('home rendered', {
        rows: rows.length,
        focus: ctx.capabilities.focusNavigation,
        platform: ctx.platform.id,
      });
    },

    stop() {
      while (cleanups.length > 0) {
        const cleanup = cleanups.pop();
        if (cleanup) cleanup();
      }
      focusManager = null;
    },
  };
}
