# ТЗ-дизайн: Поиск по парсерам в mobile (Ulov + Jackett → TorrServer)

- status: approved (владелец 2026-12-28: подход A, handoff Q1=A/Q2=A)
- date: 2026-12-28
- related: `docs/superpowers/specs/2026-12-26-parsers-billing-design.md` (implemented); ADR-018/ADR-033 (TorrServer), ADR-023 (secrets), ADR-032 (plaintext MVP)
- owner decisions: чат 2026-12-28 - поиск «найти → отдать в TorrServer на скачивание»; сортировка раздачами (пиры, дата, размер); подход A (единый нормализованный слой) выбран владельцем.

## 1. Назначение и зачем

Пользователь ищет раздачу в приложении (запрос → парсеры на ZimaOS → список результатов с полями title/size/seeds/peers/date/tracker), сортирует результаты и отправляет выбранную раздачу (magnet) в TorrServer - активный инстанс (выбранный источник) или локальный движок - на скачивание. Реестр парсеров берётся из `omp-billing` (уже деплоен: `http://192.168.1.191:8088/v1/billing/parsers`).

## 2. Goals / Non-goals / Anti-goals

**Goals:**
- `apps/mobile/src/services/parsersSearch.ts`: stateless re-fetch реестра через billing-клиент → запросы к enabled-парсерам → нормализация в единый `TorrentResult` → клиентская сортировка.
- UI: экран «Поиск» (вход из TorrServer-секции): поле запроса, список результатов, сортировка (сиды/пиры/дата/размер), кнопка «Скачать» на строку → handoff в TorrServer.
- Handoff: существующий `TorrServerClient.addTorrent({link})` в активный инстанс; если инстанс не выбран - явная подсказка выбрать (ADR-018: нет auto-connect).
- Тесты: адаптеры/нормализация/сортировка (vitest), device smoke на S21.

**Non-goals:**
- Payment/entitlement UI (гейт ADR-009); пагинация/категории/фильтры качества (позже, по testing feedback); кэш результатов на устройстве; TLS (ADR-032 MVP).

**Anti-goals:** не расширять nginx-allowlist без необходимости (текущий покрывает выбранные эндпоинты); не доверять generated-ссылкам парсеров (URL = publicBaseUrl + путь); не ломать fail-safe конвенции billing-клиента.

## 3. Контракты (сверены с официальной документацией 2026-12-28)

**Jackett-совместимый JSON (ОБЩИЙ для обоих парсеров - основной путь):**
- Ulov: `GET {publicBaseUrl}/api/v2.0/indexers/all/results?query=<q>` → `{"Results":[...], "jacred": true}` (README Ulov: «Jackett API для Lampa»; формат Results - Jackett: `Title, Link (magnet), Details, Size, Seeders, Peers, PublicationDate, Indexer`). Эндпоинт уже в allowlist (`api/v2.0/indexers/[^/]+/results`).
- Jackett: `GET {publicBaseUrl}/api/v2.0/indexers/all/results` (apikey инжектит nginx) → `{"Results":[...]}`.
- Итого: **один адаптер** Jackett-Results → `TorrentResult`.

**Ulov native (расширение, не MVP-блокирующее):** `GET /api/v1.0/torrents?search=<q>&sort=date|size|sid` → массив `{tracker, title, size, sizeName, sid, pir, magnet, createTime, quality, voices, ...}` - больше полей (quality/voices) и серверный sort; фиксируется как возможное расширение в follow-up (MVP - общий Jackett-формат).

**Единая модель (mobile, camelCase):**
`TorrentResult { id (parserId+indexer+hash/key), parserId, parserName, title, magnet, sizeBytes?, sizeLabel?, seeds?, peers?, date? (ISO|null), indexer?, detailsUrl? }` - поля опциональны, нормализация терпима к отсутствующим.

**Реестр:** `createBillingClient(getParsers)` → только `enabled === true`; запрос к каждому параллельно; таймаут на парсер (AbortController, ~20s - CF-резолв Ulov может быть медленным); частичный успех допустим (один парсер упал → показать остальные + пометка).

## 4. Архитектура (вариант A - выбран владельцем)

- **Слой searches:** `parsersSearch.ts` - `searchParsers({query, parsers}): Promise<SearchOutcome>`; `SearchOutcome { results: TorrentResult[], failedParsers: string[] }`; fail-safe конвенция как в billing.ts (null/empty + лог тега, без body).
- **Сортировка (клиентская):** ключи `seeds | peers | date | size`, направление toggle (default: date desc, при отсутствии даты - seeds desc); чистые функции + тесты.
- **Handoff (решения владельца 2026-12-28, builder-check Q1/Q2 = A):**
  - MVP handoff **только в HTTP-инстансы TorrServer** (выбранный source). Если selected локальный движок или инстанс не выбран - подсказка «Выберите сервер TorrServer»; engine-add (`RustLocalEngineAdapter.addTorrent`: uri/name/savePath/options) - отдельный follow-up (нужны решения savePath/UX).
  - Транспорт handoff - **конструкция `pingSource`**: credentials из SecretStore + fingerprint trust store + `createMobileHttpTransport`; конвенция 401 → AuthModal (PR #85 F8 паттерн). Не plain fetch.
  - Статус-обратная связь: существующие inline busy/error-паттерны (`manualError`/`editError`); отдельного add/status UI нет и не добавляется в этом ТЗ.
- **UI:** новый экран `ParsersSearchScreen` (роут/модал по конвенции приложения - builder check + существующая навигация settings-секции; вход - кнопка «Поиск» из TorrServer-секции). Строка результата: title, tracker/parser badge, size, seeds/peers, дата; sort-chips сверху. i18n ru/en (+parity test).
- **Wiring:** billing-клиент уже в Wiring; parsersSearch получает parsers через `getParsers()` при каждом поиске (stateless, решение senior 2026-12-26).

## 5. Что остаётся builder

- Точные поля Jackett Results (сверить с живым ответом на ZimaOS при первом smoke - сервер деплоен, indexers пока не настроены → для smoke использовать Ulov, у него база трекеров из crontab; если Results пуст - зафиксировать как known-state, не блокировка).
- Навигационная интеграция экрана (stack/модал) по конвенции App.tsx.
- Таймауты/параллелизм/обработка partial-failure - детали builder'а в рамках §3.
- i18n-ключи и layout - builder.

## 6. Проверки

- vitest: нормализация обоих форматов (fixtures из документации), сортировка, partial-failure, fail-safe; tsc/eslint; CI mobile-job зелёный.
- Device smoke S21: поиск (реальный запрос через ZimaOS), сортировка, handoff magnet в TorrServer (:5665 на ZimaOS - рабочий инстанс из PR #85 smoke), addTorrent статус.