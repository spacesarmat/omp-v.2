export type Direction = 'left' | 'right' | 'up' | 'down';

export interface FocusManagerOptions {
  /** Контейнер, внутри которого ищем фокусируемые элементы. */
  root: HTMLElement;
  /** Селектор фокусируемых элементов. */
  selector?: string;
  /** Вызывается после смены фокуса. */
  onChange?: (element: HTMLElement) => void;
}

export interface FocusManager {
  /** Переводит фокус на первый элемент. */
  focusFirst(): void;
  focusElement(element: HTMLElement): void;
  current(): HTMLElement | null;
  /** Двигает фокус. Возвращает true, если фокус изменился. */
  move(direction: Direction): boolean;
  /** Пересобирает список фокусируемых элементов (после перерисовки). */
  refresh(): void;
  dispose(): void;
}

interface Box {
  left: number;
  top: number;
  right: number;
  bottom: number;
  width: number;
  height: number;
}

const centerX = (box: Box) => (box.left + box.right) / 2;
const centerY = (box: Box) => (box.top + box.bottom) / 2;

/**
 * Пространственная навигация фокусом для ТВ.
 *
 * Алгоритм: среди видимых элементов выбираем ближайший в нужном направлении,
 * штрафуя смещение по перпендикулярной оси. Этого достаточно для сеток и
 * горизонтальных рядов и не требует знания структуры DOM.
 */
export function createFocusManager(options: FocusManagerOptions): FocusManager {
  const root = options.root;
  const selector = options.selector ? options.selector : '[data-focusable]';
  const onChange = options.onChange;
  let elements: HTMLElement[] = [];
  let focused: HTMLElement | null = null;

  const collect = (): HTMLElement[] => {
    const nodes = root.querySelectorAll(selector);
    const result: HTMLElement[] = [];
    for (let i = 0; i < nodes.length; i += 1) {
      const node = nodes[i];
      if (!node) continue;
      const element = node as HTMLElement;
      if (element.hasAttribute('disabled')) continue;
      const box = element.getBoundingClientRect();
      if (box.width === 0 && box.height === 0) continue;
      result.push(element);
    }
    return result;
  };

  const setFocused = (element: HTMLElement) => {
    focused = element;
    try {
      element.focus();
    } catch (error) {
      /* старые прошивки могут не дать фокус — не критично */
    }
    element.scrollIntoView({ block: 'nearest', inline: 'center' });
    if (onChange) onChange(element);
  };

  const nearest = (from: HTMLElement, direction: Direction): HTMLElement | null => {
    const fromBox = from.getBoundingClientRect();
    const fx = centerX(fromBox);
    const fy = centerY(fromBox);
    let best: HTMLElement | null = null;
    let bestScore = Number.POSITIVE_INFINITY;

    for (let i = 0; i < elements.length; i += 1) {
      const candidate = elements[i];
      if (!candidate || candidate === from) continue;
      const box = candidate.getBoundingClientRect();
      if (box.width === 0 && box.height === 0) continue;

      const dx = centerX(box) - fx;
      const dy = centerY(box) - fy;

      let primary = 0;
      let secondary = 0;
      if (direction === 'left' && dx < 0) {
        primary = -dx;
        secondary = Math.abs(dy);
      } else if (direction === 'right' && dx > 0) {
        primary = dx;
        secondary = Math.abs(dy);
      } else if (direction === 'up' && dy < 0) {
        primary = -dy;
        secondary = Math.abs(dx);
      } else if (direction === 'down' && dy > 0) {
        primary = dy;
        secondary = Math.abs(dx);
      } else {
        continue;
      }

      // Штраф за смещение по перпендикулярной оси: элементы «в строке» выигрывают.
      const score = primary + secondary * 4;
      if (score < bestScore) {
        bestScore = score;
        best = candidate;
      }
    }

    return best;
  };

  return {
    focusFirst() {
      elements = collect();
      const first = elements[0];
      if (first) setFocused(first);
    },
    focusElement(element) {
      setFocused(element);
    },
    current() {
      return focused;
    },
    move(direction) {
      if (elements.length === 0) elements = collect();
      // Sync with the real DOM focus first: the user may move focus with Tab
      // after focusFirst(), which leaves the stored `focused` stale and the
      // next arrow press would search from the wrong element. Only trust
      // activeElement while it is inside root; otherwise keep the stored one.
      const active = document.activeElement as HTMLElement | null;
      if (active && root.contains(active)) focused = active;
      const from = focused ? focused : active;
      if (!from) {
        this.focusFirst();
        return true;
      }
      const next = nearest(from, direction);
      if (!next) return false;
      setFocused(next);
      return true;
    },
    refresh() {
      elements = collect();
    },
    dispose() {
      elements = [];
      focused = null;
    },
  };
}
