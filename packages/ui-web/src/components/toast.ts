import { el } from '../dom/el.ts';

export interface ToastOptions {
  /** Длительность показа по умолчанию, мс. */
  durationMs?: number;
}

export interface Toast {
  show(message: string, durationMs?: number): void;
  dispose(): void;
}

/**
 * Всплывающее уведомление (например, «Нажмите назад ещё раз для выхода»).
 * Живёт поверх приложения и не участвует в навигации фокусом.
 */
export function createToast(host: HTMLElement, options?: ToastOptions): Toast {
  const defaultDuration = options && options.durationMs ? options.durationMs : 2500;
  const node = el('div', {
    className: 'omp-toast',
    attrs: { role: 'status', 'aria-live': 'polite', 'data-focusable-skip': '' },
  });
  host.appendChild(node);

  let timer: ReturnType<typeof setTimeout> | null = null;

  return {
    show(message: string, durationMs?: number) {
      // `renderInto(host, ...)` calls `clear(host)`, so the first screen render
      // detaches the toast. Re-attaching here keeps the node visible: without it
      // the confirmation hint (e.g. webOS Back - «press again to exit») would
      // never be seen. `Node.contains` is DOM Level 2 Core, so it is available
      // in the webOS baseline (Chromium 53).
      if (!host.contains(node)) host.appendChild(node);
      node.textContent = message;
      node.classList.add('omp-toast--visible');
      if (timer) clearTimeout(timer);
      timer = setTimeout(() => {
        node.classList.remove('omp-toast--visible');
        timer = null;
      }, durationMs ? durationMs : defaultDuration);
    },
    dispose() {
      if (timer) clearTimeout(timer);
      if (node.parentNode) node.parentNode.removeChild(node);
    },
  };
}
