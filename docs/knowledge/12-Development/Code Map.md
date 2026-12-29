---
type: development
status: active
tags: [omp, development, search]
---

# Code Map

Индекс поиска по коду: «модуль → ключевые файлы → entry points → contracts». Обновлять при добавлении/переименовании модулей и ключевых каталогов. Стек поиска и порядок применения — в корневом `AGENTS.md`, раздел «Поиск по коду».

## Монорепозиторий

| Каталог | Назначение |
|---|---|
| `apps/` | точки входа клиентских приложений |
| `core/` | фундаментальная инфраструктура (composition, diagnostics, event-bus, module-manager, engine-manager, permissions, contracts, rust) |
| `contracts/` | межмодульные и API contracts (`api`, `events`, `torrent-engine`) |
| `modules/` | независимые функциональные модули (`torrserver`, `userdata`, `userdata-transport`) |
| `platform/` | платформенные адаптеры (пока только README — целевой слой) |
| `backend/` | серверная часть (Go `omp-server`) |
| `infrastructure/` | Docker-стек и deployment |
| `tests/` | сквозные тесты |
| `docs/knowledge/` | база знаний (Obsidian Vault), ADR, спецификации |

## Web/TV-клиент — `apps/client`

- Entry: `src/main.tsx` → `src/App.tsx`.
- Навигация и фокус: `src/navigation/` (вкл. `content-focus.ts` — pane + горизонтальный скролл rail-лент).
- Сессии: `src/session/sessionStore.ts` (tokenKind: email/device), `src/auth/`, `src/splash/`.
- Backend-адаптер: `src/services/backend.ts` (+ `backend.test.ts`) — fetch с deadline.
- Каталог TMDB: `src/tmdb/`, `src/components/` (LoginScreen, CatalogScreen и др.).
- Стилизация: `src/styles/tv.css` (TV-правила скоуплены `[data-omp-platform='tv']`; базовый уровень Chromium 53 — без `max()`/`clamp()`, flex gap, backdrop-filter; guard-тест `src/chromium53-api-guard.test.ts`).
- Прочее: `src/i18n/`, `src/settings/`, `src/platform/`, `src/qr.ts`, `src/version.ts`, `src/polyfills.ts`.

## Mobile-клиент — `apps/mobile`

