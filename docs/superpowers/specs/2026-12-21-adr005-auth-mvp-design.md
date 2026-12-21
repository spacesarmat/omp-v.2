# ADR-005 MVP: аккаунты и email-логин (passwordless): дизайн

Дата: 2026-12-21. Объём подтверждён владельцем 2026-12-21 (вопросы 1:1):
**полный ADR-005 MVP, только backend**. Решения владельца этого дня:
passwordless-код по email; EmailProvider-адаптер + dev-драйвер (без
внешних сервисов); схема проектируется под email+telegram, реализуется
email (telegram — следующий ТЗ); сессии — скользящий TTL 30 дней,
персистентные в Postgres; 3 endpoints с автосозданием аккаунта; клиент
— отдельное ТЗ (app-wiring).

## 1. Цель и границы

**Цель:** замкнуть цепочку ADR-030 end-to-end на backend: появление
системы аккаунтов (её в backend нет — verified 2026-12-21: в миграциях
нет таблиц accounts/users, «аккаунт» = непрозрачный UUID) + выдача
пользовательских сессий, которые уже потребляет `userdata.Handler`
(sync/pull/bootstrap/pairing-approve/devices — всё session-only).

**В границах:**
- миграция `0010_auth.sql`: `accounts`, `email_login_codes`, `sessions`,
  `auth_audit`;
- пакет `backend/internal/auth`: репозиторий аккаунтов, сервис кодов,
  EmailProvider-порт + dev-драйвер, персистентный SessionStore,
  HTTP-handler (`/v1/auth/*`);
- seam в `userdata.Handler`: поле `sessions *SessionStore` → интерфейс
  (см. §6) — production wiring на персистентный стор, тесты userdata
  продолжают использовать in-memory двойника;
- rate limits (per-email + per-IP) и audit чувствительных операций
  (Security Principles: «Rate limits, quotas и audit чувствительных
  операций», «Secrets не в клиенте и не в логах»);
- тесты: testcontainers-postgres (существующий паттерн
  `service_test.go`) + fake EmailProvider.

**Вне границ (явно, не делать):**
- telegram-login (схема forward-compatible: `accounts.email` nullable
  unique; telegram добавит `auth_methods` следующим ТЗ);
- production email-провайдер (SMTP/транзакционный сервис) — отдельный
  adaptor с ключами владельца;
- клиентская часть (экраны, хранение токена) — app-wiring ТЗ;
- refresh-токены, список/отзыв чужих сессий (`GET/DELETE /v1/sessions`),
  merge аккаунтов, entitlement/billing;
- server binary / production wiring (`cmd/` пуст — verified; отдельный
  follow-up ADR-030).
  (заметка 2026-12-21: follow-up закрыт — серверный бинарь
  `backend/cmd/omp-server` реализован, ветка `feat/server-binary`;
  production email-провайдер и app-wiring остаются отдельными ТЗ.)

## 2. Схема (миграция `0010_auth.sql`)

