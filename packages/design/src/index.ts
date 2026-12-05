/**
 * Рантайм-хелперы дизайн-системы.
 *
 * Сами токены генерируются из packages/design/tokens/*.json в CSS-переменные
 * (`npm run tokens`). Здесь — только небольшие функции, которым нужен доступ
 * к переменным из JS (canvas, измерения, динамическая тема).
 */
export interface ThemeTokens {
  [key: string]: string | ThemeTokens;
}

export interface FlatTokens {
  [path: string]: string;
}

/** Полное имя CSS-переменной для пути токена: "color.brand" -> "--omp-color-brand". */
export function cssVarName(path: string): string {
  return '--omp-' + path.split('.').join('-');
}

/** Разворачивает вложенный объект токенов в плоский словарь "путь -> значение". */
export function flattenTokens(tokens: ThemeTokens, prefix?: string): FlatTokens {
  const base = prefix ? prefix : '';
  const result: FlatTokens = {};
  const keys = Object.keys(tokens);
  for (let i = 0; i < keys.length; i += 1) {
    const key = keys[i];
    if (!key) continue;
    const value = tokens[key];
    const path = base ? base + '.' + key : key;
    if (typeof value === 'string') {
      result[path] = value;
    } else if (value) {
      const nested = flattenTokens(value, path);
      const nestedKeys = Object.keys(nested);
      for (let j = 0; j < nestedKeys.length; j += 1) {
        const nestedKey = nestedKeys[j];
        if (nestedKey) result[nestedKey] = nested[nestedKey] as string;
      }
    }
  }
  return result;
}

/** CSS-текст с переменными (без селектора). */
export function toCssDeclarations(tokens: FlatTokens): string {
  const paths = Object.keys(tokens).sort();
  let css = '';
  for (let i = 0; i < paths.length; i += 1) {
    const path = paths[i];
    if (!path) continue;
    css += '  ' + cssVarName(path) + ': ' + tokens[path] + ';\n';
  }
  return css;
}

/** Применяет набор токенов к элементу (обычно document.documentElement). */
export function applyCssTokens(target: HTMLElement, tokens: FlatTokens): void {
  const paths = Object.keys(tokens);
  for (let i = 0; i < paths.length; i += 1) {
    const path = paths[i];
    if (!path) continue;
    const value = tokens[path];
    if (value === undefined) continue;
    target.style.setProperty(cssVarName(path), value);
  }
}

/** Читает значение токена из вычисленных стилей. */
export function readCssToken(name: string, target?: HTMLElement | null): string {
  const element = target ? target : document.documentElement;
  return getComputedStyle(element).getPropertyValue(cssVarName(name)).trim();
}

/** Переключает тему платформы через атрибут data-platform на <html>. */
export function applyPlatformTheme(platformId: string, root?: HTMLElement | null): void {
  const element = root ? root : document.documentElement;
  element.setAttribute('data-platform', platformId);
}
