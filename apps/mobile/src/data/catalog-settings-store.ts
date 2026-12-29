// Persistence of the catalog-only settings (owner 2026-12-29): one JSON
// record in AsyncStorage; unreadable/corrupt data falls back to defaults.
import AsyncStorage from '@react-native-async-storage/async-storage';
import {
  DEFAULT_CATALOG_SETTINGS,
  normalizeCatalogSettings,
  type CatalogSettings,
} from './catalog-settings';

export const CATALOG_SETTINGS_STORAGE_KEY = 'omp.catalog.settings.v1';

export async function loadCatalogSettings(): Promise<CatalogSettings> {
  try {
    const raw = await AsyncStorage.getItem(CATALOG_SETTINGS_STORAGE_KEY);
    if (raw === null) {
      return DEFAULT_CATALOG_SETTINGS;
    }
    return normalizeCatalogSettings(JSON.parse(raw));
  } catch {
    return DEFAULT_CATALOG_SETTINGS;
  }
}

export async function saveCatalogSettings(settings: CatalogSettings): Promise<void> {
  await AsyncStorage.setItem(CATALOG_SETTINGS_STORAGE_KEY, JSON.stringify(settings));
}
