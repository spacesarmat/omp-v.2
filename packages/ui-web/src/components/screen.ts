import { clear, el } from '../dom/el.ts';

export interface ScreenOptions {
  title: string;
  subtitle?: string;
}

export interface Screen {
  root: HTMLElement;
  content: HTMLElement;
  setSubtitle(text: string): void;
}

/**
 * Каркас экрана: заголовок + прокручиваемая область контента.
 * Экран не знает, что в нём будет — модули наполняют content.
 */
export function createScreen(options: ScreenOptions): Screen {
  const subtitle = el('p', { className: 'omp-screen__subtitle', text: options.subtitle ? options.subtitle : '' });

  const header = el('header', { className: 'omp-screen__header' }, [
    el('h1', { className: 'omp-screen__title', text: options.title }),
    subtitle,
  ]);

  const content = el('main', { className: 'omp-screen__content' });
  const root = el('div', { className: 'omp-screen' }, [header, content]);

  return {
    root,
    content,
    setSubtitle(text: string) {
      subtitle.textContent = text;
    },
  };
}

/** Полная замена содержимого контейнера. */
export function renderInto(container: HTMLElement, nodes: HTMLElement[]): void {
  clear(container);
  for (let i = 0; i < nodes.length; i += 1) {
    const node = nodes[i];
    if (node) container.appendChild(node);
  }
}
