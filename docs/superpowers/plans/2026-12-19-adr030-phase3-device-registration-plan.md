# ADR-030 Фаза 3 — Backend: регистрация устройств + верификация deviceId: план реализации

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Дата:** 2026-12-19
**Владелец:** spacesarmat
**Ветка:** `feat/adr030-phase3-device-registration` (от `origin/main` = `f8a66f5`)
**PR:** один PR на всю фазу (merge-commit, ветку сохранить — Established flow)
**Задача борда:** `adr030-001` (трекер ADR-030; фаза 3 = «Implementation / Migration» п.3)

**Goal:** Реализовать пункт 3 «Implementation / Migration» ADR-030: endpoint
регистрации устройств (session-домен phone/desktop), серверная верификация
`deviceId` push с per-op hold-кодом `DEVICE_UNKNOWN`, ротация `device_token`
при повторной регистрации, version-gated rollout верификации (clients-first).

**Architecture:** Endpoint регистрации — идемпотентный upsert строки `devices`
в одной транзакции (FOR UPDATE), повторная регистрация отзывает active
`device_tokens` устройства (D3.4, защита от клона). Верификация deviceId —
pre-check внутри `Service.Push` под `lockAccount`: неизвестный deviceId →
ВСЕ op'ы батча получают per-op `rejected DEVICE_UNKNOWN`, ничего не
коммитится (hold; клиент уже умеет — фаза 1). Гейт включается ТОЛЬКО при
настроенной минимальной версии клиента И заявленной клиентом версии >=
минимума (version-gated rollout, D5.2/F4): по умолчанию гейт выключен —
тёмный запуск, поведение legacy-клиентов не меняется.

**Tech Stack:** Go (`backend/internal/userdata`), pgx/v5, net/http ServeMux;
тесты — testcontainers postgres:17-alpine (`go test ./internal/userdata`
из `backend/`). Без новых зависимостей (semver-сравнение — own-хелпер,
прецедент ADR-030 Q5/D4.1: own-реализация ~20 строк без зависимости).

**Spec:** ADR-030 (`docs/knowledge/11-ADR/ADR-030 Offline-First Identity
Model.md`: D3.2, D3.4, D5, D5.2, D7, Q2, Amendment 1 F4,
«Implementation / Migration» п.3) — это и есть утверждённый дизайн (владелец
2026-12-16: «вариант А по всем»); спека `docs/knowledge/06-Backend/User Data
and Sync.md` (контракт `/v1/sync/*`, раздел devices, правило 15) обновляется
тем же изменением (Task 4).

---

## Изменение поведения (важно для ревью)

1. **Новый endpoint** `POST /v1/devices/register` (только user-сессия;
   device-token principal → 403 — registration вне sync-скоупа, spec pairing
   rule 3): body `{deviceId, name, platform}` → upsert строки `devices`
   (account_id из проверенной сессии, D7.1); повторная регистрация того же
   UUID тем же аккаунтом → UPDATE `name`/`platform`/`last_seen_at` + отзыв
   всех active `device_tokens` устройства (D3.4); UUID чужого аккаунта →
   409 (fail-closed, см. решение 1 ниже). Response `{status, deviceId}`
   (зеркалит pairing approve).
2. **Push: новый per-op reject-код** `DEVICE_UNKNOWN` (sync.go, блок
   reject-кодов): при ВКЛЮЧЁННОМ гейте и незарегистрированном `deviceId`
   пуша все op'ы батча → `rejected` c кодом `DEVICE_UNKNOWN`; ничего не
   коммитится; cursor/generation в ответе — текущие. Hold-семантика на
   клиенте уже реализована (фаза 1: `pushQueue.ts:68,616`,
   `store.ts:879 releaseDeviceHold`, тесты `pushQueue.test.ts:1421+`).
