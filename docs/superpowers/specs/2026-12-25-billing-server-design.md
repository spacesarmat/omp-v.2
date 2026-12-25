# ТЗ: Серверная часть биллинга (Rust) + UI управления подпиской

- status: draft (ожидает утверждения владельца)
- date: 2026-12-25
- owner decisions input: чат 2026-12-25 (топология A, UI в scope; пп. 3–4 ниже — предложения агента, требуют подтверждения)
- related: ADR-004, ADR-009, ADR-010, ADR-025, ADR-034; `docs/knowledge/06-Backend/Accounts Billing and Entitlements.md`; `docs/knowledge/08-Security/Security Principles.md`

## 1. Назначение и зачем

OMP продаёт доступ к Cloud TorrServer (ADR-004: backend — источник истины
для entitlement). Нужен серверный модуль биллинга: приём платежей (фиат и
крипта через adapters, ADR-009), учёт подписок, выдача/отзыв entitlement и
web-UI для управления подпиской. Модуль — новый Rust-сервис в Docker-стеке,
переносимый на реальный сервер без переписывания (12-factor, ADR-010/034).

## 2. Goals / Non-goals / Anti-goals

**Goals:**
- Rust-сервис `omp-billing`: домен подписок/entitlement + payment adapters.
- Провайдер-агонстичная архитектура: добавление/отключение провайдера =
  конфигурация (Precondition №4 ADR-009).
- Безопасные payment callbacks: подпись/HMAC, идемпотентность, replay-защита,
  rate limits (ADR-009, Security Principles).
- Entitlement проверяется только сервером; клиентским флагам доверия нет
  (ADR-004).
- Деплой: Docker compose-сервис рядом с Go-бэкендом и pgrust; перенос на
  реальный сервер = тот же compose + `.env`.
- Web-UI (apps/client): страница подписки — статус, оплата, история, отмена.

**Non-goals:**
- Интеграция конкретных платёжных провайдеров в коде — за гейтом
  Preconditions ADR-009 (юрисдикция, юр-заключения); ТЗ фиксирует интерфейсы
  и один целевой провайдер как config-выбор.
- Переписка Go-бэкенда на Rust (отдельное решение по ADR-034).
- Mobile UI биллинга (отдельное ТЗ).
- Бэкапы/restore-инфраструктура (уже покрыты ADR-010; биллинг наследует).
- Telegram-login и прочие auth-темы (ADR-005 трек).

**Anti-goals:**
- Хранить secrets провайдеров в образе/репозитории/логах.
- Встраивать детали провайдеров в доменную логику подписок.
- Доверять клиентским флагам entitlement.
- Ослаблять CI-гейты ради прохождения.

## 3. Constraints

- ADR-009: фиат и крипта с старта; adapters; домен не знает провайдеров;
  **платёжный код не пишется до Preconditions** (юрисдикция, юр-проверка
  фиат-провайдера, крипто-KYC/AML заключение). ТЗ и скелет/интерфейсы — можно;
  production-интеграция провайдера — после гейта.
- ADR-004: entitlement — источник истины сервер.
- ADR-010: cloud-ready дисциплина (env-конфиг, миграции как код, healthcheck,
  structured logs, stateless).
- ADR-034: pgrust `malisper/pgrust:v0.4-beta` (AGPL-3.0, лицензионная оценка —
  follow-up владельца); Docker-стек; secrets только в gitignored `.env`.
- ADR-025: Rust workspace `core/rust/`, toolchain pin 1.100.1, edition 2024;
  CI-джоб `rust` (fmt/clippy -D warnings/test) уже есть — новый crate
  попадает под него автоматически.
- Security Principles: HMAC-подпись callbacks, allowlist IP где возможно,
  rate limits, минимизация данных плательщиков, retention policies.
- Plaintext HTTP MVP (ADR-032): наружу только через reverse-proxy с TLS.

## 4. Approaches (топология)

- **A — отдельный Rust-сервис `omp-billing` рядом с Go-бэкендом** (выбран
  владельцем 2026-12-25): свой контейнер, своя ответственность (платежи +
  entitlement), Go-бэкенд запрашивает entitlement. Не трогает рабочий MVP.
