/** {param} interpolation. Missing param → placeholder kept and a one-time warning
 * per key (the caller logs it; see catalog.ts). No other syntax is supported. */

const PLACEHOLDER = /\{([a-zA-Z][a-zA-Z0-9]*)\}/g;

export function extractPlaceholders(template: string): string[] {
  const names: string[] = [];
  let m = PLACEHOLDER.exec(template);
  while (m !== null) {
    if (names.indexOf(m[1]) < 0) names.push(m[1]);
    m = PLACEHOLDER.exec(template);
  }
  return names;
}

export function interpolate(
  template: string,
  params: Record<string, string | number> | undefined,
  onMissing?: (name: string) => void,
): string {
  if (params === undefined) return template;
  let out = '';
  let cursor = 0;
  const re = new RegExp(PLACEHOLDER.source, 'g');
  let m = re.exec(template);
  while (m !== null) {
    out += template.slice(cursor, m.index);
    const value = params[m[1]];
    if (value === undefined || value === null) {
      // keep the placeholder exactly as written and report it once
      out += m[0];
      if (onMissing) onMissing(m[1]);
    } else {
      out += String(value);
    }
    cursor = m.index + m[0].length;
    m = re.exec(template);
  }
  out += template.slice(cursor);
  return out;
}
