---
type: module
id: OMP-BILLING
status: implemented
version: 0.1.0
owner: spacesarmat
platforms: [docker-linux-x86_64]
tags: [backend, billing, parsers, rust]
---

# OMP Billing Service (omp-billing)

## Purpose

Standalone compose-сервис `omp-billing` (crate `core/rust/crates/omp-billing`,
bin): реестр torrent-парсеров (Ulov/Jackett) + health-статусы + скелет
платёжной схемы `billing_*`. Решения: ADR-037 (топология биллинга;
`billing_*` таблицы в pgrust, schema_migrations отдельная у сервиса), дизайн
`docs/superpowers/specs/2026-12-26-parsers-billing-design.md` §5.2
(вариант 1 «реестр + статус» — решение владельца 2026-12-26).

## Scope

- Реестр парсеров: таблица `billing_parsers` (метаданные + статус, БЕЗ ключей),
  seed из env при первом запуске, admin-CRUD, открытый read-endpoint.
- Health-поллинг: периодический `GET {internal_base_url}/health` per parser.
- `/healthz` для compose healthcheck (ADR-010).
- env-only конфиг, graceful SIGINT/SIGTERM, structured JSON logs (ADR-010).
- Миграции: платёжные таблицы `billing_*` — ТОЛЬКО schema-скелет (гейт ADR-009).

## Non-Goals

- Код платёжных провайдеров и payment-endpoints — юр-гейты ADR-009 не пройдены.
- Интеграция backend↔billing entitlement — гейт ADR-037 §5 (включение —
  config-флагом, отдельный шаг).
- mTLS backend↔billing — при интеграции (ADR-037 §3; сейчас не требуется).
- Поиск по парсерам в mobile-приложении — отдельное ТЗ (дизайн §2).

## Public Contracts

HTTP (axum; ошибки — формат `{"error":"<code>"}` по прецеденту backend):

| Method + path | Auth | Ответ |
|---|---|---|
| `GET /healthz` | открытый | 200 `{"status":"ok"}` |
| `GET /v1/billing/parsers` | открытый (решение владельца) | 200 `{"parsers":[ParserView...]}`; camelCase; сортировка по id; ключей нет |
| `POST /v1/billing/admin/parsers` | `X-Billing-Admin-Key` | 201 `{"parser":...}`; 409 `conflict`; 400 `invalid_body` |
| `PATCH /v1/billing/admin/parsers/{id}` | same | 200 `{"parser":...}`; 404 `not_found`; 400 `invalid_body` |
| `DELETE /v1/billing/admin/parsers/{id}` | same | 204; 404 `not_found` |

- `ParserView` (публичный ответ): `id, kind (ulov|jackett), name,
  publicBaseUrl, enabled, createdAt, updatedAt (epoch-ms ЧИСЛА), status
  (healthy|unhealthy|unknown)`; disabled-парсеры отчитываются `unknown`.
  **`internalBaseUrl` НЕ включается** (PR #86: открытый endpoint не должен
  светить internal-адреса compose-сети; mobile-контракт использует только
  `publicBaseUrl`).
