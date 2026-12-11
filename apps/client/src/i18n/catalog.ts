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
    'catalog.tab.all': 'Все',
    'catalog.tab.films': 'Фильмы',
    'catalog.tab.series': 'Сериалы',
    'catalog.tab.filters': 'Фильтры',
    'catalog.rail.popular': 'Популярные',
    'catalog.rail.watching': 'Смотрят сейчас',
    'catalog.rail.upcoming': 'Ожидаемые',
    'catalog.rail.best': 'Лучшие',
    'catalog.rail.trending': 'В тренде',
    'catalog.rail.moviesPopular': 'Популярные фильмы',
    'catalog.rail.seriesPopular': 'Популярные сериалы',
    'catalog.rail.nowPlaying': 'Сейчас в кино',
    'catalog.rail.comingSoon': 'Скоро в кино',
    'catalog.rail.onTv': 'Сейчас на ТВ',
    'catalog.rail.airingToday': 'Сегодня в эфире',
    'catalog.rail.topRatedMovies': 'Фильмы с высоким рейтингом',
    'catalog.rail.topRatedSeries': 'Сериалы с высоким рейтингом',
    'catalog.search': 'Поиск',
    'catalog.state.loading': 'Загружаем…',
    'catalog.state.error': 'Не удалось загрузить',
    'catalog.state.retry': 'Повторить',
    'catalog.state.empty': 'Каталог пуст',
    'catalog.meta.watching': 'смотрят',
    'catalog.meta.airing': 'Сейчас в эфире',
    'catalog.nokey.title': 'Каталог не подключён',
    'catalog.nokey.hint':
      'Добавьте ключ TMDB в настройках — рельсы заполнятся реальными данными.',
    'catalog.nokey.action': 'Открыть настройки',
    'settings.language': 'Язык',
    'settings.language.ru': 'Русский',
    'settings.language.en': 'English',
    'settings.module.tmdb': 'TMDB',
    'settings.tmdb.hint':
      'Read access token (v4) или API key (v3). Ключ хранится только на устройстве.',
    'settings.tmdb.key': 'Ключ API',
    'settings.tmdb.check': 'Проверить',
    'settings.tmdb.checking': 'Проверяем…',
    'settings.tmdb.ok': 'Ключ принят',
    'settings.tmdb.fail': 'Ключ не принят',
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
    'catalog.tab.all': 'All',
    'catalog.tab.films': 'Films',
    'catalog.tab.series': 'Series',
    'catalog.tab.filters': 'Filters',
    'catalog.rail.popular': 'Popular',
    'catalog.rail.watching': 'Watching now',
    'catalog.rail.upcoming': 'Upcoming',
    'catalog.rail.best': 'Top rated',
    'catalog.rail.trending': 'Trending',
    'catalog.rail.moviesPopular': 'Popular movies',
    'catalog.rail.seriesPopular': 'Popular series',
    'catalog.rail.nowPlaying': 'In cinemas',
    'catalog.rail.comingSoon': 'Coming soon',
    'catalog.rail.onTv': 'On TV now',
    'catalog.rail.airingToday': 'Airing today',
    'catalog.rail.topRatedMovies': 'Top-rated movies',
    'catalog.rail.topRatedSeries': 'Top-rated series',
    'catalog.search': 'Search',
    'catalog.state.loading': 'Loading…',
    'catalog.state.error': 'Could not load',
    'catalog.state.retry': 'Retry',
    'catalog.state.empty': 'The catalog is empty',
    'catalog.meta.watching': 'watching',
    'catalog.meta.airing': 'Airing now',
    'catalog.nokey.title': 'The catalog is not connected',
    'catalog.nokey.hint':
      'Add your TMDB key in Settings — the rails will fill with real data.',
    'catalog.nokey.action': 'Open Settings',
    'settings.language': 'Language',
    'settings.language.ru': 'Russian',
    'settings.language.en': 'English',
    'settings.module.tmdb': 'TMDB',
    'settings.tmdb.hint':
      'Read access token (v4) or API key (v3). The key is stored on the device only.',
    'settings.tmdb.key': 'API key',
    'settings.tmdb.check': 'Check',
    'settings.tmdb.checking': 'Checking…',
    'settings.tmdb.ok': 'Key accepted',
    'settings.tmdb.fail': 'Key rejected',
  },
};