// Router tests (app shell plan Task 4). Pure state machine in the spirit
// of splash/phase.ts: no DOM, subscription-based, deterministic.

import { describe, expect, it, vi } from 'vitest';
import { ROUTE_IDS, createRouter } from './router';
import type { RouteId } from './router';

describe('createRouter', () => {
  it('starts on catalog', () => {
    expect(createRouter().current()).toBe('catalog');
  });

  it('honours a valid initial route', () => {
    expect(createRouter('settings').current()).toBe('settings');
  });

  it('falls back to catalog for an invalid initial route', () => {
    expect(createRouter('nope' as unknown as RouteId).current()).toBe(
      'catalog',
    );
  });

  it('go changes the route and notifies subscribers', () => {
    const router = createRouter();
    const seen: RouteId[] = [];
    router.subscribe((route) => seen.push(route));
    router.go('new');
    expect(router.current()).toBe('new');
    expect(seen).toEqual(['new']);
  });

  it('go to the current route is a no-op', () => {
    const router = createRouter();
    const fn = vi.fn();
    router.subscribe(fn);
    router.go('catalog');
    expect(fn).not.toHaveBeenCalled();
    expect(router.current()).toBe('catalog');
  });

  it('go to an unknown route is a no-op', () => {
    const router = createRouter();
    const fn = vi.fn();
    router.subscribe(fn);
    router.go('nope' as unknown as RouteId);
    expect(fn).not.toHaveBeenCalled();
    expect(router.current()).toBe('catalog');
  });

  it('back returns to the previous route through the stack', () => {
    const router = createRouter();
    router.go('new');
    router.go('settings');
    expect(router.current()).toBe('settings');
    router.back();
    expect(router.current()).toBe('new');
    router.back();
    expect(router.current()).toBe('catalog');
  });

  it('back with an empty stack is a no-op', () => {
    const router = createRouter();
    const fn = vi.fn();
    router.subscribe(fn);
    router.back();
    expect(fn).not.toHaveBeenCalled();
    expect(router.current()).toBe('catalog');
  });

  it('unsubscribe stops notifications', () => {
    const router = createRouter();
    const fn = vi.fn();
    const unsubscribe = router.subscribe(fn);
    router.go('new');
    unsubscribe();
    router.go('mine');
    expect(fn).toHaveBeenCalledTimes(1);
  });
});

describe('ROUTE_IDS', () => {
  it('lists the five nav routes in nav order', () => {
    expect(ROUTE_IDS).toEqual([
      'catalog',
      'new',
      'mine',
      'remote',
      'settings',
    ]);
  });
});