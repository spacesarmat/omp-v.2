---
type: domain
status: detailing
tags: [backend, auth, billing]
---

# Accounts, Billing and Entitlements

Планируются Email и Telegram login с возможностью связать способы входа с одной учётной записью. Email-MVP реализован (2026-12-21, ветка `feat/adr005-auth-mvp`); Telegram — следующий ТЗ (схема forward-compatible).

Backend — источник истины для entitlement. Клиентские флаги не предоставляют доступ.

Рассматриваются YooMoney и криптовалютные платежи. До реализации обязательны юридическая проверка, анализ требований, возвратов, KYC/AML applicability и защита payment callbacks.

Платёжные провайдеры подключаются через adapters, не встраиваются в доменную логику подписок.

## omp-billing: скелет платёжной схемы (реализовано 2026-12-26, ветка feat/parsers-billing)

Платёжные таблицы `billing_*` (plans/subscriptions/payment_orders/
entitlements/billing_audit) созданы миграцией `0001_billing_schema.sql`
standalone-сервиса `omp-billing` в pgrust (ADR-037 решение 1: `billing_*` в
pgrust, schema_migrations отдельная у сервиса). Код провайдеров и
payment-endpoints отсутствуют — юр-гейты ADR-009 не пройдены (таблицы —
скелет; цены задаются в БД позже — ADR-037 решение 7). Интеграция
backend↔billing entitlement — гейт ADR-037 §5 (config-флаг, отдельный шаг).
Подробности — [[06-Backend/OMP Billing Service|OMP Billing Service]].

## Email-логин: реализовано (ADR-005 MVP, 2026-12-21)

Backend-реализация: пакет `backend/internal/auth` (миграция
`backend/migrations/0010_auth.sql`); дизайн —
`docs/superpowers/specs/2026-12-21-adr005-auth-mvp-design.md` (утверждён
владельцем 2026-12-21).

### Схема (миграция `0010_auth.sql`)

- `accounts` — `id uuid PK`, `email text UNIQUE` (нормализованный; NULL
  разрешён и повторяется — telegram-only аккаунт появится позже без смены
  схемы), `created_at`;
- `email_login_codes` — `code_hash` (SHA-256 hex), `attempts`,
  `expires_at`, `consumed_at`; один активный код на email (новый запрос
  деактивирует предыдущий; backstop — частичный уникальный индекс
  `email_login_codes_one_active ... WHERE consumed_at IS NULL`,
  замена кодов сериализована per-email advisory xact lock внутри
  транзакции); spent-строки - и consumed, и expired-never-consumed старше
  `codeSweepRetention` (= `CodeTTL`, 10 мин) - удаляет `SweepExpiredCodes`
  (janitor, 5 мин);
- `sessions` — `token_hash` (SHA-256 hex от 32 байт CSPRNG) PK,
  `account_id` FK, `device_id` (NULL = user-сессия), `last_seen_at`;
  скользящий TTL 30 дней (`SessionTTL`, вычисляется по часам БД при
  Lookup), продление `last_seen_at` коалесцируется (раз в час);
- `auth_audit` — append-only аудит чувствительных операций; email только
  хэшем (приватность, прецедент `0003`).

### Endpoints (`/v1/auth/*`, handler.go)

- `POST /v1/auth/email/code` — `{"email"}` → **202** всегда (нет оракула
  существования аккаунта);
- `POST /v1/auth/email/verify` — `{"email","code"}` → **200**
  `{"token","accountId"}`; аккаунт создаётся при первом успешном входе
  (`uuid.New()`, v4 — серверный прецедент); неверный/исчерпанный код →
  401 `invalid_code`, истёкший → 401 `code_expired`;
- `POST /v1/auth/logout` — Bearer-сессия (session-only; device-токены
  отзываются через `/v1/devices/{id}`) → **204**.

