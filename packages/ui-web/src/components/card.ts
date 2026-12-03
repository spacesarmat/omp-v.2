import { el } from '../dom/el.ts';

export interface CardOptions {
  title: string;
  subtitle?: string;
  badge?: string;
  /** URL постера. Пока показывается заглушка с инициалами. */
  image?: string;
  /** Карточка 16:9 вместо постера 2:3. */
  wide?: boolean;
  onSelect?: (title: string) => void;
}

/**
 * Карточка контента — базовая единица интерфейса на ТВ.
 * Фокусируется, реагирует на Enter и клик (эмулятор/мышь).
 */
export function createCard(options: CardOptions): HTMLElement {
  const title = options.title;

  const art = el('div', { className: 'omp-card__art' });
  if (options.image) {
    art.style.backgroundImage = 'url("' + options.image + '")';
    art.classList.add('omp-card__art--image');
  } else {
    art.appendChild(el('span', { className: 'omp-card__initial', text: title.charAt(0).toUpperCase() }));
  }

  const meta: HTMLElement[] = [
    el('div', { className: 'omp-card__title', text: title }),
  ];
  if (options.subtitle) meta.push(el('div', { className: 'omp-card__subtitle', text: options.subtitle }));

  const children: HTMLElement[] = [art];
  if (options.badge) children.push(el('span', { className: 'omp-card__badge', text: options.badge }));
  children.push(el('div', { className: 'omp-card__meta' }, meta));

  const card = el(
    'div',
    {
      className: 'omp-card' + (options.wide ? ' omp-card--wide' : ''),
      attrs: {
        'data-focusable': '',
        role: 'button',
        tabindex: '0',
        'aria-label': options.subtitle ? title + ', ' + options.subtitle : title,
      },
    },
    children,
  );

  const select = () => {
    if (options.onSelect) options.onSelect(title);
  };

  card.addEventListener('click', select);
  card.addEventListener('keydown', (event) => {
    if (event.keyCode === 13 || event.keyCode === 32) {
      event.preventDefault();
      select();
    }
  });

  return card;
}
