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
/** Subtitle of the screen for a tab (Russian, until i18n unifies strings). */
function subtitleFor(tab: string): string {
  if (tab === 'new') return 'Neue';
  if (tab === 'search') return 'Poisk';
  if (tab === 'settings') return 'Settings';
  return 'LG webOS';
}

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

      // Content depends on the selected tab. The bottom bar is static in index.html
      // so it shows before the bundle runs; this module keeps it in sync and re-renders
      // content when a tab is clicked (catalog / new / search / settings).
      // Content depends on the selected tab (bottom bar). The bar is static in
      // index.html so it shows before the bundle runs; this module keeps it in
      // sync and re-renders content when a tab is clicked.
      let currentTab = 'home';

      const allItems = () => {
        const items = [];
        for (let i = 0; i < demoRows.length; i += 1) {
          const row = demoRows[i];
          for (let j = 0; j < row.items.length; j += 1) items.push(row.items[j]);
        }
        return items;
      };

      const cardFor = (item: { title: string; subtitle?: string; badge?: string; image?: string; wide?: boolean }) =>
        createCard({
          title: item.title,
          subtitle: item.subtitle,
          badge: item.badge,
          image: item.image,
          wide: item.wide,
          onSelect,
        });

      const buildRows = (tab: string) => {
        if (tab === 'new') {
          const items = allItems();
          items.sort((a, b) => ((a as { year?: string }).year || '') < ((b as { year?: string }).year || '') ? 1 : -1);
          const cards = [];
          for (let i = 0; i < items.length; i += 1) cards.push(cardFor(items[i]));
          return [createRow({ title: 'New', count: cards.length, items: cards })];
        }
        if (tab === 'search') {
          const cards = [];
          for (let i = 0; i < demoRows.length; i += 1) {
            const row = demoRows[i];
            for (let j = 0; j < row.items.length; j += 1) cards.push(cardFor(row.items[j]));
          }
          return [createRow({ title: 'Search', count: cards.length, items: cards })];
        }
        if (tab === 'settings') {
          const rows = [];
          for (let i = 0; i < demoRows.length; i += 1) {
            const row = demoRows[i];
            const cards = [];
            for (let j = 0; j < row.items.length; j += 1) cards.push(cardFor(row.items[j]));
            rows.push(createRow({ title: row.title, count: cards.length, items: cards }));
          }
          return rows;
        }
        const rows = [];
        for (let i = 0; i < demoRows.length; i += 1) {
          const row = demoRows[i];
          const cards = [];
          for (let j = 0; j < row.items.length; j += 1) cards.push(cardFor(row.items[j]));
          rows.push(createRow({ title: row.title, count: cards.length, items: cards }));
        }
        return rows;
      };

      const renderTab = (tab: string) => {
        currentTab = tab;
        screen.setSubtitle(subtitleFor(tab));
        renderInto(screen.content, buildRows(tab));
        // renderInto replaced the cards the manager was tracking: re-collect
        // and re-focus so the remote keeps working after a tab switch. No-op
        // on the initial render, which runs before the manager is created.
        if (focusManager) focusManager.focusFirst();
      };

      renderInto(deps.mount, [screen.root]);
      renderTab('home');

      // Bottom bar wiring: click switches the tab and moves the current marker.
      // Guarded: environments without querySelector (smoke mini-DOM) skip it.
      const tabsBar = typeof document.querySelector === 'function' ? document.querySelector('.omp-tabs') : null;
      if (tabsBar) {
        const buttons = tabsBar.querySelectorAll('button');
        for (let i = 0; i < buttons.length; i += 1) {
          const btn = buttons[i];
          const tabName = btn.getAttribute('data-tab') || 'home';
          // Mark the button as focusable so the focus manager (rooted at
          // document.body below) can reach the tab bar with the remote.
          btn.setAttribute('data-focusable', '');
          const handler = () => {
            renderTab(tabName);
            for (let j = 0; j < buttons.length; j += 1) {
              const other = buttons[j];
              if ((other.getAttribute('data-tab') || 'home') === tabName) other.classList.add('omp-tab--current');
              else other.classList.remove('omp-tab--current');
            }
          };
          btn.addEventListener('click', handler);
          // The bar lives outside the replaced mount, so its listeners must
          // be removed explicitly when the module stops.
          cleanups.push(() => btn.removeEventListener('click', handler));
        }
      }

      if (ctx.capabilities.focusNavigation) {
        const manager = createFocusManager({
          // Rooted at document.body: the static .omp-tabs bar lives outside
          // screen.content, and rooting here makes its buttons reachable
          // (they carry the data-focusable attribute set above). #app
          // precedes the bar in the DOM, so focusFirst() still lands on the
          // first content card.
          root: document.body,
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
        rows: buildRows(currentTab).length,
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