3. **Version-gated rollout** (D5.2/F4): верификация включается только если
   (а) у `Service` настроена минимальная версия (`SetDeviceVerifyMinVersion`,
   по умолчанию пусто = ВЫКЛЮЧЕНО) И (б) push-запрос заявил версию
   `X-Client-Version` >= минимума. Нет заголовка / старая версия / пустой
   порог → legacy-поведение (верификация не выполняется). Тёмный запуск:
   ни один клиент заголовок ещё не шлёт → гейт фактически выключен до
   деплоя клиентов с поддержкой регистрации.
4. **Миграций БД НЕТ** (ADR-030 «Миграции БД»: таблицы `devices`/
   `device_tokens` пригодны; backend не в production).
5. **Клиентский модуль `modules/userdata` НЕ меняется** (hold уже есть);
   отправка `X-Client-Version` и вызов register из приложения — app-wiring,
   отдельный follow-up (прецедент: `ensureFirstProfile` без app-вызова).
6. **Существующие тесты не должны потребовать правок** (гейт выключен по
   умолчанию; DeviceID в push раньше не потребляется — ADR D5.1).

## Global Constraints

- Spec-источник истины — ADR-030 (утверждён 2026-12-16); не менять
  утверждённые решения; спорные места — в «Решения для владельца».
- account_id — ТОЛЬКО из проверенного principal (сессия/deviceToken);
  device UUID не credential (D7.2/D7.7); секреты не логируются (D7.5).
- Без existence-leak между аккаунтами: конвенция `errDeviceNotFound`
  (`devices.go:161-163`) — чужая сессия не узнаёт о существовании чужого
  устройства другим кодом; для register решение 1 (409) согласуется с
  владельцем.
- Токен-паттерн pairing переиспользовать как есть (32 CSPRNG-байта → hex;
  SHA-256 от hex-строки; AES-256-GCM; `pairing.go:799-826`) — register
  ТОЛЬКО отзывает токены, новых не выпускает (решение 2).
- Go: gofmt + go vet чисто; тесты из `backend/`: `go test ./internal/userdata`
  (нужен Docker — testcontainers postgres:17-alpine).
- Go-файлы — CRLF, UTF-8 без BOM (конвенция репо); проверить перед коммитом.
- Коммиты — английские conventional, без Co-Authored-By, через
  `git commit -F <file>`; commit/push/PR/merge — ТОЛЬКО с явного разрешения
  владельца.
- Новые reject-коды — SCREAMING_SNAKE, как все per-op коды (sync.go:160-198).
- Rate limit register — fixed-window per-account, 10/мин (прецедент
  pairing approve; `NewPushLimiter(limit, window)`, `handler.go:216`).

## Review Focus

Классы входов/отказов, которые спека подразумевает, а тесты задач не
покрывают бы по умолчанию (каждая строка пинится тестом своей задачи):

1. **Клон с тем же UUID** ре-регистрируется, пока у оригинала жив токен →
   после register старый токен обязан провалить `VerifyToken` (D3.4).
   → Task 1: `TestDeviceRegistryRegisterRotatesTokens`.
2. **UUID чужого аккаунта** регистрируется из сессии другого аккаунта →
   409, чужая строка не меняется, устройство аккаунта-A продолжает
   работать; без existence-leak в другую сторону (решение 1). → Task 1/2:
   `TestDeviceRegistryRegisterCrossAccountConflict`,
   `TestHandleDeviceRegisterCrossAccountConflict`.
3. **Legacy-клиент** (без `X-Client-Version`) пушит с незарегистрированным
   deviceId при настроенном пороге → принято как раньше (нет регрессии,
   D5.2 clients-first). → Task 3: `TestPushDeviceVerifyLegacyClientsNotVerified`.
4. **Клиент под гейтом пушит до регистрации** → все op'ы `DEVICE_UNKNOWN`,
   sync_ops не растёт, cursor/generation не меняются, op'ы выживают для
   retry (F4: silent drop недопустим). → Task 3:
   `TestPushDeviceVerifyUnknownDeviceHoldsAllOps`.
5. **Device-token principal заявляет чужой deviceId** (даже зарегистрированный
  device того же аккаунта) → hold (атрибуция D5 + consent-токен привязан к
   deviceId пуша, spec rule 15). → Task 3:
   `TestPushDeviceVerifyDeviceTokenMismatchHolds`.
