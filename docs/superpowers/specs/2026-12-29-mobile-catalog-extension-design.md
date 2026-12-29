# Расширение каталога mobile: People-карточка, трейлер, похожее, избранное, AuthModal

Статус: черновик, ожидает одобрения владельца (2026-12-29).
Предыдущий дизайн: `2026-12-28-catalog-redesign-design.md` (утверждён); эта фаза — его явный non-goal список.

## Intent

Функциональное расширение потока каталога mobile-клиента: карточка человека, встроенный трейлер, ряд «похожее», избранное (локальное) и AuthModal для handoff `auth_failed` вместо тупикового сообщения. Внешний вид — та же Apple TV-система (tokens, bottom-sheet геометрия, focus-стиль).

## Решения владельца (эта фаза)

- **Избранное:** локально на устройстве (AsyncStorage-сет ключей `kind:id`); backend-контрактов нет, офлайн-работа.
- **Трейлер:** встроенный плеер (не внешний YouTube).

## Goals

1. **People-карточка:** тап по человеку в режиме «Люди» → `PersonDetailScreen` (фото, имя, biography, ряд «Известно по» из movie_credits как чипы; тап по чипу → media detail). Данные: mobile-only маппер через `client.get('/person/{id}', { append_to_response: 'movie_credits' })`; core `apps/client` не трогаем (паттерн `tmdb-people.ts`).
2. **Трейлер:** кнопка «Трейлер» на media detail (скрыта, если нет трейлеров) → `TrailerSheet` (bottom-sheet, геометрия паттерна WatchSheet/panelZone): встроенный плеер через `react-native-webview` с YouTube iframe-embed (`https://www.youtube.com/embed/<key>`); fallback-кнопка «Открыть в YouTube» (`Linking`).
3. **Похожее:** ряд «Похожее» на media detail из TMDB `similar`; тап → detail поверх (стек, см. Approaches).
4. **Избранное:** heart-toggle на media detail (accent-fill когда активно); хранимый record на избранное = `{key, kind, id, title, poster, year, rating}` (решение билдера: display-данные рядом с ключом — вкладка «Моё» рендерится офлайн и без TMDB-ключа, без batch-fetch на рендер); вкладка «Моё» показывает ряд избранных тайлов из локальных records (пустое состояние «Пока пусто»); демо-стаб «Моё» заменяется реальным списком (остальные стабы не трогаем).
5. **AuthModal для `auth_failed`:** при handoff-401 в detail/WatchSheet открыть существующий `AuthModal` для источника; `onSubmit` = `saveCredentialsAndRetry` (SecretStore, ADR-018); успех → один retry handoff; провал → ошибка внутри модалки (существующая). Оркестрация (решение билдера): pending magnet + sourceId держит CatalogDetailScreen; AuthModal рендерится ВНУТРИ detail (не App-инстанс — исключает navigate('home')-побочку и threading через HomeScreen/CatalogScreen); onSubmit = `saveCredentialsAndRetry` (SecretStore, ADR-018); connected → закрыть модалку и повторно вызвать `addMagnetToSource` один раз с теми же cancellation guards; провал → ошибка внутри модалки (существующая).

## Non-goals

- Backend-контракты, `apps/client` core, web/TV клиент.
- Синк избранного, извлечение YouTube-стримов (ToS), скачивание видео.
- Остальные демо-стабы («Новинки», «Пульт»), hero backdrop w342→w780.
- Изменение контрактов `parsersSearch.ts` / `detailWatch.ts` / `torrentHandoff.ts`.

## Ограничения

- **Новая зависимость:** `react-native-webview@17.2.0` — MIT; new-architecture-only, требует RN 0.80+; RN 0.89 Android протестирован (release notes 2026-12-23); autolinking; `INTERNET` в манифесте уже есть; embed только https (`originWhitelist`). Обоснование: встроенный плеер без извлечения стримов возможен только через WebView-embed.
- Тесты: unit на новую чистую логику (person/detail-маппинг, videos/similar-маппинг, favorites-set); vitest/tsc/eslint зелёные обязательны; device smoke S21.
- UTF-8/LF; tokens-only; fixed-RU строки по конвенции экранов; ADR-023 hygiene (сообщения upstream в UI не показывать).

## Approaches

- **Плеер:** (a) `react-native-webview` + YouTube iframe-embed — **выбран** (владелец: встроенный; ToS-безопасно). (b) `react-native-video` — отклонён: требует прямой стрим-URL, YouTube их не отдаёт. (c) внешний `Linking` — отклонён владельцем.
- **Избранное:** AsyncStorage-сет (выбор владельца) vs backend-аккаунт — отклонён (новые контракты, объём).
- **Стек detail→detail/person:** единственный detail-overlay рендерит стек чипов (Back.pop) — **выбран**; vs вложенная App-навигация — отклонена (generation-логика навигации уже есть для одного overlay; стек держит BackHandler в одном месте).
- **Videos/similar:** расширить `fetchMediaDetail` append_to_response до `credits,videos,similar` и добавить поля `MediaDetail.trailerKey` + `similar: Chip[]`; person-кредиты маппятся тем же чип-маппером.

## Решения билдера (мои, не владельца)

- `TrailerSheet` переиспользует геометрию WatchSheet (panelZone box-none, scrim absolute-fill, cap-паттерн не нужен).
- Heart — чистый RN-view (без иконочных библиотек), accent-fill при активе, `accessibilityRole` + label.
- Ряд «Моё» переиспользует существующий row-tile.
- WebView: `javaScriptEnabled` (embed требует), `originWhitelist ['https://www.youtube.com']`, без cookies/storage.
- Trailer-key: первый видео-тип `Trailer` с `site: 'YouTube'`; нет такого — кнопка скрыта.
- Person-чипы: kind из `media_type` в movie_credits (movie/tv), fallback по null.
- Капы рядов «Известно по» / «Похожее» = 10 (паттерн DETAIL_CAST_LIMIT); stack dedup: подряд-одинаковый chip не пушится дважды.
- Loading/error-состояния person/similar/videos: те же паттерны, что в detail (skeleton/centerBlock), fixed-RU.

## Что остаётся билдеру

- Точная семантика стека (detail→person→detail, dedup подряд-одных), лимит ряда «Известно по»/«Похожее» (кап как DETAIL_CAST_LIMIT), поведение heart при отсутствии ключа TMDB (n/a: избранное не зависит от ключа).