Ошибки — `{"error":"<code>"}`: `invalid_body` (400, в т.ч. «хвостовой
мусор» после JSON — тело проверяется до обработки, strict decode до
EOF), `body_too_large` (413, cap 4 KB), `invalid_email` (400),
`rate_limited` (429 + `Retry-After`, целые секунды), `unauthorized`
(401), `internal` (500). `Cache-Control: no-store` ставится в
`ServeHTTP` ДО dispatch — покрывает и mux-default 404/405. Сбой
persisted-revoke (logout / device-revoke) → 500, а не ложный успех.

### Лимиты и коды

- Код: 6 цифр (`CodeLength`), `crypto/rand`, TTL 10 минут (`CodeTTL`),
  5 попыток (`CodeMaxAttempts`);
- Rate limits: 3 запроса / 15 мин на email + 5 / мин на IP на code и
  verify (раздельные `IPLimiter`); X-Forwarded-For НЕ доверяется
  (решение владельца 2026-12-18);
- Audit-события: `code_requested`, `code_verified`, `login`, `logout`,
  `rate_limited`, `code_rejected`; сбой аудита логируется
  (`auth_audit_failed`), но не валит запрос.

### EmailProvider

Порт `EmailProvider` + `DevEmailProvider` (логирует событие доставки,
email — только хэш; plaintext-код в логах только при явном
`exposeCodes`, по умолчанию false). Production-провайдер (SMTP /
транзакционный сервис) — отдельный адаптер следующим ТЗ; интерфейс уже
готов.

### Серверный бинарь и janitor (2026-12-21, ветка `feat/server-binary`)

Backend стал запускаемым: `backend/cmd/omp-server` — composition root,
который при старте применяет миграции и поднимает auth + userdata на одном
mux.

- **CORS (2026-12-25, ADR-032 prerequisite)** — middleware `withCORS`
  оборачивает mux (`withHijackCleaner(withCORS(mux))`): `OPTIONS`
  preflight → 204 до роутинга с `ACAO: *`,
  `Methods: GET/POST/DELETE/OPTIONS`, `Headers: Authorization,
  Content-Type, X-Client-Version, X-Pairing-Secret`, `Max-Age: 600`;
  обычные ответы получают `ACAO: *` + `Expose-Headers: Retry-After`
  (429-backoff пейринга). `ACAO *` обоснован Bearer-in-header-авторизацией
  без cookies; DELETE нужен wipe/device-revoke. Тесты — `cors_test.go`,
  live-проверка preflight — 2026-12-25.
- **Миграции при старте** — `backend/internal/db` (`Migrate`): runner-owned
  таблица `schema_migrations (name, applied_at)`, per-file `pool.Exec`
  (один multi-statement запрос = одна implicit-транзакция на файл),
  fix-forward resume; повторный запуск на уже-мигрированной БД — no-op
  (проверено smoke-тестом: рестарт без «already exists»).
- **Janitor (закрывает F7)** — тикер каждые 5 мин: `auth.SweepExpiredCodes`
  (spent-строки `email_login_codes`) + `auth.Store.SweepExpired` (истёкшие
  сессии). Сбой sweeping'а логируется и повторяется, процесс не валит.
- **Конфигурация** — env (`DATABASE_URL`, `ADDR`, `DEV_EMAIL_PROVIDER`,
  `PAIRING_TOKEN_KEY` = 64 hex); значения секретов никогда не логируются,
  ошибки называют переменную без значения. Без `DEV_EMAIL_PROVIDER` сервер
  не стартует (production email-провайдер — follow-up).
- **Безопасность/таймауты** — ReadHeader 5 s / Read 30 s / Write 30 s /
  Idle 120 s; обёртка `hijackCleaner` снимает deadlines с hijack-соединений,
  чтобы долгий WebSocket `/v1/events` не умирал на WriteTimeout. Graceful
  shutdown по SIGINT/SIGTERM (10 s); оговорка MVP: hijack-соединения
  (живые WS) `Shutdown` не ждёт — обрыв абортивный (клиент ещё не
  подключён; WS-drain — follow-up).
- **Зависимости** — не добавлены (`go.mod`/`go.sum` не менялись; pgx/uuid/
  stdlib).

Подробности запуска и таблица лимитов — `backend/cmd/README.md`.
