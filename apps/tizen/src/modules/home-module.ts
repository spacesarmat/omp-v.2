import type { AppModule } from '@omp/core';
import { createCard, createFocusManager, createRow, createScreen, el, renderInto } from '@omp/ui-web';
import type { FocusManager, Toast } from '@omp/ui-web';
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
  let focusManager: FocusManager | null = null;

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

      // TODO(i18n): English placeholders until the locale catalog is wired
      // in - see docs/tasks/i18n.md
      const hero = el('div', { className: 'omp-tizen-hero' }, [
        el('div', { className: 'omp-tizen-hero__kicker', text: 'Welcome' }),
        el('div', { className: 'omp-tizen-hero__title', text: 'Everything you watch, in one place' }),
        el('div', {
          className: 'omp-tizen-hero__hint',
          text: 'Use the remote: arrows to navigate, OK to open',
        }),
      ]);

      const onSelect = (title: string) => {
        ctx.events.emit('nav:changed', { screen: title });
        // TODO(i18n): see docs/tasks/i18n.md
        if (toast) toast.show('Opening: ' + title);
      };

      // Content depends on the selected tab. The bottom bar is static in
      // index.html so it shows before the bundle runs; this module keeps it
      // in sync and re-renders content when a tab is clicked.
      let currentTab = 'home';
      let rowCount = 0;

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
        // TODO(i18n): default row titles come from the Russian demo data -
        // see docs/tasks/i18n.md
        if (tab === 'new' || tab === 'search') {
          // The demo data has no year field yet, so 'new' is a flat list of
          // every demo item (a year-sort would be a no-op).
          const cards = [];
          for (let i = 0; i < demoRows.length; i += 1) {
            const row = demoRows[i];
            for (let j = 0; j < row.items.length; j += 1) cards.push(cardFor(row.items[j]));
          }
          return [createRow({ title: tab === 'new' ? 'New' : 'Search', count: cards.length, items: cards })];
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
        const rows = buildRows(tab);
        rowCount = rows.length;
        renderInto(screen.content, tab === 'home' ? [hero].concat(rows) : rows);
        // renderInto replaced the cards the manager was tracking: re-collect
        // and re-focus so the remote keeps working after a tab switch. No-op
        // on the initial render, which runs before the manager is created.
        if (focusManager) focusManager.focusFirst();
      };

      renderInto(deps.mount, [screen.root]);
      renderTab('home');

      // Bottom bar wiring: click switches the tab and moves the current
      // marker. Guarded: environments without querySelector (smoke mini-DOM)
      // skip it. The bar lives outside the replaced mount, so every handler
      // is stored and removed in stop() through cleanups.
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
          cleanups.push(() => btn.removeEventListener('click', handler));
        }
      }

      if (ctx.capabilities.focusNavigation) {
        // Rooted at document.body so the static .omp-tabs bar (outside #app)
        // is reachable by the remote; #app precedes the bar in the DOM, so
        // focusFirst() still lands on the first content card.
        const manager = createFocusManager({ root: document.body });
        focusManager = manager;
        cleanups.push(() => manager.dispose());
        cleanups.push(platform.keys.on('left', () => manager.move('left')));
        cleanups.push(platform.keys.on('right', () => manager.move('right')));
        cleanups.push(platform.keys.on('up', () => manager.move('up')));
        cleanups.push(platform.keys.on('down', () => manager.move('down')));
        manager.focusFirst();
      }

      ctx.log.info('home rendered', { rows: rowCount, tab: currentTab, platform: ctx.platform.id });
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
