import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createKeyController } from '../src/keys.ts';

type FakeKey = {
  keyCode: number;
  repeat?: boolean;
  ctrlKey?: boolean;
  metaKey?: boolean;
  preventDefault(): void;
};

test('handlers receive (action, event), so the engine repeat flag is reachable', () => {
  const listeners: { type: string; fn: (event: FakeKey) => void }[] = [];
  const target = {
    addEventListener: (type: string, fn: (event: FakeKey) => void) => {
      listeners.push({ type, fn });
    },
    removeEventListener: () => undefined,
  };

  const controller = createKeyController(target as unknown as Window, { preventDefault: true });
  const seen: { action: string; event: FakeKey }[] = [];
  const off = controller.on('back', (action, event) => {
    seen.push({ action, event: event as unknown as FakeKey });
  });

  let fired = 0;
  for (let i = 0; i < listeners.length; i += 1) {
    if (listeners[i].type === 'keydown') {
      listeners[i].fn({ keyCode: 461, repeat: true, preventDefault: () => undefined });
      fired += 1;
    }
  }
  assert.equal(fired, 1);
  assert.equal(seen.length, 1);
  assert.equal(seen[0].action, 'back');
  // A hook that wants the repeat flag must get it in the second argument: the
  // first one is the action, so a handler declared as (event) alone reads
  // String.prototype.repeat instead and never sees auto-repeat at all.
  assert.equal(seen[0].event.repeat, true);

  off();
  controller.dispose();
});
