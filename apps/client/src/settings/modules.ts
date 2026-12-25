// Module settings registry (mechanics TZ 2.2, owner decision 2026-12-10:
// «для каждого подключаемого модуля, в которых есть настройки, будет своё
// место»). The Settings screen renders one section per entry; the section
// body is a per-module component chosen by id in SettingsScreen. Adding an
// integration with settings = one entry here + its section component.

export interface SettingsModule {
  id: string;
  // i18n key of the section title (ru/en parity enforced by i18n.test).
  titleKey: string;
}

export const SETTINGS_MODULES: SettingsModule[] = [
  { id: 'tmdb', titleKey: 'settings.module.tmdb' },
  { id: 'torrserver', titleKey: 'settings.module.torrserver' },
];