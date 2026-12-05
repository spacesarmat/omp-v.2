import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createLifecycle } from '../src/lifecycle.ts';

type FakeEvent = { persisted?: boolean };
type FakeListener = (event?: FakeEvent) => void;

function bind(store: Record<string, FakeListener[]>, type: string, listener: FakeListener): void {
  const bucket = store[type] ? store[type] : [];
  bucket.push(listener);
  store[type] = bucket;
}

function fire(store: Record<string, FakeListener[]>, type: string, event: FakeEvent): void {
  const bucket = store[type] ? store[type] : [];
  for (let i = 0; i < bucket.length; i += 1) {
    const listener = bucket[i];
    if (listener) listener(event);
  }
}

test('pagehide with a restorable document is a background, not a close', () => {
  const store: Record<string, FakeListener[]> = {};
  const target = {
    document: {
      visibilityState: 'visible',
      addEventListener: (type: string, listener: FakeListener) => bind(store, type, listener),
      removeEventListener: () => undefined,
    },
    addEventListener: (type: string, listener: FakeListener) => bind(store, type, listener),
    removeEventListener: () => undefined,
  };

  const lifecycle = createLifecycle(target as unknown as Window);
  const seen: string[] = [];
  const off = lifecycle.on((state) => {
    seen.push(state);
  });

  // Parked in cache and restorable: consumers must keep resources alive.
  fire(store, 'pagehide', { persisted: true });
  assert.equal(lifecycle.state(), 'hidden');

  // Non-restorable unload: this is the real close.
  fire(store, 'pagehide', { persisted: false });
  assert.equal(lifecycle.state(), 'terminating');

  assert.deepEqual(seen, ['hidden', 'terminating']);

  off();
  lifecycle.dispose();
});
