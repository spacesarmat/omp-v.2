import { el } from '../dom/el.ts';

export interface RowOptions {
  title: string;
  /** Карточки или любые другие фокусируемые элементы. */
  items: HTMLElement[];
  /** Показывать счётчик справа от заголовка. */
  count?: number;
}

/**
 * Горизонтальный ряд контента. Скроллится фокусом (см. focus-manager)
 * и колесом/свайпом на эмуляторах.
 */
export function createRow(options: RowOptions): HTMLElement {
  const heading = el('div', { className: 'omp-row__heading' }, [
    el('h2', { className: 'omp-row__title', text: options.title }),
  ]);
  if (typeof options.count === 'number') {
    heading.appendChild(el('span', { className: 'omp-row__count', text: String(options.count) }));
  }

  const track = el('div', { className: 'omp-row__track', attrs: { role: 'list' } }, options.items);

  return el('section', { className: 'omp-row' }, [heading, track]);
}