- **B — начало переписи бэкенда на Rust**: против ADR-034 («переписка
  Go→Rust — отдельное решение») и выбрало бы MVP. Отклонено.
- **C — биллинг внутри Go-бэкенда**: против требования «использовать RUST».
  Отклонено.

## 5. Архитектура серверной части

### 5.1 Размещение и процесс

- Crate `core/rust/crates/omp-billing` (workspace `core/rust/`, ADR-025):
  bin `omp-billing` (tokio, axum), миграции встроены (прецедент Go-бэкенда).
- Async: tokio opt-in (ADR-025 §6 — есть реальный потребитель: HTTP-сервер).
- Конфиг: env (`DATABASE_URL`, `ADDR`, `PROVIDER_*`, `WEBHOOK_SECRET`);
  секреты никогда не логируются; ошибки называют переменную без значения
  (прецедент `backend/cmd/README.md`).
- Graceful shutdown SIGINT/SIGTERM; healthcheck-эндпоинт `/healthz`.

### 5.2 Домен (provider-agnostic)

- Сущности: `plans` (тарифы), `subscriptions` (account_id, plan, status
  active/past_due/canceled/expired, период), `payment_orders` (внешний id
  провайдера, сумма, валюта, статус, idempotency key), `entitlements`
  (account_id → активная подписка), `billing_audit` (append-only, emails —
  только хэши, прецедент `0003`/`0010_auth.sql`).
- Порт `PaymentProvider` (создать сессию оплаты, подтвердить, отменить,
  webhook-verify); домен подписок не знает деталей провайдеров (ADR-009).
- Entitlement: `GET /v1/billing/internal/entitlement/{accountId}` — только
  внутренняя сеть (compose), для Go-бэкенда. ADR-004 «backend — источник
  истины» уточняется: учётом платёжного состояния — биллинг-сервис;
  фиксируется ADR-037 (draft в этом ТЗ).
- Таймеры (janitor, прецедент Go-бэкенда): истечение подписок и orders,
  sweep spent-строк; сбой тика логируется, процесс не валит.

### 5.3 Провайдеры (гейт ADR-009)

- Фиат adapter №1: YooKassa-подобный (Redirect Checkout + webhook) —
  **предложение, требует jurisdiction-решения владельца**; включение = config.
- Крипто adapter №1: **предложение — USDT TRC-20 через API-процессор**
  (архитектура adapter-agnostic; KYC/AML — юр-гейт ADR-009 Precondition №3).
- Callback всех провайдеров: HMAC-подпись, идемпотентность по order id,
  replay-защита (timestamp + nonce), allowlist IP где возможно, rate limits.

### 5.4 API (внешний, через proxy с TLS)

- `GET /v1/billing/plans` — тарифы;
- `GET /v1/billing/subscription` — статус подписки аккаунта (Bearer);
- `GET /v1/billing/payments` — история платежей аккаунта (Bearer;
  `{ payments: [{ orderId, createdAt, amount, currency, status,
  planInterval }] }`, сортировка desc по `createdAt`; источник для
  страницы «Подписка» — UI ТЗ §6);
- `POST /v1/billing/checkout` — создать сессию оплаты → URL провайдера;
- `POST /v1/billing/webhook/{provider}` — callbacks (HMAC, идемпотентно);
- `POST /v1/billing/cancel` — отмена подписки;
- Ошибки в формате существующего бэкенда: `{"error":"<code>"}`,
  `invalid_body`/`rate_limited`/`unauthorized`/`internal` (прецедент
  `0010_auth.sql`/handler.go).

### 5.5 БД

- pgrust (ADR-034): тот же инстанс, таблицы с префиксом `billing_`;
  миграции внутри omp-billing (schema_migrations отдельная для сервиса).
  Wire-совместимость с Postgres 18 сохранена (путь миграции на
  Postgres-совместимую БД — follow-up AGPL-оценки).

### 5.6 Деплой

- `core/rust/Dockerfile`-подобный multi-stage: rust:1.100.1 builder →
  slim nonroot runtime (статический бинарь + встроенные миграции).
