/**
 * Публичный API UI-кита для ТВ-браузеров.
 *
 * Стили подключаются отдельно (packages/ui-web/src/styles/*.css) и собираются
 * в общий styles.css при сборке приложения.
 */
export { el, clear } from './dom/el.ts';
export type { Child, ElementOptions } from './dom/el.ts';

export { createFocusManager } from './focus/focus-manager.ts';
export type { Direction, FocusManager, FocusManagerOptions } from './focus/focus-manager.ts';

export { createCard } from './components/card.ts';
export type { CardOptions } from './components/card.ts';

export { createRow } from './components/row.ts';
export type { RowOptions } from './components/row.ts';

export { createScreen, renderInto } from './components/screen.ts';
export type { Screen, ScreenOptions } from './components/screen.ts';

export { createToast } from './components/toast.ts';
export type { Toast, ToastOptions } from './components/toast.ts';