- `src/app/` — composition/вход; `src/app/engine.ts` — движковый стек (EngineManager + EventBus + rust-local adapter; `LocalEngineControl`/`readLocalEngineState` для экрана и gate); `src/ui/CatalogScreen.tsx` — каталог (режимы, сетки, фильтры); редизайн каталога (план 2026-12-28, PR #93): сегментный контрол режимов `src/ui/ModeSegments.tsx`, hero-карусель Apple-TV-стиля `src/ui/HeroCarousel.tsx` (авторотация 4 с с паузой на touch-start, широкий backdrop из `Chip.backdrop` с fallback на постер), ряды постеров со snap-скроллом и чистой логикой `src/ui/catalog-hero.ts` (выбор hero-чипов с дедупликацией/капом, группировка в ряды с порогом хвоста 50% и сохранением хвоста при конце пагинации); результаты поиска парсеров в bottom-sheet `src/ui/WatchSheet.tsx` (cap 50 + «Показать ещё», исход handoff рендерится внутри шита); frosted-таббар `src/ui/HomeScreen.tsx` (surface + hairline); карточка материала (план 2026-12-28): `src/ui/CatalogDetailScreen.tsx` (описание TMDB + «Смотреть»), `src/data/tmdb-details.ts` (маппинг деталей, id из `Chip.key`), `src/services/detailWatch.ts` (outcomes → сообщения); `src/data/tmdb-cache-storage.ts` — pass-through кеш TMDB (ключ `omp.tmdb.key.v1` в AsyncStorage).
- Расширение каталога (план 2026-12-29, spec `docs/superpowers/specs/2026-12-29-mobile-catalog-extension-design.md`): People-карточка — `src/data/tmdb-person.ts` (mobile-only `fetchPersonDetail` через `/person/{id}?append_to_response=movie_credits`; `PersonDetail.knownFor` — чипы кредитов, кап KNOWN_FOR_LIMIT) + экран `src/ui/PersonDetailScreen.tsx`; трейлер — `src/ui/TrailerSheet.tsx` (bottom-sheet; встроенный плеер `react-native-webview` ^17.2.0 с YouTube iframe-embed `https://www.youtube.com/embed/<key>`, originWhitelist только https; fallback «Открыть в YouTube» через `Linking`); `src/data/tmdb-details.ts` — `fetchMediaDetail` с `append_to_response=credits,videos,similar`, новые поля `MediaDetail.trailerKey` (`pickTrailerKey`: первый тип Trailer с site YouTube) и `similar: Chip[]` (`mapSimilarChips`, кап 10, dedup, exclude текущего id); `src/ui/CatalogDetailScreen.tsx` — heart-toggle избранного (accent-fill), CTA «Трейлер» (скрыт без trailerKey), ряд «Похожее», overlay-стек detail→person→detail через `src/ui/catalog-stack.ts` (чистый `nextBackStack`: pop/pushChip/pushPerson, dedup подряд-одинаковых чипов, тест `catalog-stack.test.ts`), retry-модалка `auth_failed` — существующий `AuthModal` внутри detail + `src/services/handoffRetry.ts` (`shouldRetryAfterAuth`, `createRetryGuard` — single-use guard, один повтор handoff после success); избранное — `src/services/favorites.ts` (локальный AsyncStorage-сет `omp.favorites.v1`, records `{key, kind, id, title, poster, year, rating}` — offline-рендер без TMDB-ключа; API: `initFavorites`, `getFavorites`, `toggleFavorite`, `subscribeFavorites`), вкладка «Моё» в `src/ui/HomeScreen.tsx` — реальный список (пустое состояние «Пока пусто»), остальные демо-стабы не тронуты.
- TorrServer-срез: `src/ui/TorrServerScreen.tsx` (вкл. секцию «Поиск раздач»: запрос → включённые парсеры реестра → результаты, сортировка seeds/peers/date/size, «Скачать» → handoff) + `src/ui/AuthModal.tsx`; `src/services/` — `torrserverDiscovery.ts` (backend-мост ADR-033 + native mDNS, дедуп, probe; passthrough `renameSource` в store), `torrserverListModel.ts`, `torrserverGate.ts` (решение home/screen), `backendAuth.ts` (email-логин), `torrserverCredentials.ts` (креды), `torrserverTrustFlow.ts` (подтверждение fingerprint), `networkBindings.ts`/`networkSwitch.ts` (SSID→источник, авто-switch); поиск по парсерам: `parsersSearch.ts` (fan-out по enabled-парсерам реестра → `GET {publicBaseUrl}/api/v2.0/indexers/all/results?query=` → unified `TorrentResult` + client-side `sortResults`; fail-safe per-parser, ADR-023), `torrentHandoff.ts` (`addMagnetToSource`: magnet → `addTorrent` выбранного TorrServer-источника через trust-flow-транспорт `@omp/torrserver`; 401 → `auth_failed` → credentials-модалка); строки — `src/i18n/`.
- omp-billing client: `src/services/billing.ts` — `BILLING_BASE_URL = 'http://192.168.1.191:8088'` (жёстко заданный адрес ZimaOS/nginx — решение владельца 2026-12-26; прецедент hardcoded URL — `data/torrserver-update.ts`); `createBillingClient(fetchFn)` → `getParsers(): Promise<ParserEntry[] | null>` (fail-safe: любой сбой → null, никогда не бросает; открытый реестр — без keys и без storage/secrets-контура); wiring в `Wiring` (`ensureWiring`, `src/app/App.tsx`) + one-shot preload (`getParsers()` результат пока отбрасывается) + prop `billing={wiring?.billing}` в TorrServerScreen (применён в 9920969; секция поиска использует prop, fallback — собственный stateless-клиент через `createBillingClient()`).
- `src/platform/` — платформенные адаптеры: `secureStore.ts` (Keystore SecretStore), `nsd.ts` + `torrent-engine/NativeOmpNsd.ts` (NsdManager mDNS), `tlsFingerprint.ts` + `torrent-engine/NativeOmpTls.ts` (SHA-256 SPKI, OkHttp без redirects), `wifi.ts` + `torrent-engine/NativeOmpWifi.ts` (SSID), `trustFlowPlatform.ts`, `uuid.ts` (Hermes uuidV4); `src/smoke/` — smoke-тесты.
- Android native (TurboModules): `android/app/src/main/java/com/omp/mobile/` — `OmpNsdModule.kt`, `OmpTlsModule.kt`, `OmpWifiModule.kt` (+ packages, регистрация в `MainApplication.kt`); permissions — `AndroidManifest.xml`.
- Портрет-only, edge-to-edge; splash `max(128px, 35.56vmin)`; кнопки `#F5B700` + текст `#101115`.

## Backend — `backend/` (Go)

- Entry: `cmd/` (omp-server); `internal/db/` — доступ к БД и миграции (`migrations/`, SQL; ограничения pgrust v0.4-beta учтены, malisper/pgrust#157).
- Домены: `internal/auth/` (email-MVP: `/v1/auth/email/code`, `/v1/auth/email/verify`, `/v1/devices`), `internal/userdata/` (sync), `internal/mdnsbridge/` (LAN-discovery TorrServer: re-announcement refresh, bounded re-probe, eviction на reads; `/v1/torrserver/instances` — 404 при выключенном `TORRSERVER_MDNS` — ожидаемо).
- `api/`, `configs/`, `Dockerfile`; тесты — Go-тесты в пакете каждого `internal/*`.

## Rust-ядро — `core/rust/`

Cargo workspace (ADR-025: edition 2024, toolchain 1.100.1): крейты `omp-engine`
(контракт `TorrentEngine` + librqbit), `omp-ffi` (UniFFI, ADR-026),
`omp-billing` (сервис реестра парсеров; CI-джоб `rust` покрывает все).

- `crates/omp-billing` — standalone compose-сервис (ADR-037; дизайн
  `docs/superpowers/specs/2026-12-26-parsers-billing-design.md` §5.2). Entry:
  `src/main.rs` (env-конфиг, boot: connect pgrust → embedded migrations →
  first-boot seed → health poller → serve; graceful SIGINT/SIGTERM). Модули:
  `src/domain/` (реестр `billing_parsers` + `HealthPoller`/`HealthCache`:
  15 s / TTL 30 s / timeout 5 s), `src/http/` (axum routes: `GET /healthz`,
  открытый `GET /v1/billing/parsers`, admin `POST/PATCH/DELETE
  /v1/billing/admin/parsers[/{id}]` через `X-Billing-Admin-Key`, constant-time;
  unset key → 503), `src/store/` (tokio-postgres 0.7.19 — НЕ sqlx; runner
  миграций, bookkeeping `billing_schema_migrations`). Миграции `migrations/`
  (embedded `include_str!`): `0001_billing_schema.sql` — платёжный скелет
  `billing_*` TABLES ONLY (гейт ADR-009, без кода платежей);
  `0002_billing_parsers.sql` — реестр (БЕЗ колонки api_key). `Dockerfile`
  (build context = корень workspace `core/rust/`). Подробности —
  [[06-Backend/OMP Billing Service|OMP Billing Service]].

## Модули — `modules/`

- `torrserver/` — discovery (`src/discovery/backendProvider.ts` — deadline на endpoint fetch и body wait; `src/discovery/store.ts` — `renameSource(sourceId, { instanceName?, baseUrl? })` для inline-edit), probe (`src/discovery/probe.ts`), backend-мост; тесты `*.test.ts`.
- `userdata/`, `userdata-transport/` — пользовательские данные и транспорт синхронизации.
- Шаблон нового модуля: `modules/README_MODULE_STARTER.md`.

## Contracts — `contracts/`

- `api/` — REST-контракты; `events/` — шина событий; `torrent-engine/` — контракты torrent-движка.

## Инфраструктура — `infrastructure/docker/`

- `docker-compose.yml` — стек: `db` (pgrust `malisper/pgrust:v0.4-beta`) +
  `omp-server` (Go) + `omp-billing` (build из `core/rust`, реестр парсеров) +
  `ulov` (`ghcr.io/trinity-aml/ulov:1.0.1`) + `jackett`
  (`lscr.io/linuxserver/jackett:v0.25.282-ls78`) + `nginx` (единая публичная
  точка `${OMP_PROXY_PORT:-8088}:80`). Сети: `frontend` (nginx ↔ серверы/
  парсеры/billing) и `internal` (`internal: true`; billing/db ↔ БД).
  Host-порты публикуют только `omp-server` и `nginx` (interim — ADR-037 §6
  follow-up).
- `nginx/nginx.conf` + `nginx/templates/omp.conf.template` (envsubst
  `${JACKETT_API_KEY}` при старте; маршруты `/v1/billing/*`, parser-пути —
  allowlist search/health (PR #86), всё прочее → 403; в comments ключ —
  только без `$`/`{}`) + пустой `templates/default.conf.template`
  (перекрывает встроенный `conf.d/default.conf` — иначе default-server
  shadowing → все маршруты 404, ZimaOS 2026-12-27).
- `ulov-data/` (init.yaml, crontab; uid 1000), `.env.example` (секреты только
  в gitignored `.env`), `README.md` (bootstrap Jackett apikey, ZimaOS).
  Подробности — [[06-Backend/Deployment Stack|Deployment Stack]],
  [[07-Integrations/Parsers Ulov and Jackett|Parsers Ulov and Jackett]].

## Стек поиска (порядок применения)

1. **Этот Code Map** — индекс «какой модуль за что отвечает».
2. **Serena (LSP)** — символьный уровень: `find_symbol`, `find_referencing_symbols`, `find_declaration`, `find_implementations`, `get_symbols_overview`, safe rename.
3. **graphify** — архитектурный граф репо (`graphify-out/`): `query`, `path`, `explain`, god-nodes, сообщества.
4. **ripgrep/glob** — точный текстовый поиск (`grep`, `glob` инструменты).
5. **Greptile knowledge base** — синтезированные документы подсистем (namespace `f8330591-0da7-4025-9c94-d3983d5b19d6`): `search_knowledge_base`, `get_knowledge_base_document` (индекс — `index.md`).

Перед написанием нового кода — Repository-First: проверить существующие реализации через пункты 1–4.