6. **Отозванное устройство re-регистрируется** → строка обновляется, токены
   остаются отозванными (отзыв — намерение пользователя, D3.3; token
   resurrection через session-endpoint недопустим). → Task 1:
   `TestDeviceRegistryRegisterRevokedStaysRevoked`.
7. **Невалидный/пустой deviceId под гейтом** → `DEVICE_UNKNOWN` hold
   (fail-closed; UUID-валидация D7.4), не 500. → Task 3:
   `TestPushDeviceVerifyMalformedDeviceIDHolds`.
8. **Параллельные register одного UUID** → одна строка, состояние
   согласованное (FOR UPDATE сериализует). → Task 1:
   `TestDeviceRegistryRegisterConcurrentSameUUID`.

---

## File Structure

| Файл | Ответственность |
|---|---|
| `backend/internal/userdata/devices.go` (modify) | `DeviceRegistry.Register` + sentinel-ошибки + константы лимитов |
| `backend/internal/userdata/handler.go` (modify) | route `POST /v1/devices/register`, `handleDeviceRegister`, `registerLimiter`, чтение `X-Client-Version` в `handlePush` |
| `backend/internal/userdata/sync.go` (modify) | `CodeDeviceUnknown`, гейт-поле `Service` + сеттер, `PushRequest.clientVersion` (unexported), pre-check в `Push`, `versionAtLeast` |
| `backend/internal/userdata/devices_test.go` (modify) | тесты Task 1 |
| `backend/internal/userdata/handler_test.go` (modify) | тесты Task 2 (route/auth/codes) |
| `backend/internal/userdata/pushpull_test.go` (modify) | тесты Task 3 (гейт, hold, legacy) |
| `docs/knowledge/06-Backend/User Data and Sync.md` (modify) | контракт register + `DEVICE_UNKNOWN` + version gate |
| `docs/knowledge/11-ADR/ADR-030 Offline-First Identity Model.md` (modify) | статус реализации фазы 3 |
| `docs/superpowers/plans/2026-12-19-...-plan.md` (этот файл) | коммитится с Task 4 |

---

## Решения для владельца (подтвердить ДО реализации)

1. **Cross-account re-registration → 409 `device_account_conflict`**
   (fail-closed). Альтернатива — ре-присвоение по D3.5/F2 (`UPDATE devices
   SET account_id = <новый>`), но D3.5 привязывает перенос к ПОВТОРНОМУ
   ПЕЙРИНГУ (TV-домен); session-endpoint чужого UUID = потенциальный угон
   через клон → рекомендация: 409, перенос только через ре-пейринг.
2. **Register НЕ выпускает device_token** (session — credential, D3.2/D7.2);
   ротация D3.4 = отзыв существующих active токенов. Новый токен
   выпускает только pairing approve. Рекомендация: так.
3. **Device-token principal с несовпадающим body `deviceId` →
   `DEVICE_UNKNOWN` hold** (fail-closed расширение D5: атрибуция + consent
   rule 15). Альтернатива — не проверять token-пуши (ADR буквально про
   сверку с устройствами аккаунта). Рекомендация: проверять.
4. **Лимиты полей**: `name` 1..100 руны, `platform` 1..50 (в спеке значений
   нет, pairing не валидирует; рекомендация — эти лимиты, зафиксировать в
   спеке Task 4).
5. **Имена wire-кодов ошибок register**: 400 `invalid_body` (форма/пустые
   поля), 400 `invalid_device_id` (UUID parse), 400 `invalid_name`,
   400 `invalid_platform`, 403 `forbidden` (device-token principal),
   409 `device_account_conflict`, 429 `rate_limited` + `Retry-After`.
6. **Версия клиента**: заголовок `X-Client-Version` ТОЛЬКО на
   `POST /v1/sync/push` (верификация — push-only; pull/bootstrap/state не
   меняются). Semver-сравнение own-хелпер `versionAtLeast` (major.minor.patch;
   неподтверждённая/пустая версия клиента → legacy, гейт не включается).

