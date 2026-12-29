import { describe, expect, it } from 'vitest';
import {
  DEFAULT_CATALOG_SETTINGS,
  ROW_COUNT_OPTIONS,
  PAGE_SIZE_OPTIONS,
  normalizeCatalogSettings,
  pagesPerLoad,
} from './catalog-settings';

describe('normalizeCatalogSettings', () => {
  it('keeps valid stored values', () => {
    expect(normalizeCatalogSettings({ rowCount: 10, pageSize: 40 })).toEqual({
      rowCount: 10,
      pageSize: 40,
    });
  });

  it('falls back to defaults for missing or invalid values', () => {
    expect(normalizeCatalogSettings(null)).toEqual(DEFAULT_CATALOG_SETTINGS);
    expect(normalizeCatalogSettings({ rowCount: 7, pageSize: 30 })).toEqual(
      DEFAULT_CATALOG_SETTINGS,
    );
    expect(normalizeCatalogSettings({ rowCount: '10' })).toEqual(DEFAULT_CATALOG_SETTINGS);
  });

  it('option lists include the defaults', () => {
    expect(ROW_COUNT_OPTIONS).toContain(DEFAULT_CATALOG_SETTINGS.rowCount);
    expect(PAGE_SIZE_OPTIONS).toContain(DEFAULT_CATALOG_SETTINGS.pageSize);
  });
});

describe('pagesPerLoad', () => {
  it('maps cards per load to TMDB pages of 20', () => {
    expect(pagesPerLoad(20)).toBe(1);
    expect(pagesPerLoad(40)).toBe(2);
    expect(pagesPerLoad(60)).toBe(3);
    expect(pagesPerLoad(5)).toBe(1);
  });
});
