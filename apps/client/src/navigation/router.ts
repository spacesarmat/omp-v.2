// Navigation router (app shell plan Task 4, decision 5). Pure state
// machine in the spirit of splash/phase.ts: subscription-based, no DOM,
// deterministic. The route table doubles as the nav item order
// (ROUTE_IDS), so the NavBar renders from the same source of truth.
//
// v1 semantics (plan Task 4):
// - go(id): push the current route, switch, notify. Same route or an id
//   outside the table: no-op (no state change, no notification).
// - back(): pop the stack; empty stack: no-op (desktop Escape / TV back
//   key call this).
// - No URL/history integration: the shell is a single bundle rendered by
//   native hosts (splash TZ section 2); the browser history API stays
//   unused in v1.
//
// Chromium 53 baseline: no optional chaining, no nullish coalescing,
// Array.prototype.indexOf instead of includes (repo rule).

export type RouteId = 'catalog' | 'new' | 'mine' | 'remote' | 'settings';

// Nav order (owner live decision 2026-12-25, TV design iteration):
// Моё / Каталог / Новинки / Пульт / Настройки. (The previous order —
// Каталог / Новинки / Моё / Пульт / Настройки — was design spec
// Extension 2, owner-approved 2026-12-08; reordered by the owner.)
// 'catalog' remains DEFAULT_ROUTE: the app still OPENS on the catalog;
// only the nav item order changes.
export const ROUTE_IDS: RouteId[] = [
  'mine',
  'catalog',
  'new',
  'remote',
  'settings',
];

const DEFAULT_ROUTE: RouteId = 'catalog';

export interface Router {
  current(): RouteId;
  go(id: RouteId): void;
  back(): void;
  subscribe(listener: (route: RouteId) => void): () => void;
}

export function createRouter(initial?: RouteId): Router {
  let currentRoute: RouteId =
    initial && ROUTE_IDS.indexOf(initial) !== -1 ? initial : DEFAULT_ROUTE;
  const stack: RouteId[] = [];
  const listeners: Array<(route: RouteId) => void> = [];

  function emit(): void {
    for (let i = 0; i < listeners.length; i += 1) {
      const listener = listeners[i];
      if (listener) {
        listener(currentRoute);
      }
    }
  }

  return {
    current() {
      return currentRoute;
    },
    go(id: RouteId) {
      // Runtime validation: callers are typed, but a bad id from a future
      // bridge must not corrupt the route state.
      if (ROUTE_IDS.indexOf(id) === -1) {
        return;
      }
      if (id === currentRoute) {
        return;
      }
      stack.push(currentRoute);
      currentRoute = id;
      emit();
    },
    back() {
      if (stack.length === 0) {
        return;
      }
      const previous = stack.pop();
      if (previous === undefined) {
        return;
      }
      currentRoute = previous;
      emit();
    },
    subscribe(listener: (route: RouteId) => void) {
      listeners.push(listener);
      let removed = false;
      return () => {
        if (removed) {
          return;
        }
        removed = true;
        const index = listeners.indexOf(listener);
        if (index !== -1) {
          listeners.splice(index, 1);
        }
      };
    },
  };
}