---

### Task 1: `DeviceRegistry.Register` (service-слой)

**Files:**
- Modify: `backend/internal/userdata/devices.go` (после `Revoke`, ~:200)
- Test: `backend/internal/userdata/devices_test.go`

**Interfaces:**
- Consumes: `DeviceRegistry{pool}`; SQL-паттерн отзыва токенов из `Revoke`
  (`devices.go:187-189`); конвенция `errDeviceNotFound` (без leak).
- Produces (используются Task 2):
  - `type RegisterInput struct { DeviceID uuid.UUID; Name string; Platform string }`
  - `func (r *DeviceRegistry) Register(ctx context.Context, accountID uuid.UUID, in RegisterInput) error`
  - sentinel-ошибки: `errDeviceAccountConflict` (409), `errRegisterNameInvalid`,
    `errRegisterPlatformInvalid` (400); константы
    `MaxDeviceNameRunes = 100`, `MaxDevicePlatformRunes = 50`.

- [ ] **Step 1: Написать падающие тесты** в `devices_test.go` (имена +
  ассерты; фикстура — существующий testcontainers-хелпер пакета):
  - `TestDeviceRegistryRegisterCreates` — Register нового UUID → строка
    `devices` создана (account_id, name, platform, `last_seen_at NOT NULL`); err nil.
  - `TestDeviceRegistryRegisterIdempotentUpdate` — два Register (смена name/
    platform) → ОДНА строка; name/platform/last_seen_at обновлены.
  - `TestDeviceRegistryRegisterRotatesTokens` — seed active-токена (INSERT
    device_tokens, паттерн `pairing_test.go`) → Register → `status='revoked'`,
    `revoked_at NOT NULL`; `VerifyToken` на старый токен → ошибка.
  - `TestDeviceRegistryRegisterRevokedStaysRevoked` — `Revoke` → Register →
    токен остаётся revoked; НОВЫЙ токен не создан (count не вырос).
  - `TestDeviceRegistryRegisterCrossAccountConflict` — строка аккаунта A →
    Register из аккаунта B → `errors.Is(err, errDeviceAccountConflict)`;
    строка A не изменилась.
  - `TestDeviceRegistryRegisterValidation` — пустой name / >100 руен /
    пустой platform / >50 руен → соответствующий sentinel.
  - `TestDeviceRegistryRegisterConcurrentSameUUID` — 2 горутины Register
    одного UUID (разные name) → одна строка, состояние согласовано.

- [ ] **Step 2: Убедиться, что тесты падают** (undefined: RegisterInput и т.п.):
  Run: `go test ./internal/userdata -run 'TestDeviceRegistryRegister' -v`
  Expected: FAIL (compile error)

- [ ] **Step 3: Реализовать `Register`** в `devices.go`: валидация полей до
  tx; одна транзакция: `SELECT account_id FROM devices WHERE id=$1 FOR
  UPDATE` → нет строки: `INSERT INTO devices (id, account_id, name,
  platform, last_seen_at)`; есть и owner==account: `UPDATE devices SET name,
  platform, last_seen_at=now()` + `UPDATE device_tokens SET status='revoked',
  revoked_at=now() WHERE device_id=$1 AND status='active'` (тот же SQL, что
  `Revoke`); есть и owner!=account: `errDeviceAccountConflict`. Commit.

- [ ] **Step 4: Тесты проходят:**
  Run: `go test ./internal/userdata -run 'TestDeviceRegistryRegister' -v`
  Expected: PASS (7 тестов)

- [ ] **Step 5: gofmt + vet + весь пакет:**
  Run: `gofmt -l internal/userdata; go vet ./internal/userdata; go test ./internal/userdata`
  Expected: пусто; чисто; все тесты зелёные (существующие не задеты — Review
  Focus 3/6: гейт ещё не существует).

- [ ] **Step 6: Commit** (только с разрешения владельца):
  `git add backend/internal/userdata/devices.go backend/internal/userdata/devices_test.go`
  `git commit -F <file>` — `feat(userdata): add DeviceRegistry.Register with token rotation (ADR-030 phase 3)`

