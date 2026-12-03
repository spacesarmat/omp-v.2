/** Public types of @omp/i18n — mirrored one-to-one by Kotlin/Swift contracts. */

export type PluralRule = 'ru' | 'en' | 'one-other' | 'none';
export type Direction = 'ltr' | 'rtl';

export interface LocalePack {
  schema: 1;
  code: string;
  name: string;
  englishName: string;
  direction: Direction;
  version: number;
  author?: string;
  pluralRule: PluralRule;
  strings: Record<string, string>;
}

export interface LocaleInfo {
  code: string;
  name: string;
  englishName: string;
  builtin: boolean;
}

export interface I18n {
  locale(): string;
  setLocale(code: string): void;
  t(key: string, params?: Record<string, string | number>): string;
  available(): LocaleInfo[];
  addPack(pack: LocalePack): void;
  removePack(code: string): void;
}

export interface ValidateResult {
  ok: boolean;
  errors: string[];
  pack?: LocalePack;
}
