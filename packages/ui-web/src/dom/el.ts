/** Опции создания DOM-узла. */
export interface ElementOptions {
  className?: string;
  text?: string;
  title?: string;
  attrs?: Record<string, string>;
  style?: Record<string, string>;
}

export type Child = Node | string | null | undefined | false;

/**
 * Минимальный хелпер вместо фреймворка: на ТВ-браузерах (Chromium 56)
 * тяжёлые фреймворки дорого стоят и по размеру, и по памяти.
 */
export function el<K extends keyof HTMLElementTagNameMap>(
  tag: K,
  options?: ElementOptions,
  children?: Child[],
): HTMLElementTagNameMap[K] {
  const node = document.createElement(tag);
  const opts = options ? options : {};

  if (opts.className) node.className = opts.className;
  if (opts.text !== undefined) node.textContent = opts.text;
  if (opts.title) node.title = opts.title;

  if (opts.attrs) {
    const keys = Object.keys(opts.attrs);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      const value = key ? opts.attrs[key] : undefined;
      if (key && value !== undefined) node.setAttribute(key, value);
    }
  }

  if (opts.style) {
    const keys = Object.keys(opts.style);
    for (let i = 0; i < keys.length; i += 1) {
      const key = keys[i];
      const value = key ? opts.style[key] : undefined;
      if (key && value !== undefined) node.style.setProperty(key, value);
    }
  }

  if (children) {
    for (let i = 0; i < children.length; i += 1) {
      const child = children[i];
      if (child === null || child === undefined || child === false) continue;
      node.appendChild(typeof child === 'string' ? document.createTextNode(child) : child);
    }
  }

  return node;
}

/** Удаляет все дочерние узлы. */
export function clear(node: HTMLElement): void {
  while (node.firstChild) node.removeChild(node.firstChild);
}
