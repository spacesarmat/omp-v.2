/**
 * Клавиатура и пульт.
 *
 * Коды клавиш на ТВ различаются между платформами, поэтому все «магические»
 * числа собраны в одном месте. Приложение работает с действиями (back, left,
 * playPause...), а не с кодами.
 */
export type KeyAction =
  | 'back'
  | 'exit'
  | 'up'
  | 'down'
  | 'left'
  | 'right'
  | 'enter'
  | 'playPause'
  | 'channelUp'
  | 'channelDown'
  | 'red'
  | 'green'
  | 'yellow'
  | 'blue';

const KEY_MAP: Record<number, KeyAction> = {
  8: 'back', // Backspace (эмуляторы, Android)
  13: 'enter',
  37: 'left',
  38: 'up',
  39: 'right',
  40: 'down',
  461: 'back', // webOS
  10009: 'back', // Tizen
  179: 'playPause',
  415: 'playPause', // webOS Play (conventional remote)
  19: 'playPause', // webOS Pause (conventional remote)
  427: 'channelUp',
  428: 'channelDown',
  // webOS color keys are the same as Tizen's (LG docs: Red 403, Green 404, Yellow 405, Blue 406).
  403: 'red',
  404: 'green',
  405: 'yellow',
  406: 'blue',
};

export type KeyHandler = (action: KeyAction, event: KeyboardEvent) => void;

export interface KeyController {
  /** Подписка на действие. Возвращает функцию отписки. */
  on(action: KeyAction, handler: KeyHandler): () => void;
  /** Подписка на любое действие. */
  onAny(handler: KeyHandler): () => void;
  /** Включает/выключает перехват (например, на время ввода текста). */
  setEnabled(enabled: boolean): void;
  dispose(): void;
}

export function actionForKeyCode(code: number): KeyAction | null {
  const action = KEY_MAP[code];
  return action ? action : null;
}

/**
 * Глобальный перехват клавиш. Один слушатель на документ — дешевле, чем
 * по одному на каждый компонент, и не ломается при перерисовке DOM.
 */
export function createKeyController(target: Window, options?: { preventDefault?: boolean }): KeyController {
  const prevent = options && options.preventDefault === true;
  const handlers: { action: KeyAction | '*'; handler: KeyHandler }[] = [];
  let enabled = true;

  const listener = (event: KeyboardEvent) => {
    if (!enabled) return;
    // 19 is also Ctrl+S in a browser: ignore it when a modifier is held.
    if (event.keyCode === 19 && (event.ctrlKey || event.metaKey)) return;
    const action = actionForKeyCode(event.keyCode);
    if (!action) return;
    // Кнопки навигации не должны скроллить страницу — фокус двигаем сами.
    // Enter is never cancelled while interception is on: canceling keydown also
    // cancels the native activation (click) of the focused element, which broke
    // tab buttons on webOS. Cards cancel Enter themselves in their own handler,
    // so they do not get activated twice.
    if (prevent && action !== 'enter') event.preventDefault();

    // Iterate a snapshot: a handler may unsubscribe during dispatch. Splicing
    // the live array shifts the next entry onto the current index and the loop
    // would skip it even though that subscription is still active; the
    // membership check skips entries removed before their turn.
    const snapshot = handlers.slice();
    for (let i = 0; i < snapshot.length; i += 1) {
      const entry = snapshot[i];
      if (!entry) continue;
      if (handlers.indexOf(entry) === -1) continue;
      if (entry.action !== '*' && entry.action !== action) continue;
      entry.handler(action, event);
    }
  };

  target.addEventListener('keydown', listener);

  return {
    on(action, handler) {
      handlers.push({ action, handler });
      return () => {
        const index = handlers.findIndex((entry) => entry.handler === handler && entry.action === action);
        if (index >= 0) handlers.splice(index, 1);
      };
    },
    onAny(handler) {
      handlers.push({ action: '*', handler });
      return () => {
        const index = handlers.findIndex((entry) => entry.handler === handler && entry.action === '*');
        if (index >= 0) handlers.splice(index, 1);
      };
    },
    setEnabled(next) {
      enabled = next;
    },
    dispose() {
      handlers.length = 0;
      target.removeEventListener('keydown', listener);
    },
  };
}

/**
 * Outcome of one Back event for the "press Back twice to exit" confirmation.
 * 'repeat' - not a press (auto-repeat of a held key, or a duplicate event);
 * 'first'  - the press that arms the prompt; 'second' - the press that exits.
 */
export type BackPressOutcome = 'repeat' | 'first' | 'second';

export interface BackPressCounter {
  press(event?: KeyboardEvent): BackPressOutcome;
  /** Forgets the armed prompt (used when Back navigates instead of exiting). */
  reset(): void;
}

/**
 * Counts distinct Back presses for the exit confirmation.
 *
 * Two clocks, and that is the whole point:
 *  - a held key emits a repeat stream (every ~30ms), and on Tizen one physical
 *    press can arrive as both a keydown and a tizenhwkey event; every event
 *    refreshes the event clock, so nothing inside such a stream counts as a press;
 *  - only an event that arrives after minGapMs counts, and it arms/uses the
 *    exit window (exitWindowMs) separately.
 * Older TV engines (Chromium 56) do not implement KeyboardEvent.repeat, which is
 * why the interval is checked even when the flag is missing.
 */
export function createBackPressCounter(options?: {
  exitWindowMs?: number;
  minGapMs?: number;
  now?: () => number;
}): BackPressCounter {
  const exitWindowMs = options && typeof options.exitWindowMs === 'number' ? options.exitWindowMs : 2000;
  const minGapMs = options && typeof options.minGapMs === 'number' ? options.minGapMs : 300;
  const clock = options && typeof options.now === 'function' ? options.now : () => Date.now();
  let armed = false;
  let firstPressAt = 0;
  let lastEventAt = Number.NEGATIVE_INFINITY;

  return {
    press(event?: KeyboardEvent): BackPressOutcome {
      const now = clock();
      const gapMs = now - lastEventAt;
      // Every event refreshes the event clock first, including one the engine
      // already flags as auto-repeat: otherwise the duplicate that follows it
      // (a tizenhwkey echo) is measured against an old timestamp and can pass
      // the interval check as if it were a fresh press.
      lastEventAt = now;
      if (event && event.repeat === true) return 'repeat';
      if (gapMs < minGapMs) return 'repeat';
      if (armed && now - firstPressAt < exitWindowMs) {
        armed = false;
        return 'second';
      }
      armed = true;
      firstPressAt = now;
      return 'first';
    },
    reset(): void {
      armed = false;
    },
  };
}
