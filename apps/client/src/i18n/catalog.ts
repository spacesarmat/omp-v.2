// i18n catalogs (app shell plan Task 3, decision 4). Keys are ASCII
// dot-notation (Chromium 53-safe, grep-friendly); values are the only
// localized text. English is the fallback locale (owner principle: repo
// language policy). No interpolation in v1 (decision 4): values are plain
// strings; add a format step only when a screen needs parameters.
//
// The ru/en key sets are kept in parity by a test (i18n.test.ts), so every
// new key must be added to BOTH locales in the same change.
//
// app.tagline is intentionally NOT here (ruling, app shell plan Task 3):
// the tagline is splash content rendered by the Splash component, and the
// skeleton screens do not display it.

import type { Language } from '../settings/settings';

type Catalog = Record<string, string>;

export const catalogs: Record<Language, Catalog> = {
  ru: {
    'nav.label': 'Разделы',
    'nav.catalog': 'Каталог',
    'nav.new': 'Новинки',
    'nav.mine': 'Моё',
    'nav.remote': 'Пульт',
    'nav.settings': 'Настройки',
    'fab.mine': 'МОЁ',
    'screen.stub': 'Раздел в разработке',
    'settings.language': 'Язык',
    'settings.language.ru': 'Русский',
    'settings.language.en': 'English',
  },
  en: {
    'nav.label': 'Sections',
    'nav.catalog': 'Catalog',
    'nav.new': 'New',
    'nav.mine': 'My',
    'nav.remote': 'Remote',
    'nav.settings': 'Settings',
    'fab.mine': 'My',
    'screen.stub': 'This section is in development',
    'settings.language': 'Language',
    'settings.language.ru': 'Russian',
    'settings.language.en': 'English',
  },
};