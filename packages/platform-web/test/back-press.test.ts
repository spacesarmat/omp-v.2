import { test } from 'node:test';
import assert from 'node:assert/strict';
import { createBackPressCounter } from '../src/keys.ts';
import type { BackPressCounter } from '../src/keys.ts';

// The clock is injected so press intervals are exact, not wall-clock dependent.
function clocked(): { counter: BackPressCounter; setTime: (ms: number) => void } {
  let nowMs = 0;
  const counter = createBackPressCounter({ now: () => nowMs });
  return { counter, setTime: (ms: number) => (nowMs = ms) };
}

test('a held Back key never reaches the exit confirmation (no event.repeat)', () => {
  const { counter, setTime } = clocked();
  // Older TV engines (Chromium 56) do not set KeyboardEvent.repeat, so the
  // auto-repeat stream arrives as ordinary events every ~30ms.
  assert.equal(counter.press(), 'first');
  for (let tick = 30; tick <= 1500; tick += 30) {
    setTime(tick);
    assert.equal(counter.press({ repeat: false } as KeyboardEvent), 'repeat', `tick ${tick}`);
  }
});

test('an engine that flags auto-repeat is ignored regardless of spacing', () => {
  const { counter, setTime } = clocked();
  assert.equal(counter.press(), 'first');
  setTime(1000);
  assert.equal(counter.press({ repeat: true } as KeyboardEvent), 'repeat');
  setTime(1400);
  assert.equal(counter.press({ repeat: true } as KeyboardEvent), 'repeat');
});

test('two deliberate presses inside the exit window confirm the exit', () => {
  const { counter, setTime } = clocked();
  assert.equal(counter.press(), 'first');
  setTime(1200);
  assert.equal(counter.press(), 'second');
  // Disarmed after confirming: a third press starts a new prompt instead of
  // exiting again (the exit request may have been cancelled by the user).
  setTime(1600);
  assert.equal(counter.press(), 'first');
});

test('presses further apart than the exit window do not confirm', () => {
  const { counter, setTime } = clocked();
  assert.equal(counter.press(), 'first');
  setTime(2500);
  assert.equal(counter.press(), 'first');
});

test('one physical Tizen press that arrives twice counts once', () => {
  const { counter, setTime } = clocked();
  // keydown keyCode 10009 and the tizenhwkey event for the same press.
  assert.equal(counter.press({ keyCode: 10009 } as KeyboardEvent), 'first');
  setTime(10);
  assert.equal(counter.press(), 'repeat');
});

test('a flagged repeat and the duplicate that echoes it never confirm the exit', () => {
  const { counter, setTime } = clocked();
  assert.equal(counter.press(), 'first');
  setTime(1000);
  // The engine flags this one as auto-repeat of the key held since t=0...
  assert.equal(counter.press({ repeat: true } as KeyboardEvent), 'repeat');
  setTime(1010);
  // ...and the tizenhwkey echo arrives 10 ms later. The echo is measured against
  // that repeat, not against the press a second before, so a single hold cannot
  // land as the confirming press.
  assert.equal(counter.press(), 'repeat');
});

test('reset forgets the armed prompt when Back navigates instead', () => {
  const { counter, setTime } = clocked();
  assert.equal(counter.press(), 'first');
  counter.reset();
  setTime(500);
  assert.equal(counter.press(), 'first');
});
