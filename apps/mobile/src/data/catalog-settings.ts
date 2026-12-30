// Catalog-only settings (owner 2026-12-29): «Каталог и подборки» block in
// the Настройки tab. Pure model + helpers (no storage import, so tests run
// in plain Node); persistence lives in catalog-settings-store.ts.
export interface CatalogSettings {
  /** Posters shown in one «В тренде» rail (TMDB returns 20 per page). */
  rowCount: number;
  /** Cards loaded per feed load in Фильмы/Сериалы/Люди (multiple of 20). */
  pageSize: number;
}

export const TMDB_PAGE_SIZE = 20;
export const ROW_COUNT_OPTIONS = [8, 10, 12, 16, 20];
export const PAGE_SIZE_OPTIONS = [20, 40, 60];
export const DEFAULT_CATALOG_SETTINGS: CatalogSettings = {
  rowCount: 20,
  pageSize: 20,
};

/** Accepts stored/partial data; anything not in the option lists → default. */
export function normalizeCatalogSettings(raw: unknown): CatalogSettings {
  const src = (raw ?? {}) as { rowCount?: unknown; pageSize?: unknown };
  const rowCount =
    typeof src.rowCount === 'number' && ROW_COUNT_OPTIONS.includes(src.rowCount)
      ? src.rowCount
      : DEFAULT_CATALOG_SETTINGS.rowCount;
  const pageSize =
    typeof src.pageSize === 'number' && PAGE_SIZE_OPTIONS.includes(src.pageSize)
      ? src.pageSize
      : DEFAULT_CATALOG_SETTINGS.pageSize;
  return { rowCount, pageSize };
}

/** TMDB pages fetched per feed load - TMDB pages are a fixed 20 items. */
export function pagesPerLoad(pageSize: number): number {
  return Math.max(1, Math.ceil(pageSize / TMDB_PAGE_SIZE));
}