---

### Task 2: `POST /v1/devices/register` (HTTP-слой)

**Files:**
- Modify: `backend/internal/userdata/handler.go` (routes ~:474, новый
  `handleDeviceRegister`, поле+параметр `registerLimiter *PushLimiter`,
  комментарий :415-420 обновить — конвенция pollLimiter/cancelLimiter)
- Test: `backend/internal/userdata/handler_test.go`

**Interfaces:**
- Consumes: Task 1 (`Register`, sentinel-ошибки); `authSync`
  (`handler.go:535`, `authPrincipal{Kind, AccountID, DeviceID, ProfileID}`);
  `NewPushLimiter(10, time.Minute)`; `writeError`/`writeJSON`.
- Produces:
  - route `POST /v1/devices/register` (в `RegisterRoutes`, рядом с
    `/v1/devices`);
  - `type registerRequest struct { DeviceID string \`json:"deviceId"\`; Name string \`json:"name"\`; Platform string \`json:"platform"\` }`
  - response 200: `{"status":"registered","deviceId":"<uuid>"}`;
  - коды ошибок (решение 5): 400 `invalid_body` / `invalid_device_id` /
    `invalid_name` / `invalid_platform`; 403 `forbidden`;
    409 `device_account_conflict`; 429 `rate_limited` + `Retry-After`;
  - device-token principal (authKindDevice) → 403 до чтения body.

- [ ] **Step 1: Падающие тесты** (`handler_test.go`):
  - `TestHandleDeviceRegisterOK` — сессия + валидный body → 200,
    `{status, deviceId}`; строка devices создана; GET /v1/devices видит её.
  - `TestHandleDeviceRegisterInvalidBody` — не-JSON / пустые поля → 400
    `invalid_body`; не-UUID deviceId → 400 `invalid_device_id`.
  - `TestHandleDeviceRegisterValidation` — name >100 / platform >50 → 400
    `invalid_name` / `invalid_platform`.
  - `TestHandleDeviceRegisterDeviceTokenForbidden` — device-token bearer →
    403 `forbidden` (даже с валидным body).
  - `TestHandleDeviceRegisterCrossAccountConflict` — UUID аккаунта A из
    сессии B → 409 `device_account_conflict`.
  - `TestHandleDeviceRegisterRateLimited` — 11-й вызов за окно → 429 +
    `Retry-After` (паттерн `handler_test.go:246`).
  - `TestHandleDeviceRegisterIdempotent` — повторный register → 200, одна
    строка, токены отозваны (интеграция с Task 1).

- [ ] **Step 2: Убедиться, что падают:**
  Run: `go test ./internal/userdata -run 'TestHandleDeviceRegister' -v`
  Expected: FAIL (404 — route не зарегистрирован)

- [ ] **Step 3: Реализовать:** `handleDeviceRegister` — authSync;
  authKindDevice → 403; лимитер `registerLimiter` (per-account, как push);
  decode + UUID parse + делегирование `devices.Register`; маппинг sentinel →
  коды (таблица решений 5); 200 `{status:"registered", deviceId}`.
  Параметр `registerLimiter` в `NewHandler` + инициализация в тестах
  (`handler_test.go:73`).

- [ ] **Step 4: Тесты проходят:**
  Run: `go test ./internal/userdata -run 'TestHandleDeviceRegister' -v`
  Expected: PASS (7 тестов)

- [ ] **Step 5: gofmt + vet + весь пакет** (как Task 1 Step 5).

- [ ] **Step 6: Commit:**
  `feat(userdata): add POST /v1/devices/register endpoint (ADR-030 phase 3)`

---

### Task 3: Верификация deviceId + `DEVICE_UNKNOWN` + version gate