```sql
CREATE TABLE accounts (
    id         uuid        PRIMARY KEY,
    email      text        UNIQUE,          -- нормализованный email; NULL
    created_at timestamptz NOT NULL DEFAULT now()
);
-- email NULL разрешён (UNIQUE в Postgres допускает множественные NULL):
-- аккаунт только-через-telegram появится позже без миграции схемы.

CREATE TABLE email_login_codes (
    id          uuid        PRIMARY KEY,
    email       text        NOT NULL,       -- нормализованный email
    code_hash   text        NOT NULL,       -- SHA-256 hex (паттерн device_tokens/pairing)
    attempts    int         NOT NULL DEFAULT 0,
    expires_at  timestamptz NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    consumed_at timestamptz
);
CREATE INDEX email_login_codes_email ON email_login_codes (email);
-- Один активный код на email: новый запрос кода деактивирует
-- предыдущий (consumed_at = now()), как quarantine-правило pairings.
-- DATABASE BACKSTOP (правка PR #65 review): частичный уникальный индекс
-- делает инвариант schema-enforced — не более ОДНОЙ unconsumed-строки на
-- email. Сервис сериализует замену per-email (advisory xact lock внутри
-- транзакции requestCode), поэтому в норме ограничение не срабатывает;
-- оно превращает будущую логическую ошибку в громкий 23505 вместо двух
-- одновременно рабочих кодов.
CREATE UNIQUE INDEX email_login_codes_one_active
    ON email_login_codes (email) WHERE consumed_at IS NULL;

CREATE TABLE sessions (
    token_hash  text        PRIMARY KEY,    -- SHA-256 hex от 32 байт CSPRNG
    account_id  uuid        NOT NULL REFERENCES accounts (id),
    device_id   text,                       -- nullable: user-сессия или device-сессия
    created_at  timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_account ON sessions (account_id);
-- Скользящий TTL 30 дней: срок = last_seen_at + 30d, вычисляется при
-- Lookup; продление = обновление last_seen_at (с коалесценцией записей,
-- §5). Явного expires_at-столбца нет — истечение ленивое + janitor.

CREATE TABLE auth_audit (
    id          uuid        PRIMARY KEY,
    event       text        NOT NULL,       -- code_requested|code_verified|login|logout|rate_limited|code_rejected
    email_hash  text,                       -- SHA-256 от нормализованного email (минимизация данных)
    account_id  uuid,
    ip          text,
    created_at  timestamptz NOT NULL DEFAULT now()
);
```

Precedents: `token_hash`/`poll_secret_hash` — существующий паттерн
хранения секретов как SHA-256 (0002:202-228); `deletion_audit` — паттерн
audit-таблицы (0003). Legacy-миграция не нужна (backend не в production —
решение владельца 2026-12-18, прецедент п.5 ADR-030).

## 3. Endpoints (wire-контракты)

Стиль — как у существующих `/v1/*`: JSON, wire-коды ошибок snake_case
(`invalid_body`, `rate_limited` — прецеденты 0002-эпохи и register).

### `POST /v1/auth/email/code` — запрос кода
- Запрос: `{"email": "user@example.com"}` (trim + lowercase; базовая
  валидация: длина ≤ 254, один `@`, без пробелов; невалидный → 400
  `invalid_email`).
- Ответ: **202** всегда (нет утечки существования аккаунта; аккаунты
  создаются при verify, так что «существование» и так не раскрывается,
  но единый ответ убирает side-channel по времени/коду).
- Код: 6 цифр, `crypto/rand`; TTL 10 минут; новый запрос деактивирует
  предыдущий активный код этого email.
- Rate limits: **3 запроса / 15 мин на email** + **5 / мин на IP**
  (`IPLimiter`, X-Forwarded-For НЕ доверяется — решение владельца
  2026-12-18, прецедент handler.go:663). Превышение → 429
  `rate_limited` + audit `rate_limited`.

### `POST /v1/auth/email/verify` — проверка кода → сессия
- Запрос: `{"email": "...", "code": "123456"}`.
- Успех: **200** `{"token": "<64 hex>", "accountId": "<uuid>"}` —
  токен отдаётся ровно один раз (в БД только SHA-256).
  Upsert аккаунта: email найден → существующий `account_id`; нет →
  новый `accounts` (id = `uuid.NewV7()`? — сверить с клиентским
  прецедентом UUIDv7 в `modules/userdata/profiles.ts`; серверный
  прецедент register — `uuid.New()`, выбрать по факту кода).
- Ошибки: неверный код → 401 `invalid_code` (атрибуты: счётчик attempts
  в БД; **5 попыток** на код — исчерпание деактивирует код); истёк/
  деактивирован → 401 `code_expired`; тот же per-IP limiter 5/мин на
  verify (защита от brute-force 6-значного кода: 10^6 / (5/мин) ≈ 3.5
  суток на один IP — дополнительно per-email лимит attempts закрывает
  распределённый перебор).