- Admin-guard (fail-closed): ключ не сконфигурирован (`BILLING_ADMIN_KEY`
  unset) → **503** `{"error":"internal"}` (даже с переданным заголовком);
  ключ задан, заголовок отсутствует/неверен → 401 `{"error":"unauthorized"}`.
  Сравнение constant-time (crates `subtle`; 08-Security — без timing-канала).
  Base URLs в POST/PATCH валидируются строго (`url::Url::parse`: http/https +
  непустой host; malformed → 400 `invalid_body`, PR #86).
- Admin-маршруты НЕ проксируются nginx (403 публично; internal-сеть only —
  см. [[07-Integrations/Parsers Ulov and Jackett|Parsers Ulov and Jackett]]).
- Mobile-контракт: клиент читает `{"parsers":[...]}` (wrapper);
  `internalBaseUrl` сервер не отдаёт вовсе — `apps/mobile/src/services/billing.ts`.

Health-поллинг (`src/domain/health.rs`): `GET {internal_base_url}/health`
(ulov/jackett — анонимные), интервал 15 s, кэш-статус с TTL 30 s, timeout
запроса 5 s; сбой поллинга → `unhealthy`, сервис не роняется (интервалы —
решение builder'а, дизайн §6). Пробы внутри pass'а **конкурентны** (JoinSet;
PR #86: последовательные таймауты pushing'и refresh'и за TTL), кэш
ключуется **(id, internal_base_url)** — смена target'а (PATCH/delete+recreate)
не переиспользует кэш старого target'а.

Postgres-соединение (PR #86, fail-fast): когда driver-task соединения
завершается (DB рестарт/обрыв), процесс **выходит с кодом 1** — мёртвый
`Client` не переиспользуется, `/healthz` не врёт про живость; Compose
`restart: unless-stopped` перезапускает сервис с чистым reconnect'ом.

Конфиг (env-only; секреты никогда не логируются — ошибки называют переменную
без значения, прецедент `backend/cmd/README.md`):

| Env | Назначение |
|---|---|
| `DATABASE_URL` | обязателен; pgrust (internal-сеть, plaintext — ADR-032/034) |
| `ADDR` | default `:8091`; шорткод `:PORT` нормализуется в `0.0.0.0:PORT` |
| `BILLING_ADMIN_KEY` | опционален; unset → admin-endpoints 503 (fail-closed) |
| `ULOV_PUBLIC_BASE_URL`, `JACKETT_PUBLIC_BASE_URL` | seed-реестра (public-адреса через nginx; из `.env`) |
| `ULOV_INTERNAL_BASE_URL`, `JACKETT_INTERNAL_BASE_URL` | опционально; default = compose DNS (`http://ulov:9117`, `http://jackett:9117`) — решение builder'а |

Boot order: config → connect pgrust → embedded migrations → first-boot seed
(только если реестр пуст И seed-env задан — runtime-логика, не статический SQL)
→ spawn health poller → serve; graceful shutdown по SIGINT/SIGTERM; логи JSON
(`RUST_LOG`, default `info`).

## Dependencies

Workspace `core/rust/` (ADR-025: edition 2024, toolchain 1.100.1); все
зависимости MIT/Apache-2.0 (ADR-025 решение 5); обоснования — в комментариях
`Cargo.toml` (правило репозитория):

| dep | версия | обоснование |
|---|---|---|
| tokio | workspace pin + `macros`,`signal` | ADR-025 §6: HTTP-сервер — реальный потребитель (opt-in-гейт) |
| axum | 0.8.9 | current stable 0.8 line (2026-12-26); MSRV << 1.100.1 |
| serde / serde_json | 1 | та же линия, что omp-engine; camelCase = mobile-контракт |
| tokio-postgres | 0.7.19 (НЕ sqlx 0.9.1) | async-native; NO pg_catalog-интроспекция (своя OID-таблица) → безопаснее против pgrust v0.4-beta; та же lineage что pgx (проверен против pgrust, ADR-034); проверено live (gated-тест) |
| reqwest | 0.13, `default-features=false` | health-поллинг; только plaintext HTTP (ADR-032) — TLS-бэкенд не компилируется |
| url | 2 | строгая валидация base URLs в admin-handlers (PR #86; уже transitive-зависимость reqwest) |
| tracing + tracing-subscriber | 0.1 / 0.3 (env-filter,json) | ADR-010 structured logs |
| subtle | 2.6.1 | constant-time сравнение admin-ключа |
| tower (dev) | 0.5 (util) | `ServiceExt::oneshot` для handler-тестов (уже axum-transitive) |

## Events

Нет: сервис не публикует и не потребляет события шины (событийный контур
не задействован в этом scope).

## Permissions / Capabilities

- Публичный read (`GET /v1/billing/parsers`) — без auth (открытый доступ:
  решение владельца 2026-12-26; реестр не отдаёт ключи).
- Admin write — только заголовок `X-Billing-Admin-Key` (constant-time) и
  internal-сеть (nginx не проксирует admin-маршруты).

## Platform Support

Docker-контейнер, x86_64-only (musl target; ZimaOS-деплой — решение владельца
2026-12-26). ARM-сервер потребует смены target (открытый вопрос).

## Data and Migrations

Общая pgrust-БД с Go-backend (ADR-034/037). Миграции встроены в бинарь
(`include_str!`; прецедент `backend/migrations/embed.go`); runner зеркалит
`backend/internal/db/migrate.go`: bookkeeping-таблица `billing_schema_migrations`
(префикс `billing_` — НЕ коллидирует с `schema_migrations` backend в общей БД;
ADR-037 решение 1), session advisory lock key `83417265` (backend — 72657833),
одна транзакция на файл, fix-forward.

- `0001_billing_schema.sql` — платёжный скелет, TABLES ONLY (гейт ADR-009,
  без handlers): `billing_plans` (plan_interval monthly|yearly; price_cents/
  currency NULL — цены задаст владелец позже, billing spec §7),
  `billing_subscriptions` (status active|past_due|canceled|expired),
  `billing_payment_orders` (idempotency_key UNIQUE; status pending|paid|
  failed|canceled|expired), `billing_entitlements` (account_id PK →
  subscription FK), `billing_audit` (append-only; только `email_hash` —
  приватность, прецедент 0003/0010). pgrust-safe shapes (без DELETE USING /
  UPDATE FROM — ADR-034).
- `0002_billing_parsers.sql` — `billing_parsers`: id, kind CHECK(ulov|jackett),
  name, internal_base_url, public_base_url, enabled, timestamps.
  **НЕТ колонки api_key** (решение senior Q2: ключ Jackett живёт в `.env`
  `JACKETT_API_KEY`, nginx инжектирует `?apikey=`; реестр хранит метаданные
  и статус, не секреты).

## Security

- Открытый реестр не отдаёт ключи (ни api_key в таблице, ни в ответах API —
  pinned тестом); secret-leak check в smoke: 0 вхождений admin-ключа в логах.
- Admin-guard fail-closed (503 при unset-ключе); constant-time compare.
- Секреты не логируются (errors name the variable, не value).
- Plaintext HTTP только внутри сети (ADR-032/034); TLS терминируется на
  reverse-proxy; reqwest без TLS-бэкенда.

## Testing

`cargo fmt --check`, `cargo clippy --all-targets -- -D warnings`,
`cargo test` — CI-джоб `rust` покрывает crate автоматически (ADR-025 решение 4).
16 тестов crate (seed, admin-key, MemoryStore CRUD, health cache TTL, poller
healthy/unhealthy/refused/non-success/disabled-skip, handlers: healthz, open
list shape camelCase + no api_key, admin guard, create/duplicate/invalid,
patch/delete/404/401); live wire-тест против pgrust v0.4-beta гейтнут env
`OMP_BILLING_TEST_DATABASE_URL` (CI без БД). Фактические результаты прогонов —
в отчёте задачи (`.superpowers/sdd/2026-12-26-mobile-torrserver/task-billing-crate-report.md` §6).

Docker: multi-stage `rust:1.100.1` (+musl-tools) → static musl binary →
`debian:bookworm-slim` nonroot (uid 10001). **Build context = корень workspace
`core/rust/`** (cargo требует все workspace members), Dockerfile лежит в crate-
каталоге (compose: `dockerfile: crates/omp-billing/Dockerfile`).

## Compatibility and Versioning

API: camelCase JSON; timestamps — epoch-ms числа (не ISO; решение builder'а,
отчёт §7.3 — mobile держит их числами). Коды ошибок расширили backend-набор:
`not_found` (404), `conflict` (409) + `invalid_body`/`unauthorized`/`internal`.
Toolchain pin 1.100.1 (ADR-025); обновления зависимостей — отдельным решением
с обоснованием в Cargo.toml.

## Acceptance Criteria

Реализовано и проверено (отчёт crate, 2026-12-26): registry CRUD + seed +
health-поллинг + `/healthz` + graceful shutdown; платёжные `billing_*` таблицы
(только миграции); fmt/clippy/test OK; live pgrust wire-тест PASSED
(connect + migrations + idempotent re-run + CRUD round-trip); docker build OK;
e2e smoke (image + pgrust): healthz, seed-реестр через прокси-URL, poller
не роняет сервис при unreachable, admin 401/401/201/204, 0 утечек ключа в
логах.

## Related ADRs

- ADR-037 (Billing Topology) — топология, `billing_*` в pgrust, §6 addressing.
- ADR-025 (Rust Core Stack) — workspace, toolchain, лицензии, tokio opt-in.
- ADR-034 (pgrust) — БД, wire-совместимость, секреты в `.env`.
- ADR-009 (Payment Model) — гейт: платёжный код запрещён до юр-гейтов.
- ADR-010 / ADR-032 — healthchecks/stateless; plaintext MVP за прокси.
- Документация: [[06-Backend/Accounts Billing and Entitlements|Accounts,
  Billing and Entitlements]], [[06-Backend/Deployment Stack|Deployment Stack]],
  [[07-Integrations/Parsers Ulov and Jackett|Parsers Ulov and Jackett]].

## Open Questions

- Цены тарифа «OMP Cloud» (monthly/yearly) — задаёт владелец в БД позже
  (billing spec §7 Q4-a; ADR-037 решение 7).
- Платёжные провайдеры/юрисдикция — ADR-009 (вне scope сервиса).
- Интеграция backend↔billing (entitlement-гейт Cloud TorrServer) — ADR-037
  §3/§5, отдельный шаг после юр-гейтов.
- curl в образе billing (упрощение compose healthcheck вместо bash
  `/dev/tcp`) — follow-up (отчёт compose-infra D2).
- ARM-target для образа — если сервер не x86_64.