# ТЗ-дизайн: Парсеры (Ulov + Jackett) на сервере биллинга + реестр в omp-billing + mobile-правки TorrServer

- status: implemented (PR #86–89 merged; deploy + e2e на ZimaOS 2026-12-27)
- date: 2026-12-26
- owner decisions: чат 2026-12-26 (парсер: Ulov + flaresolverr-rust; управление через биллинг — вариант 1 «реестр + статус»; scope приложения: коннект-обвязка + три UI-правки, поиск по парсерам — отдельное ТЗ)
- related: ADR-004, ADR-007, ADR-009, ADR-010, ADR-025, ADR-032, ADR-034, ADR-037; `docs/superpowers/specs/2026-12-25-billing-server-design.md`; `docs/knowledge/06-Backend/Accounts Billing and Entitlements.md`; `OMP-v2-GIT-AND-SECURITY-RULES.md` (п. «не публиковать internal APIs TorrServer/Jackett/jacred без gateway»)

## 1. Назначение и зачем

Вокруг биллинг-сервера (`omp-billing`) разворачиваются два torrent-парсера: **Ulov** (агрегатор трекеров, Rust, Jackett-совместимый API) и **Jackett** (indexer proxy). Управление парсерами — через `omp-billing`: реестр (адреса, ключи, тип) + статусы (health-поллинг). Доступ к парсерам **открыт всем** (без подписки и без auth-гейта — решение владельца). Mobile-приложение коннектится к биллингу по **жёстко зафиксированному адресу** и получает реестр парсеров; сам поиск по парсерам в приложении — отдельное ТЗ (в этом задании только коннект-обвязка). Дополнительно — три UI-правки экрана TorrServer (mobile).

## 2. Goals / Non-goals / Anti-goals

**Goals:**
- Crate `core/rust/crates/omp-billing` (tokio + axum): server-скелет (`/healthz`, env-конфиг, graceful shutdown, embedded migrations) + **домен реестра парсеров** (CRUD, health-поллинг, открытый read-endpoint, admin write-endpoints) + schema-скелет платёжных таблиц `billing_*` (только миграции, без кода провайдеров — гейт ADR-009).
- Docker compose: `ulov`, `jackett`, `omp-billing`, reverse-proxy `nginx` (единая публичная точка; маршруты `/v1/billing/*` → billing, `/v1/parsers/ulov/*`, `/v1/parsers/jackett/*` → парсеры с path-rewrite); internal-сеть для billing↔db; парсеры/billing/db **без host-портов**.
- Mobile: `services/billing.ts` (константа `BILLING_BASE_URL`, открытый fetch реестра, injectable fetchFn, fail-safe), wiring через `ensureWiring()`; три UI-правки TorrServer-экрана (кнопка «Найти в сети» под список серверов; статус справа от названия, цветной; переименовать/изменить сервер).
- Документация: `docs/knowledge/` (Code Map, 06-Backend, 07-Integrations, Deployment) + Wiki при merge.

**Non-goals:**
- Код платёжных провайдеров и payment-endpoints (юр-гейты ADR-009); интеграция backend↔billing entitlement (гейт ADR-037 п.5, config-флаг позже); mTLS-контур backend↔billing (follow-up при интеграции).
- Mobile-поиск по парсерам (отдельное ТЗ); отдельный контейнер flaresolverr-rust (встроен в образ Ulov); system-cron (in-process `scheduler: true`); TLS-сертификаты (операционная задача; MVP — HTTP за прокси по ADR-032).

**Anti-goals:**
- Публиковать internal API парсеров/биллинга без gateway (GIT-RULES); ослаблять CI/тесты; секреты в репозитории/логах; полагаться на клиентские флаги entitlement.

## 3. Constraints

- **ADR-037** (approved): `omp-billing` — standalone compose-сервис; `billing_*` таблицы в pgrust (свой schema_migrations); веб/мобильный клиент ходит через тот же base URL omp-server, reverse-proxy маршрутизирует `/v1/billing/*`; mTLS service-to-service — при интеграции (сейчас не требуется).
- **ADR-025**: workspace `core/rust/`, edition 2024, toolchain 1.100.1; tokio opt-in (HTTP-сервер — реальный потребитель, §6); каждая новая зависимость — обоснование в Cargo.toml; CI-джоб `rust` покрывает новый crate автоматически.
- **ADR-034**: pgrust `malisper/pgrust:v0.4-beta`, БД не публикуется; секреты только в gitignored `.env`.
- **ADR-010**: 12-factor, healthchecks, stateless, structured logs.
- **ADR-032**: plaintext HTTP MVP; наружу — только через reverse-proxy с TLS (когда сертификаты появятся).
- **Ulov**: GPL-3.0; образ `ghcr.io/trinity-aml/ulov:1.0.1` (multi-arch; flaresolverr-rust 1.0.2 + Xvfb + Chromium libs **внутри образа**); порт 9117; volume `/data` (uid 1000: init.yaml, crontab, Data/); `apikey` пустой = открытый поиск; `scheduler: true` (in-process); `stop_grace_period: 120s`; healthcheck `GET /health`.
- **Jackett**: GPL-2.0; образ `lscr.io/linuxserver/jackett` (pin версии); порт 9117; volume `/config` (ServerConfig.json — API-ключ генерируется при первом старте, volume ОБЯЗАТЕЛЬНО persist); apikey всегда требуется (query-параметр `apikey`); `/health` анонимный; management — cookie-based `/UI`.
- **Mobile**: vitest node-env (сервисы тестируемы, UI — нет, конвенция); i18n ru/en parity-тест; wiring-паттерн `ensureWiring()` + optional props; hardcoded-URL прецедент — константа в сервис-модуле (`data/torrserver-update.ts`).
- **Правила владельца**: не более одного субагента одновременно; реализация — субагентами, senior verifies; commit/push/merge — только с разрешения.
- **Канал второго мнения** (правило owner 2026-12-26): страница agents (`/agents?author=spacesarmat`) недоступна (fetch 404; `gh api repos/.../agents` и `orgs/.../agents` — 404). При спорных решениях — спросить владельца напрямую; доступ к agents требует уточнения у владельца.

## 4. Approaches (управление парсерами через биллинг)

- **Вариант 1 — Реестр + статус (ВЫБРАН владельцем 2026-12-26).** `omp-billing` хранит реестр парсеров (тип, internal/public base URL, apikey, enabled) и кэширует health-статусы (поллинг `/health`). Трафик поиска идёт напрямую к парсерам через nginx (парсеры открыты всем — прокси-трафик биллингу не нужен). Биллинг не в критическом пути поиска.
- Вариант 2 — Шлюз (биллинг проксирует весь трафик парсеров): отклонён — единая точка отказа поиска, задержка, лишний код.
- Вариант 3 — Жизненный цикл (биллинг управляет контейнерами): отклонён — docker-socket = расширенная поверхность атаки, усложнение деплоя.

## 5. Архитектура

### 5.1 Compose-топология (`infrastructure/docker/docker-compose.yml`)

Существующие: `db` (pgrust), `omp-server`. Новые:
- `omp-billing` — build из `core/rust` (multi-stage Dockerfile: rust:1.100.1 builder → slim nonroot runtime, статический бинарь + embedded migrations); env `DATABASE_URL` (внутренняя сеть db), `ADDR=:8091`, `BILLING_ADMIN_KEY` (из `.env`); depends_on db healthy; healthcheck `/healthz`; **без host-портов**.
- `ulov` — `ghcr.io/trinity-aml/ulov:1.0.1`; volume `./ulov-data:/data` (uid 1000; init.yaml + crontab + Data/); env `TZ`; `stop_grace_period: 120s`; healthcheck `curl http://127.0.0.1:9117/health`; **без host-портов**.
- `jackett` — `lscr.io/linuxserver/jackett:<pin>`; volume `./jackett-config:/config`; env `PUID/PGID/TZ`; healthcheck `/health`; **без host-портов**.
- `nginx` — единая публичная точка: publish `"${OMP_PROXY_PORT:-8088}:80"`; конфиг `infrastructure/docker/nginx/nginx.conf` + `conf.d/omp.conf`; маршруты: `/v1/billing/` → `omp-billing:8091` (префикс сохраняется — биллинг роутит под `/v1/billing/*`); `/v1/parsers/ulov/` → `ulov:9117` (strip префикса); `/v1/parsers/jackett/` → `jackett:9117` (strip префикса). Admin-маршруты биллинга (`/v1/billing/admin/*`) **не проксируются** (только internal-сеть). **PR #86 (security):** публичные parser-маршруты — explicit allowlist search/health-путей (Ulov: `health`, `api/v1.0/torrents`, `torznab/api`, `api/v2.0/indexers/<t>/results[/torznab/api]`; Jackett: `health`, `all`, `torznab`, `api/v2.0/indexers/<id>/results[/torznab/api]`); все прочие пути под префиксами парсеров — 403 (admin-поверхности парсеров считают запросы от nginx «локальными», public-клиент их достигать не должен).
- Сети: `frontend` (nginx ↔ omp-server/parsers/billing) и `internal` (billing ↔ db; omp-server ↔ db как сейчас). Парсеры и billing в `internal` не публикуются.

Caveat (записать в docs): path-prefix rewrite не переписывает абсолютные ссылки в ответах парсеров — клиенты (future search) строят URL как `registry.publicBaseUrl + путь эндпоинта` (например, `/v1/parsers/ulov/api/v1.0/torrents?search=…`), не доверяя generated-ссылкам.

**Interim-топология (builder-check Q1 — НА ПОДТВЕРЖДЕНИЕ ВЛАДЕЛЬЦА):** в этом задании nginx фронтит только `/v1/billing/*` и `/v1/parsers/*`; `omp-server` сохраняет свой host-порт (`${OMP_SERVER_PORT:-8080}:8080`), миграция клиентских baseUrl в этот scope НЕ включена. ADR-037 §6 «тот же base URL omp-server» — interim нарушен (два entry-point: omp-server + nginx/billing), фиксируется в docs как interim + follow-up (перевести omp-server за прокси отдельным шагом). Альтернатива (nginx фронтит и omp-server сейчас) — потребовала бы решения по снятию host-порта omp-server и миграции сохранённых mobile baseUrl — отдельный scope.

### 5.2 Crate `omp-billing`

- Layout: `src/main.rs` + модули `domain/` (реестр парсеров, health-поллинг), `http/` (axum routes), `store/` (pgrust, embedded migrations). Платёжные сущности (plans/subscriptions/payment_orders/entitlements/billing_audit — спецификация §5.2) — **только миграции** `billing_*`, без handlers (гейт ADR-009).
- Зависимости: tokio (workspace pin), axum (выбор версии — builder, с обоснованием), serde/serde_json, DB-драйвер (sqlx vs postgres — выбор builder'а с проверкой wire-совместимости pgrust; обоснование в Cargo.toml).
- Конфиг: env (`DATABASE_URL`, `ADDR`, `BILLING_ADMIN_KEY`); секреты не логируются; `/healthz` → `{"status":"ok"}`; graceful SIGINT/SIGTERM.
- Домен реестра:
  - Таблица `billing_parsers`: `id, kind (ulov|jackett), name, internal_base_url, public_base_url, enabled, created_at/updated_at`. Колонки `api_key` НЕТ — **решение senior (builder-check Q2):** источник истины jackett-apikey — `.env` (`JACKETT_API_KEY`), nginx инжектирует `?apikey=` из своего env; ротация = правка `.env` + `nginx reload` (процедура в docs). Реестр хранит метаданные + статус, не секреты.
  - **Seed при первом запуске (решение senior, builder-check Q3):** seed-миграция реестра из env (`ULOV_PUBLIC_BASE_URL`, `JACKETT_PUBLIC_BASE_URL` — значения из `.env`, зависят от топологии прокси) — свежий деплой сразу отдаёт непустой реестр (mobile preload + e2e работают без ручного admin-регистра); admin-endpoints — для изменений.
  - Endpoints: открытый `GET /v1/billing/parsers` (реестр + кэшированный health-статус, без auth — открытый доступ по решению владельца); admin `POST/PATCH/DELETE /v1/billing/admin/parsers` (заголовок `X-Billing-Admin-Key`, только internal-сеть). **PR #86:** публичный view НЕ содержит `internalBaseUrl` (internal-адреса compose-сети не светятся анонимному клиенту; mobile-контракт использует только `publicBaseUrl`); base URLs admin-запросов валидируются строго (`url::Url::parse`, http/https + host) — 400 `invalid_body` при malformed.
  - Health-поллинг: периодический `GET {internal_base_url}/health` (ulov/jackett — анонимные), кэш статуса + TTL; сбой поллинга → статус `unhealthy`, не роняет сервис.
- **Security-решение (open access + Jackett apikey):** открытый реестр не отдаёт ключи; nginx-маршрут `/v1/parsers/jackett/*` инжектирует query-параметр `apikey` из env-переменной `JACKETT_API_KEY` (env nginx). Ulov: `apikey` пустой (открытый) — без инъекции. Альтернатива (выдача ключа в открытом реестре) отклонена: credential не светится в ответах API.
- Bootstrap Jackett apikey: оператор читает ключ из `jackett-config/ServerConfig.json` (или `/UI`) → кладёт в `.env` (`JACKETT_API_KEY`) → `nginx reload`; public URL парсеров — в `.env` (`ULOV_PUBLIC_BASE_URL`, `JACKETT_PUBLIC_BASE_URL`) для seed-миграции — процедура в docs.

### 5.3 Конфигурация парсеров

- `ulov-data/init.yaml` (из release-архива `init.yaml.example`): `listenip: "any"`, `listenport: 9117`, `apikey: ""` (открытый доступ — решение владельца), `scheduler: true`, `schedulerfile: "crontab"`, `openstats: true`, `opensync: false` (sync-контур не нужен в этом задании), `flaresolverr_go` defaults (`browser_backend: cloakbrowser`, `headless: false`), `evercache` — тюнинг по RAM сервера (вход владельца: рекомендация 4 GB+ → `maxOpenWriteTask: 500`; минимум 2 GB → 200–300).
- `ulov-data/crontab` — из release-архива (парсинг по расписанию; in-process scheduler).
- `jackett-config/` — persist volume; ключ из `ServerConfig.json`.
- flaresolverr-rust: внутри образа Ulov — отдельный сервис НЕ добавляется (требование владельца «flaresolverr-rust» выполнено встроенным бинарём; standalone-образ — только если Jackett понадобится CF-обход, follow-up).

### 5.4 Mobile (`apps/mobile`)

- `src/services/billing.ts`: `const BILLING_BASE_URL = 'http://192.168.1.191:8088'` (решение владельца 2026-12-26: адрес ZimaOS/nginx; прецедент `torrserver-update.ts`); `createBillingClient(fetchFn)` → `getParsers(): Promise<ParserEntry[] | null>` (fail-safe null при ошибке); типы `ParserEntry { id, kind, name, publicBaseUrl, enabled, status }`.
- Wiring: billing-клиент добавляется в `Wiring` (`ensureWiring`) без storage/secrets-сайд (открытый доступ); preload вызывает `getParsers()` (fail-safe, лог кода/имени ошибки) — коннект работает и проверяем; prop `parsers?` в TorrServerScreen не рендерит новую UI-секцию в этом задании (поиск — отдельное ТЗ).
- Три UI-правки (`src/ui/TorrServerScreen.tsx`):
  1. Кнопка «Найти в сети» (сейчас строка 696) — перенести под список серверов (после блока `rows.map`, строки 788–836; до секции «Привязка к сети»).
  2. Статус строки (сейчас отдельный Text, строки 811–813) — перенести в `sourceHead` после `rowTitle` (title имеет `flex: 1` → статус прижимается вправо), цвет из `STATUS_COLOR` (существующая карта, строки 139–145); подпись `kindLabel · status` сохраняется.
  3. Rename/edit: новый метод store `renameSource(sourceId, { instanceName?, baseUrl? })` (`modules/torrserver/src/discovery/store.ts` + passthrough в `MobileDiscovery`); UI — кнопка «Изменить» (ghost, паттерн строк 814–834) → inline `OmpInput` (паттерн `inputRow`) → сохранение → `loadAll()`; i18n-ключи ru/en (`torrserver.rename`, `torrserver.edit.save`, …) с parity-тестом.
- Тесты: vitest для `billing.ts` (fetchFn seam), store `renameSource`, i18n parity; UI — по конвенции не тестируется; device smoke на S21 (Wi-Fi adb `192.168.1.218:5555`) для трёх правок.

### 5.5 Проверки

- `cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`, `cargo test` (CI `rust` покрывает автоматически); contract-тесты handlers реестра (in-memory store fake).
- Compose e2e (вручную, записать в отчёт): `docker compose up -d` → `nginx/healthz` биллинга, открытый `GET /v1/billing/parsers`, `/v1/parsers/ulov/health` и `/v1/parsers/jackett/health` через прокси, apikey-инъекция jackett.
- Mobile: `pnpm test` (vitest), lint, typecheck; device smoke UI-правок.
- Документация: Code Map (новые сервисы), 06-Backend (billing), 07-Integrations (парсеры), Deployment (compose/nginx), Wiki (Home/Architecture/Backend/Clients/TorrServer/Deployment) при merge.

## 6. Что остаётся builder

- Версии axum/DB-драйвера в рамках workspace pin + обоснования; разбивка модулей; интервал health-поллинга; механизм admin-ключа; детали nginx-конфига (path rewrite, инъекция apikey jackett); тюнинг init.yaml под RAM сервера (вход владельца); procedures bootstrap Jackett apikey.

## 7. Вход владельца — ОТВЕЧЕНО (2026-12-26)

1. `BILLING_BASE_URL` (mobile) = `http://192.168.1.191:8088` — адрес ZimaOS (nginx-прокси; порт через `.env` `OMP_PROXY_PORT`).
2. RAM (вопрос владельца «сколько нужно» — ответ зафиксирован): рекомендация **4 GB+ свободно** (комфорт: Ulov evercache 500 + браузер CF ~800 MB временно при резолве + Jackett ~400 MB + billing ~100 MB); минимум 2 GB (evercache 200–300). Диск: 20 GB+ под `Data/fdb`. Фактический RAM сервера уточнить при деплое.
3. Security-решение §5.2 (jackett apikey инжектится nginx, в открытом реестре не выдаётся) — подтверждено («ок»).
4. Commit дока + реализация (субагентами, по одному) — разрешено («ок»).
5. Deployment target: **ZimaOS 192.168.1.191** (Docker) — разрешено владельцем; креды — в ledger (gitignored), не в репо.
6. Q1 (interim-топология nginx): возражений не последовало — принимается interim-вариант (§5.1).