/** System locale detection per platform: explicit choice → system → 'en'.
 * The core only normalizes a tag; each platform supplies its raw value. */

export function normalizeTag(raw: string | undefined | null): string {
  if (!raw) return '';
  // BCP-47-ish: take language (+ region if present), lowercase language part only.
  const parts = String(raw).replace(/_/g, '-').split('-');
  if (parts.length === 0) return '';
  let tag = parts[0].toLowerCase();
  if (parts.length > 1 && /^[a-zA-Z]{2}$/.test(parts[1])) {
    tag += '-' + parts[1].toUpperCase();
  }
  return tag;
}

/** Match a system tag to an available pack code: exact → language prefix → 'en'. */
export function matchSystem(tag: string, availableCodes: string[]): string {
  if (availableCodes.indexOf(tag) >= 0) return tag;
  const lang = tag.split('-')[0];
  for (const code of availableCodes) {
    if (code.split('-')[0] === lang) return code;
  }
  return 'en';
}