**Files:**
- Modify: `backend/internal/userdata/sync.go` (блок кодов ~:198; поле+сеттер
  `Service`; `PushRequest.clientVersion`; pre-check в `Push` после
  `lockAccount` :885 до цикла op'ов :973; `versionAtLeast`)
- Modify: `backend/internal/userdata/handler.go` (`handlePush` :923 — чтение
  `X-Client-Version` → `req.clientVersion`; прокидка минимальной версии в
  `Service` при wiring)
- Test: `backend/internal/userdata/pushpull_test.go`

**Interfaces:**
- Consumes: `rejected(opID, code)` (`sync.go:2381`); `PushResultItem.Code`;
  `lockAccount` (:844); таблица `devices` (account_id, id).
- Produces:
  - `CodeDeviceUnknown = "DEVICE_UNKNOWN"` (в блок reject-кодов, комментарий
    по образцу `CodeDeviceProfileNotLive` :192-198);
  - `func (s *Service) SetDeviceVerifyMinVersion(v string)` (пусто = выкл;
    вызывается при wiring, в тестах — напрямую);
  - `PushRequest.clientVersion string` — UNEXPORTED (encoding/json не
    заполнит; паттерн `deviceScope` :35-41; handler ставит из заголовка);
  - `const clientVersionHeader = "X-Client-Version"`;
  - `func versionAtLeast(client, min string) bool` — own semver
    (major.minor.patch, целые; пустая/невалидная client → false; пустой min →
    false = гейт выкл).
  - Поведение pre-check (гейт активен ⇔ `s.deviceVerifyMinVersion != "" &&
    versionAtLeast(req.clientVersion, s.deviceVerifyMinVersion)`):
    session principal → `SELECT 1 FROM devices WHERE id=$1 AND account_id=$2`
    (parse `req.DeviceID`; не-UUID/пусто → неизвестно); не найдено → все
    op'ы `rejected(op.OpID, CodeDeviceUnknown)`, ничего не коммитить,
    cursor/generation — текущие (как обычный рендер ответа).
    device-token principal (`req.deviceScope != nil`) → дополнительно:
    `req.DeviceID` должен равняться устройству токена (handler кладёт
    `req.principalDeviceID *uuid.UUID`, unexported, паттерн deviceScope);
    не равно → те же hold-результаты (решение 3).

- [ ] **Step 1: Падающие тесты** (`pushpull_test.go`):
  - `TestVersionAtLeast` — table: ("1.0.0","1.0.0")=true; ("1.2.0","1.1.9")=
    true; ("1.1.0","1.2.0")=false; ("","1.0.0")=false; ("abc","1.0.0")=
    false; ("1.0.0","")=false.
  - `TestPushDeviceVerifyGateDisabledByDefault` — гейт не настроен; пуш с
    НЕЗарегистрированным/пустым deviceId → op'ы applied (legacy; Review
    Focus 3).
  - `TestPushDeviceVerifyUnknownDeviceHoldsAllOps` — `SetDeviceVerifyMinVersion("1.0.0")`,
    `req.clientVersion="1.0.0"`, deviceId не в devices → все results
    `status="rejected", code="DEVICE_UNKNOWN"`; `sync_ops` count не изменился;
    cursor/generation в ответе = текущие (Review Focus 4).
  - `TestPushDeviceVerifyRegisteredDeviceApplies` — тот же гейт, deviceId
    зарегистрирован → applied, seq присвоен.
  - `TestPushDeviceVerifyLegacyClientsNotVerified` — гейт "1.0.0", clientVersion
    отсутствует / "0.9.0" → незарегистрированный deviceId accepted (Review
    Focus 3).
  - `TestPushDeviceVerifyMalformedDeviceIDHolds` — гейт вкл, deviceId
    "not-a-uuid" → DEVICE_UNKNOWN hold, не 500 (Review Focus 7).
  - `TestPushDeviceVerifyDeviceTokenMismatchHolds` — token principal
    (`req.principalDeviceID` != body deviceId, оба зарегистрированы) → hold;
    совпадают → applied (Review Focus 5).
  - `TestHandlePushReadsClientVersionHeader` — handler-интеграция: gated
    `Service` + запрос без/с заголовком `X-Client-Version` → hold/legacy
    соответственно (заголовок действительно прокидывается).