- compose-сервис `omp-billing` (зависит от `db`; БД наружу не публикуется);
  `.env.example` — шаблон секретов; healthcheck через `/healthz`.
- Перенос на реальный сервер: тот же compose + `.env` + volume state
  (ADR-010/034); бэкапы pgrust — существующая процедура.

## 6. UI ТЗ (web, apps/client)

- Страница «Подписка» (роут + вход из settings, прецедент существующих
  settings-страниц): текущий тариф и статус (active/past_due/expired),
  кнопки «Продлить»/«Перейти на тариф» (redirect на checkout провайдера),
  «Отменить», история платежей (даты, суммы, статусы), пустое состояние
  «нет активной подписки» с списком тарифов.
- i18n: строки в существующем каталоге i18n (прецедент `catalog.ts`).
- Стили: существующая дизайн-система client (жёлтый #F5B700 / тёмный
  #101115 для CTA — прецедент mobile-спеки; для web — по текущим токенам
  client).
- Безопасность UI: никаких платёжных секретов на клиенте; статус
  entitlement — только с сервера; после webhook-подтверждения — refetch
  статуса (без optimistic-флагов).
- Mobile UI — отдельное ТЗ (non-goal).

## 7. Предложения агента по неподтверждённым пунктам (требуют подтверждения владельца)

**Статус 2026-12-25: builder-check вопросы подтверждены владельцем (все — вариант a):**

1. **Auth omp-billing:** Bearer-запросы клиентов валидируются через
   внутренний endpoint Go-бэкенда (единая точка правды, без дублирования
   секретов в billing).
2. **Addressing веб-клиента:** тот же base URL omp-server; reverse proxy
   маршрутизирует `/v1/billing/*` в omp-billing; клиент знает один URL.
3. **Wiring:** standalone compose-сервис `omp-billing` без интеграции в
   Go-бэкенд до прохождения юр-гейтов ADR-009; включение — config-флагом.
4. **План-модель:** подтверждена — один тариф «OMP Cloud» (месячный и
   годовой), без trial, цены не заданы (задаются в БД позже); смена
   monthly↔yearly = cancel + новый заказ без proration.

Оставшиеся предложения (без изменений):

- **Крипта (вопрос 4):** USDT TRC-20 через API-процессор (см. 5.3), за
  юр-гейтом.
- **Топология entitlement (вопрос 2, детализация):** биллинг-сервис хранит
  платёжное состояние и entitlement; Go-бэкенд проверяет через внутренний
  endpoint; ADR-037 фиксирует уточнение ADR-004. **Подтверждено владельцем
  2026-12-26 (ADR-037 approved):** fail-closed с last-known кэшем при
  недоступности биллинга; mTLS service-to-service; scope ADR-037 —
  топология + entitlement (провайдеры остаются в ADR-009).

## 8. Проверки

- CI `rust` (ADR-025): cargo fmt/clippy -D warnings/test покрывают новый
  crate автоматически; contract-тесты adapters (fake provider).
- compose e2e: stack поднимается, `/healthz` зелёный, webhook-тест с
  fake-провайдером (HMAC ок/битый, replay, идемпотентность).
- UI: pnpm lint/build/test (существующие гейты).
- Реальные провайдеры — только после юр-гейта; в ТЗ/README — явная отметка.

## 9. Gates и открытые вопросы (вне builder-scope)

1. Юрисдикция/рынок (ADR-009 Precondition №1) — решение владельца; блокирует
   выбор фиат-провайдера и крипто-легальность.
2. Юр-заключения (фиат-договор/возвраты; крипто KYC/AML) — Preconditions
   №2–3.
3. ADR-037 (топология биллинга + уточнение entitlement, ADR-004) — **выполнено
   2026-12-26: ADR-037 создан и approved (решения владельца).**
4. Подтверждение п. 7 (план-модель, крипта, детализация топологии).
5. AGPL-оценка pgrust для распространяемого продукта (follow-up ADR-034).

## 10. Что остаётся builder

- Внутренняя структура crate (модули domain/adapters/http/store), выбор
  версий axum/tokio/serde в рамках workspace pin, формат webhook-payload
  нормализации, детали janitor-циклов, конкретные тексты i18n-строк UI.