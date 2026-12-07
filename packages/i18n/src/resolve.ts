/** System locale detection per platform: explicit choice → system → 'en'.
 * The core only normalizes a tag; each platform supplies its raw value. */

export function normalizeTag(raw: string | undefined | null): string {
  if (!raw) return '';
  // BCP-47-ish: language(-script)?(-region)?, lowercased language part with
  // canonical script and region casing. Script subtags (zh-Hans, zh-Hant-TW)
  // and numeric regions (es-419) are kept so pack codes CODE_RE accepts stay
  // selectable from a normalized system tag; anything else stays lowercased.
  const parts = String(raw).replace(/_/g, '-').split('-');
  if (parts.length === 0 || !parts[0]) return '';
  let tag = parts[0].toLowerCase();
  for (let i = 1; i < parts.length; i += 1) {
    const sub = parts[i];
    if (!sub) continue;
    if (/^[a-zA-Z]{4}$/.test(sub)) {
      // script subtag: canonical form is title case (Hans, Hant, Latn)
      tag += '-' + sub.charAt(0).toUpperCase() + sub.slice(1).toLowerCase();
    } else if (/^[a-zA-Z]{2}$/.test(sub)) {
      // 2-letter region subtag: canonical form is upper case
      tag += '-' + sub.toUpperCase();
    } else if (/^[0-9]{3}$/.test(sub)) {
      // numeric region subtag (UN M.49, e.g. 419 = Latin American Spanish)
      tag += '-' + sub;
    } else {
      // variants and anything else: keep, lowercased
      tag += '-' + sub.toLowerCase();
    }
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
