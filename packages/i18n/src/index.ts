/** @omp/i18n — public API. Chromium-53 safe: no async/await, ?., ??, class
 * fields or object spread anywhere in this package (docs/tasks/i18n.md §1). */

export type { PluralRule, Direction, LocalePack, LocaleInfo, I18n, ValidateResult } from './types.ts';
export { interpolate, extractPlaceholders } from './interpolate.ts';
export { pluralBucket, pluralKey } from './plural.ts';
export { validatePack } from './validate.ts';
export { createCatalog } from './catalog.ts';
export { normalizeTag, matchSystem } from './resolve.ts';