- Audit: `code_verified` / `code_rejected` (+`login` при выдаче сессии).

### `POST /v1/auth/logout` — отзыв сессии
- Bearer-заголовок (session или device token — оба валидны для выхода
  своего устройства; device-token проверка переиспользует
  (проверка переиспользует путь `authSync`).
- Успех: **204**. Отзываемая сессия = сессия по bearer'у запроса.
  Audit: `logout`.

## 4. EmailProvider (порт + dev-драйвер)

```go
type EmailMessage struct {
    To   string // нормализованный email
    Code string // 6-значный код (plaintext — только для доставки)
}
type EmailProvider interface {
    Send(ctx context.Context, msg EmailMessage) error
}
```

- `DevEmailProvider`: структурированный лог (`email` — ХЭШ, код —
  plaintext ТОЛЬКО при явном конфиг-флаге `AUTH_DEV_EXPOSE_CODES=true`;
  по умолчанию false и в prod-конфигурации запрещён — Security
  Principles «Secrets не в логах»). Назначение: ручная e2e-проверка на
  dev-контуре.
- Тесты: `fakeEmailProvider` (capture in-memory) — код достаётся
  напрямую, лог не проверяется.
- Production-провайдер — следующий адаптер (решение владельца о
  сервисе/ключах — отдельно; интерфейс уже готов).

## 5. Sessions: персистентный стор + seam в userdata

**Интерфейс** (в `internal/auth` или как seam-типа в userdata — точное
место по итогам проверки architecture-checks):

```go
// Фактическая поверхность (userdata.Sessions, verified по коду после
// батча правок PR #65 review): ctx-параметры для pgx-реализации;
// Revoke/RevokeDeviceSessions возвращают error — сбой DELETE больше не
// глотается (logout/device-revoke отвечают 500 и клиент ретраит).
type Sessions interface {
    Issue(ctx context.Context, accountID uuid.UUID, deviceID string) (string, error)
    Lookup(ctx context.Context, token string) (uuid.UUID, bool)
    Revoke(ctx context.Context, token string) error
    RevokeDeviceSessions(ctx context.Context, deviceID string) error
    OnRevoke(token string, fn func()) func()
}
```

(поверхность = фактическое использование в userdata, verified
2026-12-21: handler.go:516,561,936,1332 + тесты; сигнатуры обновлены
батчем правок PR #65 review — precedent корректировки спеки: 6e4e151).

- `userdata.Handler`: поле `sessions *SessionStore` → этот интерфейс.
  **In-memory `SessionStore` остаётся** как тестовый двойник ( userdata-
  тесты не трогаются — минимальный churn, ~1 строка в конструкторе).
- `auth.Store` (персистентный, pgx-pool):
  - `Issue`: 32 байта CSPRNG → hex; в БД `token_hash = SHA-256(token)`;
  - `Lookup`: `WHERE token_hash = $1`; проверка `last_seen_at + 30d >
    now()` (иначе — false + lazy delete); при успехе продление:
    `UPDATE last_seen_at = now()` **только если** старое `last_seen_at`
    старше 1 часа (коалесценция записей — не пишем на каждый запрос);
  - `Revoke`/`RevokeDeviceSessions`: delete + fire OnRevoke-watchers
    (семантика Greptile PR #43 P1 сохраняется); ошибка DELETE
    ВОЗВРАЩАЕТСЯ вызывающему (правка PR #65 review): при сбое
    in-memory-состояние не трогается, handler отвечает 500;
  - watchers in-memory (WS-сокеты живут в одном процессе — как сейчас);
  - janitor: периодический `DELETE ... WHERE last_seen_at + 30d < now()`
    (или ленивое удаление при Lookup — решение измерить в плане). Оба
    пути истечения (ленивое удаление при Lookup и sweep) помечают
    hash в revoked-set и СТРЕЛЯЮТ watchers (правка PR #65 review,
    CWE-613). Закрытие — CLEANUP-TRIGGERED, не deadline-triggered:
    таймера истечения нет, поэтому отзывчивый сокет остаётся открытым,
    пока следующий Lookup этого токена или janitor-sweep не обработает
    истечение (автоматический sweep в MVP отложен — план F7).
- device-сессии (Issue с deviceID) сохраняют поведение pairing/WS-тестов.

## 6. Rate limiting и audit

- Переиспользование `IPLimiter` (fixed-window, string-keyed —
  iplimiter.go) для per-IP; per-email лимиты — тот же fixed-window на
  key=email (2 окна: 3/15мин code, 5/мин verify — либо один счётчик с
  разными порогами; детали в плане).
- `auth_audit`: события из §3; email только хэшем (минимизация данных).
  Retention-политика — отдельно (Security Principles «определённые
  retention policies»): предложить 90 дней в плане.

## 7. Пакет и структура

`backend/internal/auth/`:
- `accounts.go` — репозиторий (upsert по email, get by id);
- `codes.go` — сервис кодов (создание/проверка/атрибуты, хэши);
- `provider.go` — `EmailProvider` + `DevEmailProvider`;
- `store.go` — персистентный `SessionStore` (pgx);
- `handler.go` — HTTP-handler `/v1/auth/*` (регистрация маршрутов — как
  в userdata.Handler: тот же mux-подход, без нового фреймворка);
- `audit.go` — запись audit-событий;
- тесты: `*_test.go` по файлам + `auth_test.go` (testcontainers, как
  `service_test.go`).

Зависимости: **ноль новых** (pgx, uuid, stdlib — уже в go.mod; сверить
версию google/uuid для NewV7 в плане — Version Awareness).

## 8. Тесты и проверки

- Unit: нормализация/валидация email; lifecycle кода (создание,
  деактивация предыдущего, attempts, истечение); хэш-совпадения;
  sliding-TTL логика (last_seen_at коалесценция);
- Handler-интеграционные (testcontainers): 3 endpoints, все ветки
  ошибок, rate limits (429), audit-записи, автосоздание аккаунта,
  повторный вход тем же email = тот же account_id;
- userdata-регрессия: весь существующий набор зелёный с interface-швом
  (in-memory двойник);
- `go vet`/build/существующий CI (backend job) — зелёный;
- **Проверки на реальных устройствах — вне задачи** (отдельное ТЗ,
  решение владельца).

## 9. Доставка

- Ветка `feat/adr005-auth-mvp` + PR (конвенция репо, прецеденты #61-64);
- findings-политика: все замечания CodeRabbit/Greptile любой severity
  исправляются до merge (правило владельца);
- merge — только после явного подтверждения владельца + зелёный CI;
- docs в том же PR: спека `06-Backend/Accounts Billing and Entitlements.md`
  (status proposed → detailing с фактами MVP), заметка в ADR-005,
  страница модуля/дока backend по шаблону, ADR-030 follow-up-строка.

## 10. Риски

1. **Interface-шов в userdata** — средний риск регрессии в
   session-only поверхностях; митигация: in-memory двойник для старых
   тестов + полный прогон регрессии.
2. **Brute-force 6-значного кода** — митигация: attempts-лимит на код,
   per-IP и per-email лимиты, audit; зафиксировано в §3.
3. **Write-амплификация sliding-TTL** — митигация: коалесценция
   (обновление раз в час на активную сессию).
4. **uuid.NewV7 vs uuid.New** — серверный прецедент register —
   `uuid.New()` (v4); клиент использует v7 для профилей. Для accounts
   выбрать по факту кода в плане (No Guessing — не заявлять v7 заранее).
5. **AUTH_DEV_EXPOSE_CODES** — риск accidental-enable в prod: флаг
   по умолчанию false + документированный запрет для prod-конфигурации; production
   -провайдер заменяет dev-драйвер целиком.