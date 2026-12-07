import { test } from 'node:test';
import assert from 'node:assert/strict';
import { ModuleRegistry } from '../src/index.ts';
import type { AppModule, ModuleContext } from '../src/index.ts';

const noopContext = {} as ModuleContext;

function makeModule(id: string, requires?: string[], platforms: 'all' | string[] = 'all'): AppModule {
  const module: AppModule = {
    manifest: {
      id,
      name: id,
      version: '0.0.0',
      platforms: platforms as AppModule['manifest']['platforms'],
      requires,
    },
    start: () => {
      /* используется только для проверки порядка и валидации id */
    },
  };
  return module;
}

test('модули стартуют в порядке зависимостей', async () => {
  const registry = new ModuleRegistry();
  const calls: string[] = [];
  const track = (id: string, requires?: string[]): AppModule => ({
    manifest: { id, name: id, version: '0.0.0', platforms: 'all', requires },
    start: () => {
      calls.push(id);
    },
  });

  registry.register(track('player', ['catalog', 'network']));
  registry.register(track('network'));
  registry.register(track('catalog', ['network']));
  registry.register(track('ui'));

  const report = await registry.startAll('webos', () => noopContext);

  assert.deepEqual(report.failed, []);
  assert.equal(report.started.length, 4);
  assert.ok(calls.indexOf('network') < calls.indexOf('catalog'));
  assert.ok(calls.indexOf('catalog') < calls.indexOf('player'));
  assert.ok(calls.indexOf('network') < calls.indexOf('player'));
});

test('циклическая зависимость — это ошибка конфигурации', () => {
  const registry = new ModuleRegistry();
  const a = makeModule('a', ['b']);
  const b = makeModule('b', ['a']);
  registry.register(a);
  registry.register(b);

  assert.throws(() => registry.resolveOrder('android-phone'), /dependency cycle/);
});

test('неизвестная зависимость — ошибка конфигурации', () => {
  const registry = new ModuleRegistry();
  registry.register(makeModule('player', ['missing']));
  assert.throws(() => registry.resolveOrder('android-phone'), /unknown module "missing"/);
});

test('модуль, недоступный на платформе, не запускается и не ломает зависимости', async () => {
  const registry = new ModuleRegistry();
  const started: string[] = [];

  const androidOnly: AppModule = {
    manifest: { id: 'cast', name: 'cast', version: '0.0.0', platforms: ['android-phone', 'android-tv'] },
    start: () => {
      started.push('cast');
    },
  };
  const common: AppModule = {
    manifest: { id: 'ui', name: 'ui', version: '0.0.0', platforms: 'all' },
    start: () => {
      started.push('ui');
    },
  };

  registry.register(androidOnly);
  registry.register(common);

  const report = await registry.startAll('webos', () => noopContext);
  assert.deepEqual(report.started, ['ui']);
  assert.deepEqual(started, ['ui']);
});

test('дубликат id модуля запрещён', () => {
  const registry = new ModuleRegistry();
  registry.register(makeModule('ui'));
  assert.throws(() => registry.register(makeModule('ui')), /duplicate module id/);
});

test('падение start у одного модуля не останавливает остальные', async () => {
  const registry = new ModuleRegistry();
  registry.register({
    manifest: { id: 'broken', name: 'broken', version: '0.0.0', platforms: 'all' },
    start: () => {
      throw new Error('boom');
    },
  });
  registry.register(makeModule('ui'));

  const report = await registry.startAll('tizen', () => noopContext);
  assert.deepEqual(report.started, ['ui']);
  assert.equal(report.failed.length, 1);
  assert.equal(report.failed[0]?.id, 'broken');
});

test('failed required dependency blocks its dependents', async () => {
  const registry = new ModuleRegistry();
  const calls: string[] = [];

  registry.register({
    manifest: { id: 'home', name: 'home', version: '0.0.0', platforms: 'all' },
    start: () => {
      calls.push('home');
      throw new Error('home boom');
    },
  });
  registry.register({
    manifest: { id: 'shell', name: 'shell', version: '0.0.0', platforms: 'all', requires: ['home'] },
    start: () => {
      calls.push('shell');
    },
  });
  registry.register({
    manifest: { id: 'kiosk', name: 'kiosk', version: '0.0.0', platforms: 'all', requires: ['shell'] },
    start: () => {
      calls.push('kiosk');
    },
  });

  const report = await registry.startAll('tizen', () => noopContext);
  assert.deepEqual(calls, ['home']);
  assert.deepEqual(report.started, []);
  assert.deepEqual(report.failed.map((entry) => entry.id), ['home']);
  assert.deepEqual(report.skipped, [
    { id: 'shell', reason: 'dependency-failed:home' },
    { id: 'kiosk', reason: 'dependency-failed:shell' },
  ]);
});

