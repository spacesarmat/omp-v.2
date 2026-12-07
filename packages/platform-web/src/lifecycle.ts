/**
 * Жизненный цикл ТВ-приложения.
 *
 * Особенности платформ:
 *  - Tizen присылает событие tizenhwkey с keyName "back" (а не клавиатурный код);
 *  - webOS прячет приложение при переключении входа (visibilitychange);
 *  - на обеих платформах полезно знать, когда приложение ушло в фон, чтобы
 *    остановить воспроизведение и снять таймеры.
 */
export type LifecycleState = 'visible' | 'hidden' | 'focus' | 'blur' | 'hardwareBack' | 'terminating';

export type LifecycleHandler = (state: LifecycleState) => void;

export interface Lifecycle {
  on(handler: LifecycleHandler): () => void;
  /** Текущее состояние (для поздних подписчиков). */
  state(): LifecycleState;
  dispose(): void;
}

interface TizenWindow extends Window {
  tizen?: unknown;
}

interface WebOSWindow extends Window {
  webOS?: unknown;
}

export function createLifecycle(target: Window, documentRef?: Document): Lifecycle {
  const doc = documentRef ? documentRef : target.document;
  const handlers: LifecycleHandler[] = [];
  // Initialize from the real document state: the adapter may be created while
  // the page is already hidden, and a late subscriber must not see 'visible'.
  let current: LifecycleState = doc.visibilityState === 'hidden' ? 'hidden' : 'visible';

  const emit = (state: LifecycleState) => {
    current = state;
    // Iterate a snapshot: a handler may unsubscribe during dispatch (for
    // example on 'terminating'). Splicing the live array shifts the next entry
    // onto the current index and the loop would skip it; the membership check
    // skips entries removed before their turn.
    const snapshot = handlers.slice();
    for (let i = 0; i < snapshot.length; i += 1) {
      const handler = snapshot[i];
      if (!handler) continue;
      if (handlers.indexOf(handler) === -1) continue;
      handler(state);
    }
  };

  const onVisibility = () => {
    emit(doc.visibilityState === 'hidden' ? 'hidden' : 'visible');
  };
  const onFocus = () => emit('focus');
  const onBlur = () => emit('blur');
  const onPageHide = (event: PageTransitionEvent) => {
    // pagehide fires both on a real unload and when the runtime parks the page
    // in cache and may restore it later (event.persisted === true). Only a
    // non-restorable unload is a close; the cached case is just a background.
    // Otherwise consumers that release resources on 'terminating' strand a
    // rendered screen without their handlers after restoration.
    const persisted = event.persisted === true;
    emit(persisted ? 'hidden' : 'terminating');
  };

  const onTizenHwKey = (event: Event) => {
    const keyName = (event as Event & { keyName?: string }).keyName;
    if (keyName === 'back') emit('hardwareBack');
  };

  target.addEventListener('focus', onFocus);
  target.addEventListener('blur', onBlur);
  target.addEventListener('pagehide', onPageHide);
  doc.addEventListener('visibilitychange', onVisibility);

  const tizenWindow = target as TizenWindow;
  if (typeof tizenWindow.tizen !== 'undefined') {
    target.addEventListener('tizenhwkey', onTizenHwKey as EventListener);
  }

  return {
    on(handler) {
      handlers.push(handler);
      return () => {
        const index = handlers.indexOf(handler);
        if (index >= 0) handlers.splice(index, 1);
      };
    },
    state() {
      return current;
    },
    dispose() {
      handlers.length = 0;
      target.removeEventListener('focus', onFocus);
      target.removeEventListener('blur', onBlur);
      target.removeEventListener('pagehide', onPageHide);
      doc.removeEventListener('visibilitychange', onVisibility);
      target.removeEventListener('tizenhwkey', onTizenHwKey as EventListener);
    },
  };
}

/** Проверка, что мы на Tizen (window.tizen доступен). */
export function isTizen(target: Window): boolean {
  return typeof (target as TizenWindow).tizen !== 'undefined';
}

/** Проверка, что мы на webOS (window.webOS доступен). */
export function isWebOS(target: Window): boolean {
  return typeof (target as WebOSWindow).webOS !== 'undefined';
}
