# Карточка материала каталога (дизайн, утверждён в чате 2026-12-28, «Приступай»)

## Намерение
Тап по карточке в «Каталог» (режимы Фильмы/Сериалы/В тренде) открывает полноэкранное окно описания как инфо-страница TMDB; кнопка «Смотреть» ищет раздачу через парсеры и передаёт магнит в активный TorrServer. UI-потребитель для уже реализованных `parsersSearch.ts` / `torrentHandoff.ts`.

## Цели
- Полноэкранный экран: backdrop/постер, название + оригинальное, год/дата, рейтинг, жанры, overview, актёры топ-10; для TV - сезоны/эпизоды.
- «Смотреть»: `searchParsers` (реестр биллинга → fan-out) по оригинальному названию → список раздач внутри экрана (название, размер, seeds, парсер) → тап по результату с магнитом → `addMagnetToSource` в активный источник → текстовый фидбек.
- Закрытие: кнопка «Назад» в шапке + аппаратная кнопка Android (BackHandler, только когда окно открыто).

## Не-цели
- Люди (карточка человека) - отложены.
- Трейлер/Похожее/Избранное - не делаем.
- Плеер - TorrServer воспроизводит сам; не интегрируем.
- AuthModal для `auth_failed` - только сообщение (модал у App-уровня; проводка - follow-up).
- Пагинация результатов поиска - follow-up (кап 200/парсер уже есть).

## Ограничения
- apps/client core не трогаем (решение владельца 2026-12-25); id извлекаем из `Chip.key` (`kind:id`).
- Без новых зависимостей (react-navigation отклонён: state-навигация уже есть).
- Сервисы `parsersSearch`/`torrentHandoff` переиспользуем как есть (тесты есть, PR #91).
- Русский текст хардкодом (паттерн CatalogScreen); i18n не требуется.

## Подходы
- **A (выбран):** fullscreen-окно поверх каталога (state в CatalogScreen); зависимости пробрасываются пропсами App → HomeScreen → CatalogScreen → DetailScreen (billing, ensureStorage/ensureSecrets, discovery из существующих memoized-сеамов App - без двойной конструкции keychain).
- B: bottom-sheet модал - отклонён: длинный контент, «новое окно» = экран.
- C: react-navigation stack - отклонён: новая зависимость ради state-переключения.
- D: кнопки-заглушки - отклонены: владелец выбрал «с кнопками», сервисы уже готовы.

## Решения (зона билдера)
- `data/tmdb-details.ts`: `client.get('/movie/{id}'|'/tv/{id}', {append_to_response:'credits'})` → чистая `mapDetailInfo`; хелпер изображения backdrop w780 / poster w342 от `TMDB_IMAGE_BASE`.
- `chipRefFromKey(chip): {kind, id} | null` - чистый разбор `Chip.key`.
- Запрос поиска: `original_title || title`.
- Сортировка: `defaultSortKey` + `sortResults` (spec §4 parsers-search).
- Outcomes → сообщения: added → «Добавлено в TorrServer»; auth_failed → «Нужна авторизация источника TorrServer»; no_source → «Нет активного TorrServer-источника»; failed → «Не удалось добавить раздачу»; wiring null → «Сервисы недоступны».
- Тесты (vitest): chipRefFromKey, mapDetailInfo, выбор запроса, outcome-сообщения, image-хелпер.

## Файлы
Новые: `apps/mobile/src/ui/CatalogDetailScreen.tsx`, `apps/mobile/src/data/tmdb-details.ts` (+ `tmdb-details.test.ts`), дизайн-док.
Правки: `CatalogScreen.tsx` (Pressable на карточках, state окна, BackHandler, props), `HomeScreen.tsx` (пропуск props), `App.tsx` (передача billing/ensureStorage/ensureSecrets/discovery в HomeScreen).

## Риск
Средний: проводка props через 3 экрана; handoff читает storage/secrets - но через протестированный `addMagnetToSource` (без новой trust-логики). Архитектуру не меняем.

## Проверки
`pnpm --filter @omp/mobile test` (vitest), `typecheck`; device-smoke на S21 (тап карточки → окно → поиск → handoff). Примечание: TMDB с устройства требует Private DNS workaround (см. отчёт 2026-12-28-tmdb-key); поиск парсеров - LAN HTTP, без DNS-проблемы.