- [ ] **Step 2: Убедиться, что падают:**
  Run: `go test ./internal/userdata -run 'TestPushDeviceVerify|TestVersionAtLeast|TestHandlePushReadsClientVersion' -v`
  Expected: FAIL (undefined)

- [ ] **Step 3: Реализовать** (по Interfaces выше): константа кода; поле
  `deviceVerifyMinVersion` + сеттер; unexported-поля `clientVersion` /
  `principalDeviceID` в `PushRequest`; pre-check после `lockAccount` в
  той же tx (consistent read под account-lock); `versionAtLeast`; чтение
  заголовка в `handlePush`; wiring минимальной версии (setter при
  construction; в тестах — прямой вызов).

- [ ] **Step 4: Тесты проходят:**
  Run: `go test ./internal/userdata -run 'TestPushDeviceVerify|TestVersionAtLeast|TestHandlePushReadsClientVersion' -v`
  Expected: PASS (8 тестов)

- [ ] **Step 5: gofmt + vet + весь пакет** — особенно `devicetoken_auth_test.go`
  и `pushpull_test.go` (существующие push-тесты не должны измениться: гейт
  выключен по умолчанию; если какой-то упал — это регрессия, чинить код, не
  тест).

- [ ] **Step 6: Commit:**
  `feat(userdata): verify push deviceId with DEVICE_UNKNOWN hold + version gate (ADR-030 phase 3)`

---

### Task 4: Документация (спека + статус ADR-030 + план)

**Files:**
- Modify: `docs/knowledge/06-Backend/User Data and Sync.md`
- Modify: `docs/knowledge/11-ADR/ADR-030 Offline-First Identity Model.md`
- Add (commit): этот план `docs/superpowers/plans/2026-12-19-adr030-phase3-device-registration-plan.md`

- [ ] **Step 1: Спека 06-Backend** (русский, стиль существующих разделов):
  - раздел devices (~:1030-1033): добавить `POST /v1/devices/register` —
    session-only; body `{deviceId, name, platform}`; коды решений 5;
    идемпотентность + ротация токенов (D3.4); 409 cross-account (решение 1);
    rate limit 10/мин;
  - контракт `/v1/sync/*` push (~:401): заголовок `X-Client-Version`
    (опциональный); per-op код `DEVICE_UNKNOWN` (hold, F4); version-gated
    верификация (D5.2); лимиты полей register (решение 4);
  - :155-156 «Backend-фаза 3 ... следующая фаза» → «реализована 2026-12-19».

- [ ] **Step 2: ADR-030** — абзац статуса реализации (по образцу фаз 1/2,
  :29/:40): фаза 3 реализована (ветка, коммиты, тесты: N новых, весь пакет
  зелёный; решения 1-6 владельца; findings-политика).

- [ ] **Step 3: Проверить encoding** (UTF-8 без BOM; docs — CRLF worktree /
  LF index; `git diff --ignore-cr-at-eol` без EOL-шума).

- [ ] **Step 4: Commit** (с разрешения владельца):
  `docs(userdata): spec device registration + ADR-030 phase 3 status`

---

## Out of scope (осознанно)

- App-wiring: вызов `POST /v1/devices/register` из клиентов + отправка
  `X-Client-Version` (отдельный follow-up; клиентский модуль hold уже умеет).
- Contracts identity-полей (ADR :551-552 — отдельная задача).
- Escalation `DEVICE_PROFILE_NOT_LIVE` на клиенте (ADR-031 D3).
- Devices visibility в `GET /v1/devices`, account-scoped authority,
  dead-binding retention (backlog).
- Production-issuance сессий (SessionStore comment :52-53 — follow-up).

## Verification (после всех задач)

- `go test ./internal/userdata` — весь пакет зелёный (Docker/testcontainers).
- `gofmt -l` пусто; `go vet ./internal/userdata` чисто.
- Клиентский модуль не тронут: `git diff --stat` не содержит `modules/userdata`.
- Encoding всех изменённых файлов проверен (BOM/CRLF/UTF-8).
- `gh pr list --state open` + reviewer-статус по политике перед отчётом.