test('registerAll is atomic: rejected batch leaves no partial registrations', () => {
  const registry = new ModuleRegistry();
  const batch = [makeModule('atomic-a'), makeModule('atomic-b'), makeModule('atomic-a')];
  assert.throws(() => registry.registerAll(batch), /duplicate module id "atomic-a"/);
  assert.equal(registry.size(), 0);

  // A retry of the same logical batch now succeeds instead of colliding with
  // leftovers the failed attempt would previously have committed.
  registry.registerAll([makeModule('atomic-a'), makeModule('atomic-b')]);
  assert.equal(registry.size(), 2);
});

test('stopAll reports modules whose cleanup failed', async () => {
  const registry = new ModuleRegistry();
  const clean: AppModule = {
    manifest: { id: 'clean', name: 'clean', version: '0.0.0', platforms: 'all' },
    start: () => {},
  };
  const stubborn: AppModule = {
    manifest: { id: 'stubborn', name: 'stubborn', version: '0.0.0', platforms: 'all' },
    start: () => {},
    stop: () => {
      throw new Error('cleanup boom');
    },
  };
  registry.register(clean);
  registry.register(stubborn);

  const failedIds = await registry.stopAll();
  assert.deepEqual(failedIds, ['stubborn']);
});

test('stopAll with a platform releases in the reverse of dependency order', async () => {
  const registry = new ModuleRegistry();
  const order: string[] = [];
  const node = (id: string, requires?: string[]): AppModule => ({
    manifest: { id, name: id, version: '0.0.0', platforms: 'all', requires },
    start: () => {},
    stop: () => {
      order.push(id);
    },
  });

  // Registered leaf-first on purpose: the reverse release order must come from
  // the dependency graph, not from a registration order that happens to help.
  registry.register(node('leaf', ['middle', 'provider']));
  registry.register(node('middle', ['provider']));
  registry.register(node('provider'));

  const failedIds = await registry.stopAll('webos');

  assert.deepEqual(failedIds, []);
  assert.deepEqual(order, ['leaf', 'middle', 'provider']);
});

test('stopAll releases everything when the module graph cannot resolve', async () => {
  const registry = new ModuleRegistry();
  const order: string[] = [];
  const node = (id: string, requires?: string[]): AppModule => ({
    manifest: { id, name: id, version: '0.0.0', platforms: 'all', requires },
    start: () => {},
    stop: () => {
      order.push(id);
    },
  });
  registry.register(node('loop-a', ['loop-b']));
  registry.register(node('loop-b', ['loop-a']));

  // A cycle makes the dependency order unresolvable. That must never block a
  // shutdown: fall back to reverse registration order and release every module.
  const failedIds = await registry.stopAll('webos');

  assert.deepEqual(failedIds, []);
  assert.deepEqual(order, ['loop-b', 'loop-a']);
});

test('stopAll also releases modules this platform filters out', async () => {
  const registry = new ModuleRegistry();
  const order: string[] = [];
  const node = (id: string, platforms: 'all' | string[]): AppModule => ({
    manifest: { id, name: id, version: '0.0.0', platforms },
    start: () => {},
    stop: () => {
      order.push(id);
    },
  });
  registry.register(node('android-cast', ['android-phone', 'android-tv']));
  registry.register(node('ui', 'all'));

  // resolveOrder leaves out what this platform filters out; a release pass may
  // not decide that a cleanup is skipped, so those modules are released too.
  const failedIds = await registry.stopAll('webos');

  assert.deepEqual(failedIds, []);
  assert.equal(order.length, 2);
  assert.ok(order.indexOf('ui') >= 0);
  assert.ok(order.indexOf('android-cast') >= 0);
});

test('stopAll releases a filtered-out module whose id collides with Object.prototype', async () => {
  const registry = new ModuleRegistry();
  const order: string[] = [];
  const node = (id: string, platforms: 'all' | string[]): AppModule => ({
    manifest: { id, name: id, version: '0.0.0', platforms },
    start: () => {},
    stop: () => {
      order.push(id);
    },
  });

  // "toString" is a legal module id (validation only rejects blank ones), so an
  // existence check written as an object property would see the inherited
  // function and silently drop this module from the release pass.
  registry.register(node('toString', ['android-phone']));
  registry.register(node('ui', 'all'));

  const failedIds = await registry.stopAll('webos');

  assert.deepEqual(failedIds, []);
  assert.deepEqual(order, ['ui', 'toString']);
});
