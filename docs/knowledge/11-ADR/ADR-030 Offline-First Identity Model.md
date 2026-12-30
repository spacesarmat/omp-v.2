---
type: adr
id: ADR-030
status: approved
date: 2026-12-16
decision_owner: spacesarmat (repository owner)
tags: [adr, identity, uuid, userdata, sync, device, profile, offline-first]
---

# ADR-030: Offline-First Identity - Device/Entity/Account UUID; отказ от серверной генерации первого профиля

## Status

Approved 2026-12-16 (владелец, чат: по всем открытым вопросам Q1-Q11
выбран вариант А; ADR-030 утверждён как есть - client-only создание первого
профиля, отказ от серверной генерации). Подготовлен по ТЗ владельца
(вариант E: коллизия оффлайн-созданного первого профиля; триггер - review
Finding E, CodeRabbit PR #51 Major, тред `PRRT_kwDOWGLb7M7E7v7w`).
ADR amend'ит: правило bootstrap-создания спеки
`06-Backend/User Data and Sync.md` (строки 141-145) и предпосылку ADR-020
§16 «при отсутствии личного профиля сервер создаёт его при bootstrap»
(ADR-020, строки 118-119); поток reconciliation ADR-020 §16 сохраняется и
становится первоклассным клиентским флоу. Реализация - отдельная задача
(см. «Implementation / Migration», порядок: батч A-G PR #51 сначала); до её
выполнения действует текущее поведение (спека 141-145; `EnsureFirstProfile`,
backend/internal/userdata/service.go). Противоречия с утверждёнными
документами закрыты решениями владельца (Q1/Q3/Q8 - вариант А).

Статус реализации (2026-12-17): фаза 1 - модульная часть пункта 1
«Implementation / Migration» (клиент, `modules/userdata`, backward-
compatible) - выполнена и смержена: PR #55 → merge `34a7ff4` (head
`285ecb2`; 276/276 тестов, wire-контракты не изменились, сервер не тронут).
В рамках пункта 1 ещё не выполнены (app-слой; follow-up #3 плана):
инъекция CSPRNG-провайдера через composition root (Hermes, D4.1),
подключение `ensureDeviceId` → SyncEngine и UI reconciliation-флоу.
Трекер Finding E (тред CodeRabbit PR #51 `PRRT_kwDOWGLb7M7E7v7w`) закрыт
на клиенте: ответ со ссылками на ADR-030 + план + PR #55, затем resolve
(2026-12-17). Пункты 2-4 - отдельные задачи с разрешением владельца.

Статус реализации (2026-12-18): фаза 2 - пункт 2 «Implementation /
Migration» (backend) - выполнена и смержена: PR #57 → merge `5138de7`
(head `f46a082`; TDD RED→GREEN, 5 новых тестов, 124 top-level; wire-
контракт `BootstrapResponse` не изменился, клиентский модуль не тронут).
Удалены `EnsureFirstProfile`/`ProfileCreation`, retry-цикл, 503-маппинг и
publish'ы создания (п.5 санкционирует); `Bootstrap` возвращает
`(BootstrapResponse, error)`; пустой/tombstone-only snapshot легален
(D6.2c/Q6); «Мой профиль» сервером не резервируется. Спека 06-Backend
(amend правила bootstrap + преамбула identity-модели) - тем же PR.
Greptile clean; CodeRabbit: 1 Minor (клиентский сценарий двух sync-
консьюмеров на одном store - предусловие в приложении отсутствует),
no-code ответ опубликован по решению владельца, клиентский guard
зарегистрирован follow-up'ом (борд adr030-002). Клиентский guard
реализован 2026-12-19 (борд adr030-002): ветка
`feat/adr030-002-default-creation-guard` - `ensureFirstProfile`
восстанавливает строку дефолтного профиля из последнего живого op'а, пока
creation-op не ack'нута (решение владельца 2026-12-19; tombstone/acked op
не блокируют перевыпуск); TDD RED→GREEN, 7 новых тестов (весь модуль:
283 теста); findings ревью PR #63 (Greptile P1/P2 + CodeRabbit Major и
2 Minor) исправлены в этом же PR; спека 06-Backend обновлена; PR - по
разрешению владельца. Пункт 3 (endpoint
регистрации устройств + верификация deviceId, ротация `device_token`) -
следующая задача; пункт 4 (legacy-миграция 4.7) - отложен решением
владельца 2026-12-18 (п.5): legacy-источника нет (backend не в production);
при появлении источника - миграция клиентски (принцип 5).

Статус реализации (2026-12-19; обновлено 2026-12-20): фаза 3 - пункт 3
«Implementation / Migration» (backend) - выполнена: ветка
`feat/adr030-phase3-device-registration`, 8 коммитов: `e2614c4`
DeviceRegistry.Register с ротацией токенов, `bf47a90` fire token watchers
на ротации Register + абсорбция гонки 23505, `a066108` endpoint
POST /v1/devices/register, `9d27680` верификация deviceId на push с
DEVICE_UNKNOWN hold + version gate, `ae7205a` e2e-тесты wiring
principalDeviceID device-token, `7bdf3ad` docs (спека 06-Backend +
статус-параграф ADR-030), `dcca18a` fix (комментарий Register о
driver-errors + тест 413 body cap), `2845d07` docs (комментарий
handler о driver-error escape path). Реализовано: endpoint регистрации
устройств (идемпотентный upsert; повторная регистрация ротирует ВСЕ
активные device_tokens и стреляет их watchers; 409 device_account_conflict
для чужого UUID - fail-closed; rate limit 10/мин на аккаунт), верификация
deviceId на push (per-op `rejected DEVICE_UNKNOWN` - hold, F4) и
version-gated rollout (D5.2: гейт активен только при заданной минимальной
версии И заявленной версии клиента >= неё; по умолчанию выключен - dark
launch, legacy-поведение не изменилось). Миграции БД не потребовались
(таблицы `devices`/`device_tokens` пригодны); клиентский модуль не тронут
(`modules/userdata` - hold уже реализован в фазе 1). Тесты: 25 новых
top-level тест-функций (+8 `devices_test.go`, +7 `handler_test.go`, +10
`pushpull_test.go`; 57 -> 82 в этих трёх файлах, 209 top-level во всём
пакете), весь пакет `internal/userdata` зелёный (`go test`,
testcontainers). Решения владельца 1-6 в контракте: (1) 409
`device_account_conflict` для чужого UUID - перенос только через
ре-пейринг (D3.5); (2) регистрация токенов не выдаёт (только pairing
approve); (3) device-token principal под чужим deviceId - hold; (4)
лимиты `name`/`platform` в рунах (1..100 / 1..50); (5) wire-коды: 400
`invalid_body` / `invalid_device_id` / `invalid_name` / `invalid_platform`,
403 `forbidden`, 409 `device_account_conflict`, 413 `body_too_large`
(> 4096 байт - санкционированное расширение, прецедент approve), 429
`rate_limited`; (6) `X-Client-Version` - только push, собственный
semver-хелпер (без внешних зависимостей). Findings-политика: все
замечания CodeRabbit/Greptile любой severity исправляются до merge
(правило владельца); для этой фазы PR не создавался
(см. Integration ниже). Follow-up'ы: production-wiring
(в production нет call-site `NewHandler`/`Service`;
`SetDeviceVerifyMinVersion` не вызывается; бюджет register-лимита 10/мин
заведён только тестами); app-wiring (частично выполнено 2026-12-20:
клиентский контракт уровня модуля - DeviceApi/RegisterDeviceRequest +
прокидывание clientVersion через push-транспорт, тесты пинят wire-форму;
HTTP-транспорт выполнен 2026-12-21 - PR #64, см. статус ниже;
следующий шаг - app-wiring, после чего transport
шлёт босой `major.minor.patch` БЕЗ 'v'-префикса APP_VERSION);
production-issuance сессий (SessionStore) - выполнено 2026-12-21
(ADR-005 MVP, ветка `feat/adr005-auth-mvp`, см. статус ниже). Спека
06-Backend обновлена тем же коммитом. Integration: смерджено в main
2026-12-19 (fast-forward `f8a66f5`→`2845d07`; решение владельца
«Смерджить в main локально» - без PR/CodeRabbit-гейта, внутренние
ревью пройдены); запушено 2026-12-20 (решение владельца «Запушить
main»): origin/main = `2845d07`, CI architecture-checks - все 6 jobs
зелёные; feature-ветка удалена после merge (восстановима:
`git branch feat/adr030-phase3-device-registration 2845d07`).

Статус реализации (2026-12-21): фаза 3 - клиентский HTTP-транспорт
(пакет `modules/userdata-transport`; дизайн
`docs/superpowers/specs/2026-12-20-userdata-http-transport-design.md`) -
выполнен: клиент `createUserDataTransport` (push/pull/bootstrap/register,
Bearer, NO_TOKEN fail-fast, X-Client-Version bare-semver, `baseUrl`) +
XHR-адаптер `createXhrPort` (Chromium 53 baseline); 56 тестов; страница
модуля + каталог. Доставка - ветка + PR #64 (конвенция репо): все 10
тредов findings (CodeRabbit 6 + Greptile 4) закрыты - фиксы в коммите
`66b7e55` (baseUrl по дизайну §3, валидация `generation` present→number
защита от ложного wipe, sync-throw getToken через Promise, lint;
timeout-default оставлен по утверждённому дизайну - решение владельца
2026-12-20, Greptile отозвал finding; 2 комментария плана - no-code
ответы с обоснованием). Смерджено в main 2026-12-21 merge-коммитом
`fdb04b7` (решение владельца «Слить»); CI все checks зелёные; ветка
оставлена на remote (конвенция). Follow-up'ы: слой сессий (ADR-005) -
выполнено 2026-12-21 (email-MVP: ветка `feat/adr005-auth-mvp`,
`backend/internal/auth`, сессии персистентные в Postgres, sliding TTL
30 дней; см. `06-Backend/Accounts Billing and Entitlements.md`),
app-wiring (в т.ч. явный `timeoutMs`), отдельное ТЗ проверок на
реальных устройствах, `SetDeviceVerifyMinVersion` после деплоя клиента,
бюджет register-лимита.

Статус реализации (2026-12-21; backend production-wiring): follow-up
production-wiring фазы 3 выполнен - серверный бинарь
`backend/cmd/omp-server` (composition root, ветка `feat/server-binary`):
появился production call-site `userdata.NewHandler`/`NewService`/
`NewPairingService`/`NewDeviceRegistry` (ранее в production не вызывались);
бюджет register-лимита 10/мин заведён в production-wiring (ранее только
тестами); janitor-ticker закрыл F7 (`SweepExpiredCodes` + `SweepExpired`
каждые 5 мин); миграции применяются при старте (`internal/db`,
`schema_migrations`, fix-forward); security-таймауты + `hijackCleaner` для
живучести WS `/v1/events`; graceful shutdown по SIGINT/SIGTERM. Остаются
follow-up'ы: production email-провайдер (ADR-005), `SetDeviceVerifyMinVersion`
(после деплоя клиента).
App-wiring (клиент): срез 1 выполнен 2026-12-22 - email-логин, сессионный слой
в localStorage, userdata-транспорт с `timeoutMs=15000` и `X-Client-Version` из
`APP_VERSION`, регистрация устройства, экран входа и auth-gate в `apps/client`.
Logout при сетевом сбое очищает сессию fail-safe и логирует ошибку; сбой
очистки storage приоритетнее ошибки revoke (детали - в спеке среза §2).

App-wiring (клиент): срез 2 выполнен 2026-12-23 - SyncEngine + IndexedDB на
клиенте: composition root `userDataSync` в `apps/client` (ожидание
registration gate, идемпотентный start по accountId, logout drain по
ADR-016 §6: stop → awaitIdle → финальный push → countOutbox; при count===0 -
полное удаление per-account БД `omp-userdata-<accountId>`, при остатке -
предупреждение + backup-экспорт (desktop: download, tv/mobile: overlay-
fallback); blocked/error при удалении - консервативно: syncError +
`{state:'unpushed', exportAvailable:false}` (blocked НЕ отменяет удаление -
запрос в очереди стирает БД после закрытия блокирующих соединений, spec
§5.3; same-name open ждёт за ним (spec §2.8.2); retention НЕ гарантируется,
экспорт не предлагается), fail-safe). Engine:
start app-start/account-login, interval 5 мин + событие online. Device id -
app-level UUIDv7 (`omp.device.v1`, per-install, переживает смену аккаунта);
D4.1 НЕ изменялся: тот же инъектированный CSPRNG, тот же layout, fail-closed;
BigInt-free baseline - guard-тест `bigint-guard.test.ts` + dist-скан как
барьеры; 409 `device_account_conflict` → статус в Настройках + sync
откладывается (перепривязка - follow-up).

Ветка `feat/app-wiring-slice2`, PR - по готовности владельцу. Pairing и
apps/mobile - отдельные ТЗ. Факты -
`06-Backend/Accounts Billing and Entitlements.md`, запуск и лимиты -
`backend/cmd/README.md`.

Amendment 1 (2026-12-16, утверждено владельцем): уточнения по 4 findings
CodeRabbit re-review коммита `30848d9` (PR #51; dbId 4947296465,
4947296482, 4947296498, 4947296516) - docs-only, решения D1-D7 не
изменяются: (F1) единое правило пуша UUID дефолтного профиля пустого
аккаунта (D2.2); (F2) модель переноса Device при глобальном PK
`devices.id` (D3.5); (F3) источник случайности UUIDv7 - инжектируемый
платформенный CSPRNG, fail-closed при отсутствии (D4.1, Platforms, Q5);
(F4) `DEVICE_UNKNOWN` - hold-код, op'ы сохраняются до успешной
регистрации устройства; rollout clients-first (D5.2, D6.2d, Q2).
Правки кода (hold в pushQueue, CSPRNG-провайдер) - часть отдельной
задачи реализации ADR-030.

Draft Amendment 2 (2026-12-30, proposed, не утверждён): перенос локальной
истории mobile (`omp.history.v1`) в userdata `history`/`progress` (ADR-039) и
локальный контейнер `omp-userdata-local` - см. раздел «Draft Amendment 2» в
конце документа. Решения D1-D7 и Amendment 1 не меняются; код не изменён.

## Context

### Текущая модель идентичности (верифицировано 2026-12-16)

- **Account**: таблиц accounts/users/sessions нет (миграции 0002-0005);
  `account_id` - тип `uuid` во всех таблицах (0002_userdata.sql:10 и далее);
  берётся ТОЛЬКО из bearer-сессии (in-memory `SessionStore`,
  handler.go:44-95; ADR-005); production-issuance сессий - follow-up
  (handler.go:8-10). Account/Auth-домен спроектирован как planned
  (`06-Backend/Accounts Billing and Entitlements.md`, status: proposed).
- **Device**: таблицы `devices` (0002:193-200), `device_tokens`
  (0002:202-211), `device_pairings` (0002:213-236) существуют - SQL
  scaffold, production-код их не читает/не пишет. `PushRequest.DeviceID`
  (sync.go:30) сервером НЕ потребляется; сессия хранит `deviceID`
  (handler.go:44-48) но не возвращает. Клиентский `deviceId` - вход
  конструктора sync engine (engine.ts:52-54), нигде не генерируется и не
  персистится (0 hits `deviceId|device_id` вне modules/userdata; внутри -
  только consume/pass-through). Pairing-контракт (`/v1/pairing/*`,
  `GET/DELETE /v1/devices`, spec:695-775; ADR-021) - спроектирован, НЕ
  реализован.
- **Entity**: все user-data UUID генерирует клиент (`crypto.randomUUID()`,
  v4): profiles.ts:73-81 (profileId, profile ops), store.ts:518-528 (opId),
  torrents.ts:97-105, mediaLinks.ts:42-50. Единственный серверно-порождённый
  identity UUID во всём backend - `EnsureFirstProfile` (service.go:59,
  `uuid.New()`).
- **Sync**: ADR-017 (server-authoritative LWW по `seq`, opId-идемпотентность
  через `sync_ops` 0002:185-191, tombstones, outbox+cursor, wipe
  generation ADR-029) - реализован на обеих сторонах (backend/internal/userdata
  ~2000 строк + 96 тестов; modules/userdata - outbox/pull/bootstrap/epoch).

### Первопричина Finding E (цепочка, верифицирована)

1. `ensureFirstProfile()` (profiles.ts:185-194) создаёт «Мой профиль»
   оффлайн: UUIDv4, без `dataEpoch` («Server-assigned and delivered by
   sync», types.ts:250-256); creation-op → outbox; dependent
   progress/history op'ы ждут write-epoch профиля (pushQueue.ts:157-162),
   таймаут/эскалация отсутствуют.
2. `EnsureFirstProfile` выполняется на КАЖДОМ bootstrap (sync.go:2060):
   аккаунт с нулём живых профилей → сервер вставляет профиль под новым
   серверным UUID с тем же именем (service.go:37-59; advisory lock
   service.go:28-35; `ON CONFLICT` прикрывает только PK, не name-индекс).
3. Устройство B bootstrap'ит раньше, чем A запушит свой creation: серверный
   профиль (UUID S) выигрывает имя - unique-индекс
   `profiles_name_unique UNIQUE (account_id, lower(name)) WHERE
   deleted=false` (0002:26-28).
4. Устройство A пушит creation (UUID C, то же имя) → `rejected
   PROFILE_NAME_TAKEN` (sync.go:1125-1138) → клиентский plain-rejection
   путь УДАЛЯЕТ op (pushQueue.ts:392-403), причина - только в bounded-логе
   (50 записей, store.ts:1136-1151).
5. Локальный профиль C остаётся без `dataEpoch` навсегда → dependent op'ы
   висят в outbox бесконечно (эскалации нет); оффлайн-данные пользователя
   (progress/history под C) не синхронизируются; профиль C - сирота (локально
   есть, на сервере нет).

### Утверждённый, но не реализованный дизайн

ADR-020 §16 (approved 2026-12-08, уточнён CodeRabbit PR #8):
placeholder-reconciliation - профиль, созданный на устройстве до привязки
аккаунта, - placeholder; при первой авторизованной синхронизации клиент
сопоставляет его с серверным «Мой профиль» (по имени + явное подтверждение),
переписывает локальные ключи profileId и пушит данные под серверным UUID;
placeholder-UUID никогда не пушится; fallback - явный выбор из списка
профилей аккаунта; прочие оффлайн-профили синкаются обычным add. Реализация:
0 hits `placeholder|reconcil` в modules/userdata и backend (production).
Реестр follow-up мастер-плана 4.4-4.8 (строка 218, пункт #3) фиксирует
тот же сценарий: «требуется клиентская реконсиляция имени при bootstrap».
Finding E - конкретный failure-mode не реализованного утверждённого дизайна.

### Ограничения и факты платформ (верифицировано)

- Backend не в production (нет main-пакета/деплоя; PR #51 в ревью) →
  миграция production-данных не требуется.
- Rust Core (ADR-025) - только torrent engine; uuid в коде OMP не
  используется: `uuid 1.29.3` в Cargo.lock транзитивно (librqbit, feature
  `v4`); feature `v7` доступна в этой же версии(crate) но не включена.
- Клиентский TS: uuid-пакетов нет (pnpm-lock.yaml: 0 matches); используется
  `crypto.randomUUID()` (v4, secure context) - существующее ограничение
  modules/userdata (profiles.ts:73-81, throw `INVALID_INPUT`).
- **UUIDv7 (проверка по ТЗ, 2026-12-16):**
  - Rust: crate `uuid` 1.29.3 (актуальная на docs.rs) - feature `v7`
    («Version 7 UUIDs using a Unix timestamp», RFC 9562); доступна,
    включение - решение фазы реализации.
  - TS/браузер: нативного UUIDv7 НЕТ - `crypto.randomUUID()` генерирует
    только v4 (MDN, Web Cryptography Level 2); нужен own-код поверх
    `crypto.getRandomValues` + timestamp либо библиотека.
  - JSON Schema: `format: uuid` в ajv-formats не ограничивает версию
    (regex `contracts/events/node_modules/ajv-formats/dist/formats.js:31`:
    `/^(?:urn:uuid:)?[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i`) →
    UUIDv7 проходит валидацию, схемы менять не требуется.

## Decision Drivers

- Исключить тихую потерю оффлайн-данных: creation-op не может быть удалён
  без явного решения пользователя (Finding E).
- Один механизм идентичности для всех платформ (TV/desktop/mobile): одна
  интерфейсная модель, платформенные backing-реализации (ADR-016/023),
  протокол не меняется (ADR-017).
- Сервер - финальный арбитр имён/уникальности (ADR-020 §4), но не генерирует
  Entity UUID (цель ТЗ); Account UUID создаёт сервер (цель ТЗ).
- Не ломать утверждённые решения: ADR-017 (LWW/seq/opId), ADR-020 §16
  (reconciliation), ADR-021 (deviceToken/pairing), ADR-029 (wipe generation)
  остаются в силе.
- Простота и детерминированность для TV-классов устройств (драйвер ADR-017).

## Considered Options

### Кто создаёт первый профиль

- **A. Client-only creation + reconciliation ADR-020 §16 (выбрано данным
  ADR):** сервер никогда не создаёт профиль; первый профиль всегда
  клиентский; коллизия имён между устройствами разрешается утверждённым
  reconciliation-потоком (имя + явное подтверждение).
- **B. Серверная генерация + «усыновление» клиентского UUID** (сервер
  принимает UUID из отклонённого create-op при совпадении имени и пустого
  серверного профиля): отклонено - неоднозначное слияние, противоречит
  ожиданию Finding E («нельзя объединять произвольные профили по имени»);
  серверная машина состояний; нарушение принципа ТЗ «сервер не генерирует
  Entity UUID» сохраняется по сути.
- **C. Детерминированный UUIDv5(account_id, "first-profile")**: отклонено -
  account_id неизвестен до привязки аккаунта; производный UUID раскрывает
  account; сложность детерминизма на всех платформах; не решает placeholder-
  сценарий до привязки.
- **D. Оставить серверную генерацию + реализовать reconciliation как есть
  (буквальный ADR-020 §16)**: отклонено ТЗ - сервер продолжает генерировать
  Entity UUID (первопричина E сохраняется); при этом сам reconciliation-
  поток нужен варианту A и сохраняется.

### Device UUID

- **A. Клиентская генерация UUIDv7 при установке + серверная регистрация
  (выбрано).**
- **B. Аппаратный идентификатор (IMEI/ANDROID_ID/etc.)**: отклонено ТЗ («не
  считать Device UUID аппаратным идентификатором»); privacy (ADR-017:
  минимизация данных); ломается при переустановке/переносе.
- **C. Серверная генерация device id при регистрации**: отклонено ТЗ
  («сервер не генерирует Device UUID»).

## Decision

### D1. Трёхуровневая модель идентичности (таксономия)

| Уровень | Генератор | Формат | Хранение | Примечания |
|---|---|---|---|---|
| **Account UUID** | сервер (домен Account/Auth - реализован 2026-12-21, `backend/internal/auth`) | uuid (колонка уже `uuid`) | сервер | выполнено: серверный `Account` создаётся при первом email-входе (`accounts.go`, `uuid.New()` v4 - серверный прецедент); `account_id` только из проверенной сессии (ADR-005 MVP, ветка `feat/adr005-auth-mvp`) |
| **Device UUID** | клиент при установке | UUIDv7 | device-store (mobile - secure storage, ADR-023 §4; TV/desktop - store за интерфейсом ADR-016/023) + серверная таблица `devices` | сервер регистрирует (0002:193-200), но НЕ генерирует; не credential (auth = session/deviceToken, ADR-021); не производен от аппаратных идентификаторов |
| **Entity UUID** | клиент | UUIDv7 | device-store + таблицы сервера | сервер НЕ генерирует entity UUID (замена service.go:59); состав: profiles, lists, history eventId и др. (см. D2, классификация сущностей) |
| **Протокольные/flow-идентификаторы** | сервер | uuid/integer | сервер | `seq`, `wipe_generation`, `pairingId`, `deviceToken`, `consentToken`, `applied_seq` - НЕ Entity UUID user-data (отдельная категория; `pairingId` - серверный uuid по spec:726 - интерпретация требует подтверждения владельца, Q8) |
| **Device-local, не синизируется** | клиент | - | meta/outbox/torrserverSources/torrentSources (schema.ts:155-161; ADR-016) | `syncCursor`, `syncGeneration`, `activeProfileId`, `queueCounter`, device UUID record |

Классификация сущностей user-data (по факту кода; ТЗ §3 - уточнить формулировку, Q11):

- **Клиентский Entity UUID, account-scoped, синхронизируемые:** `profiles`
  (profileId), `lists` (listId), `history` (eventId), `torrents`
  (ключ infohash - отдельный UUID не нужен), `torrentMediaLinks`
  (составной ключ), `progress`/`watchlist`/`favorites`/`ratings`/`prefs`
  (составные ключи с profileId - отдельного UUID нет), `listItems`
  (составной ключ `(listId, mediaType, tmdbId)`).
- **Серверные, не entity:** seq/generation/sync_ops/consentToken/deviceToken/
  pairingId (D1, строка 4).
- **Device-local:** D1, строка 5.

### D2. Первый профиль - client-only creation

1. **Сервер не генерирует профили:** `EnsureFirstProfile` теряет
   `uuid.New()` (service.go:59); bootstrap аккаунта с нулём живых профилей
   возвращает пустой snapshot; retry-цикл «while no live profile»
   (sync.go:2038-2051) и publish создания (handler.go:603-617) становятся
   избыточны - удаляются при утверждении (взаимодействие с батчем A-G PR
   #51, фикс B - см. «Реализация», п. 5).
2. **Первый профиль всегда клиентский:** `ensureFirstProfile()`
   (profiles.ts:185-194) создаёт профиль с клиентским UUIDv7 и пушит обычным
   add (`intent: 'add'` = атомарный create-if-absent по entityKey,
   ADR-017 правило 4 - без изменений).
   **Единое правило UUID дефолтного профиля (Amendment 1, F1):** UUID
   дефолтного профиля пустого аккаунта пушится обычным add при первой
   авторизованной синхронизации - в момент создания он НЕ является
   placeholder'ом ADR-020 §16; правило §16 («placeholder-UUID никогда не
   пушится», unsent creation-op удаляется локально) применяется ТОЛЬКО к
   исходу reconciliation (D2.3a): после явного подтверждения пользователя
   локальный UUID отбрасывается (ре-кей на выживший серверный UUID), и его
   unsent creation-op удаляется локально. Промежуточного состояния
   «UUID создан, но по умолчанию не пушится» нет.
3. **Коллизия между устройствами** (два устройства оффлайн создали «Мой
   профиль»): второй push → `PROFILE_NAME_TAKEN` → клиентский
   **reconciliation-флоу по ADR-020 §16**:
   (a) найден серверный профиль с тем же именем → явное подтверждение
   пользователя → ре-кейинг локальных ключей profileId и data-ключей на
   выживший серверный UUID, creation-op удаляется локально (placeholder-
   правило §16: unsent placeholder creation-op не пушится);
   (b) не найден → явный выбор из списка личных профилей аккаунта
   (snapshot bootstrap/pull);
   (c) пользователь переименовывает → push под новым именем.
   **Creation-op дефолтного профиля никогда не удаляется молча** (исправление
   plain-rejection пути pushQueue.ts:392-403 для creation-op дефолтного
   профиля).
4. **«Нельзя объединять произвольные профили по имени»:** reconciliation
   применяется ТОЛЬКО к дефолтному профилю устройства (placeholder-правило
   ADR-020 §16, разграничение rounds 3+5) и ТОЛЬКО с явным подтверждением
   пользователя; прочие профили - обычный add со стандартными проверками
   (лимит 8, case-insensitive уникальность).
5. **Аккаунт с нулём профилей:** остаётся пустым до создания профиля первым
   устройством; семейный экран (виртуальный `FAMILY_PROFILE_ID`,
   model.go:16-19) не затронут; legacy-данные мигрируют в первый личный
   профиль клиентски (задача 4.7 - дамп-схема ожидается от владельца).
6. **Сервер - финальный арбитр имён:** unique-индекс `profiles_name_unique`
   (0002:26-28) и app-проверка через `lower()` (sync.go:1125-1138) - без
   изменений.

Диаграмма: текущий failure (Finding E) vs целевой поток.

```mermaid
sequenceDiagram
    participant A as Устройство A (оффлайн)
    participant S as Сервер
    participant B as Устройство B
    Note over A,S: Текущее поведение (Finding E)
    A->>A: ensureFirstProfile(): «Мой профиль», UUID C (v4), без dataEpoch
    A->>A: creation-op в outbox; progress/history ждут epoch
    B->>S: bootstrap (аккаунт: ноль живых профилей)
    S->>S: EnsureFirstProfile: uuid.New() → профиль S «Мой профиль»
    S-->>B: snapshot {профиль S}
    A->>S: push creation-op (UUID C, имя «Мой профиль»)
    S-->>A: rejected PROFILE_NAME_TAKEN (unique name-индекс)
    A->>A: plain rejection: creation-op УДАЛЁН (pushQueue.ts:392-403)
    Note over A: профиль C - сирота; ожидающие op'ы висят вечно (эскалации нет)
```

```mermaid
sequenceDiagram
    participant A as Устройство A
    participant S as Сервер
    participant B as Устройство B
    Note over A,B: Целевое поведение (ADR-030)
    A->>A: ensureFirstProfile(): UUID C (v7)
    B->>S: bootstrap (ноль профилей → пустой snapshot)
    A->>S: push creation-op (UUID C)
    S-->>A: applied (seq N) - create-if-absent по entityKey
    B->>S: pull/bootstrap → профиль C
    Note over B: B оффлайн создаёт второй «Мой профиль» (UUID D)?
    B->>S: push creation-op (UUID D, то же имя)
    S-->>B: rejected PROFILE_NAME_TAKEN
    B->>B: reconciliation (ADR-020 §16): явное подтверждение →<br/>ре-кей на C / переименование / явный выбор
    Note over B: creation-op не удалён молча; dependent op'ы разблокированы
```

### D3. Жизненный цикл Device UUID

1. **Генерация:** при первой установке клиент генерирует UUIDv7 и
   персистит в платформенный store (mobile - secure storage, ADR-023 §4;
   TV/desktop - store за интерфейсом ADR-016/023). НЕ производен от
   аппаратных идентификаторов.
2. **Регистрация:** phone/desktop - при первой авторизованной синхронизации,
   привязано к сессии (endpoint регистрации устройств - новый, будущий
   домен); TV - через пейринг ADR-021 (deviceToken, sync-скоуп, revocable).
3. **Переустановка / очистка данных / сброс:** новый Device UUID; старая
   запись `devices` остаётся (устаревший `last_seen_at`), пользователь отзывает
   через `GET/DELETE /v1/devices` (spec:718-719). Серверные данные не
   затрагиваются: privacy wipe не трогает device-сущности (privacy.go:28-34;
   тест privacy_test.go:269).
4. **Резервная копия / клонирование (тот же UUID на второй установке):**
   повторная регистрация идемпотентна (тот же аккаунт → обновление записи
   `devices`: `last_seen_at`, name/platform); `device_token` ротируется при
   повторной регистрации - старый токен отзывается (защита от клона: клон со
   старым токеном не может синхронизироваться после повторной регистрации
   оригинала); тот же UUID = то же логическое устройство.
5. **Перенос в другой аккаунт (Amendment 1, F2):** повторный пейринг под
   новым аккаунтом; запись `devices` переприсваивается новому аккаунту
   (та же строка: `UPDATE devices SET account_id = <новый>` - `devices.id`
   глобальный PK (0002:193-194), поэтому запись старого аккаунта не
   остаётся «stale», а исчезает: двух строк с одним `devices.id` для
   старого и нового аккаунтов не бывает); `device_token` старого аккаунта
   отзывается немедленно (Q10). Миграция схемы не требуется (см.
   «Миграции БД»).
6. **Device UUID не секрет:** идентификатор, не credential; правила
   логирования - как для таблицы `devices`; `history.device_id` per-event
   (0002:61) - без изменений.

```mermaid
stateDiagram-v2
    [*] --> Unregistered: установка (UUIDv7 сгенерирован, device-store)
    Unregistered --> Registered: первая синхронизация / пейринг (deviceToken)
    Registered --> Active: push/pull (deviceId верифицируется сервером)
    Active --> Stale: переустановка/очистка/сброс (новый UUID; запись - stale)
    Stale --> Revoked: пользователь DELETE /v1/devices/{deviceId}
    Active --> ReRegistered: клон/восстановление из копии (тот же UUID)
    ReRegistered --> Active: device_token ротирован (старый отозван)
    Registered --> Revoked: пользователь DELETE /v1/devices/{deviceId}
    Revoked --> [*]
```

### D4. Политика версий UUID

1. **Новые идентификаторы (Device UUID, Entity UUID) - UUIDv7 (RFC 9562):**
   - Rust: feature `v7` crate `uuid` 1.29.3 (уже в Cargo.lock транзитивно;
     включение - в фазе реализации, с обоснованием по правилам репозитория).
   - TS: нативного v7 нет (MDN: `randomUUID()` - только v4): own-реализация
     поверх инжектируемого randomness-провайдера + Unix timestamp (без новой
     зависимости; ~20 строк; тесты: формат, монотонность внутри
     миллисекунды, случайность) либо небольшая библиотека (dependency
     control - обоснование в PR, правило репозитория; открытый вопрос Q5).
     **Источник случайности (Amendment 1, F3):** провайдер - платформенный
     CSPRNG, инжектируемый в генератор из composition root (существующий
     паттерн `EventBridgeDeps.uuidProvider`, uuid.ts:4-10): WebCrypto
     `crypto.getRandomValues` там, где рантайм его предоставляет (TV/desktop
     WebView - secure context, D4.4); Hermes (RN) - нативный CSPRNG через
     TurboModule (`getRandomValues` и WebCrypto-polyfill ОТСУТСТВУЮТ в
     react-native 0.89 - проверено, uuid.ts:4-8). Провайдер отсутствует →
     FAIL-CLOSED (ошибка создания identity, без тихого fallback).
     `Math.random`-fallback допустим ТОЛЬКО для корреляционных id
     (event-envelope ids, uuid.ts:14-18) и НЕ допустим для Device/Entity
     UUID.
   - JSON Schema: `format: uuid` принимает любую версию (проверено,
     Context) → схемы не меняются.
2. **Существующие v4-идентификаторы остаются валидными:** сервер не
   навязывает версию UUID; миграция не требуется (backend не в production).
3. **opId:** v4 → v7 опционально (открытый вопрос Q4: идемпотентности
   сортируемость не нужна; избегание churn в уже реализованном коде).
4. **Ограничение TV/desktop WebView:** `crypto.getRandomValues` - secure
   context (то же ограничение, что у существующей зависимости от
   `crypto.randomUUID` - регрессии нет; test-app использует synthetic https
   origin).

### D5. Верификация deviceId на сервере

1. **Сейчас:** `PushRequest.DeviceID` не потребляется (sync.go:30); сессия
   хранит `deviceID` (handler.go:44-48).
2. **Цель (рекомендуется - fail-closed):** сервер сверяет `deviceId` push с
   зарегистрированными устройствами аккаунта (таблица `devices`);
   неизвестный deviceId → per-op `rejected DEVICE_UNKNOWN` (новый код;
   Q2 закрыт: per-op, не 4xx на батч); порядок: регистрация до push.
   **Semantics (Amendment 1, F4):** `DEVICE_UNKNOWN` - HOLD-код (как
   `consent`/`staleEpoch`): op'ы НЕ удаляются из outbox и не
   acknowledge'ятся - plain-rejection путь (pushQueue.ts:392-403) их
   отбрасывает, поэтому для `DEVICE_UNKNOWN` он неприменим; op остаётся в
   очереди до успешной регистрации устройства, после чего клиент
   повторяет push.
   **Rollout (Amendment 1, F4):** серверная верификация включается ТОЛЬКО
   после деплоя клиентов с поддержкой регистрации устройств (version-gated
   rollout по версии клиента); старые аутентифицированные клиенты с
   незарегистрированным deviceId получают `DEVICE_UNKNOWN`-hold, проходят
   регистрацию и повторяют op'ы - тихой потери op'ов нет.
   Attribution: history-события, per-device статус согласия (правило 15),
   аудит.
3. **Альтернатива (informational):** deviceId не верифицируется, используется
   только для атрибуции - слабее security (правила репозитория
   security-first: «не доверять данным клиента» → в пользу верификации).

### D6. Идемпотентность и конфликты - без изменений + новые гарантии

1. ADR-017 в силе полностью: LWW по `seq`, opId-идемпотентность (`sync_ops`,
   0002:185-191), tombstones, revival с `baseSeq`, wipe generation
   (ADR-029), outbox+cursor, replay-порядок.
2. **Новые гарантии:**
   (a) creation-op дефолтного профиля никогда не удаляется молча - только
   через явное решение пользователя (reconciliation/переименование);
   (b) op'ы, ждущие epoch профиля (pushQueue.ts:157-162), получают
   пользовательский статус и эскалацию (тихого бесконечного ожидания нет);
   (c) bootstrap с пустым snapshot (ноль профилей) - легален;
   (d) op'ы, отклонённые с `DEVICE_UNKNOWN`, хранятся в outbox (hold) до
   успешной регистрации устройства и повторного push - silent drop
   недопустим (Amendment 1, F4; реализация hold в pushQueue.ts - часть
   задачи реализации ADR-030).
3. **Конфликт имён:** сервер - арбитр; клиентская reconciliation по
   ADR-020 §16 (D2.3); «нельзя объединять произвольные профили по имени»
   соблюдается (D2.4).

### D7. Безопасность

1. `account_id` только из проверенной сессии (ADR-005; handler.go:367-369,
   417-428) - без изменений.
2. Device UUID не credential; аутентификация = session/deviceToken (sync-
   скоуп, revocable, ADR-021 §3).
3. Ротация `device_token` при повторной регистрации (D3.4) - защита от
   клонирования.
4. Сервер валидирует формат UUID и принадлежность account'у entity-ключей
   (`ownerProfileID`, sync.go:978-994 - без изменений).
5. Секреты не в логах; правила `pairingId`/`userCode` (spec:747-748) - без
   изменений; Device UUID - идентификатор, логирование как для таблицы
   `devices`.
6. Клиентская генерация UUID не снижает валидацию: сервер независимо
   проверяет name/kind/лимит (`validateProfileCommit`, sync.go:1084-1140).

## Противоречия с утверждёнными документами - закрыты решением владельца (2026-12-16)

1. **ТЗ «сервер не генерирует Device/Entity UUID» vs утверждённое:**
   спека `06-Backend/User Data and Sync.md`:141-145 («аккаунт с нулём живых
   личных профилей получает идемпотентно созданный «Мой профиль»»),
   предпосылка ADR-020 §16 (строки 118-119: «при отсутствии личного профиля
   сервер создаёт его при bootstrap (ADR-017)»), реализация (service.go:59
   `uuid.New()`). Данный ADR (при утверждении) amend'ит эти нормы: серверная
   генерация удаляется, reconciliation-поток ADR-020 §16 сохраняется и
   становится первоклассным. Finding E - и есть проявление этого
   противоречия; реестр follow-up (пункт #3, строка 218) уже фиксирует
   направление («требуется клиентская реконсиляция имени при bootstrap»).
   **Закрыто (Q1a): ADR-030 утверждён как есть; amend спеки и удаление
   серверной генерации - в задаче реализации. До её выполнения действует
   текущее поведение.**
2. **Размещение механизма идентичности:** ADR-025 ограничивает Rust Core
   torrent engine'ом; modules/userdata - TS; клиент TV/desktop - TS+Preact
   (Dashboard). Если ТЗ подразумевает общий Rust Core для identity - это
   изменение scope ADR-025 (открытый вопрос Q3). Факты: uuid в Rust-коде OMP
   нет; crate доступен транзитивно (feature `v7` не включена).
   **Закрыто (Q3a): механизм идентичности - в TS-модуле (modules/userdata);
   ADR-025 не изменяется.**
3. **`pairingId` - серверный uuid (spec:726) vs «сервер не генерирует Entity
   UUID»:** интерпретация - `pairingId` является протокольным/flow-
   идентификатором, а не Entity UUID user-data (открытый вопрос Q8,
   подтверждение владельца). **Закрыто (Q8a): `pairingId` - flow-идентификатор,
   не Entity UUID.**

## Consequences

**Положительно:**

- Тихая потеря оффлайн-данных устранена (Finding E закрыт на уровне
  архитектуры; тред CodeRabbit получит ответ со ссылкой на ADR + план).
- Единое правило генерации сущностей (клиент) - простая модель, нет
  асимметрии сервер/клиент.
- ADR-020 §16 становится реализуемым как один клиентский поток
  (reconciliation) вместо серверного механизма создания.
- Device-жизненный цикл определён (переустановка/копия/клон/перенос - D3).

**Отрицательно / риски:**

- Гарантия «у аккаунта всегда есть первый профиль» меняется с серверной на
  клиентскую (до первой синхронизации устройства аккаунт пуст - D2.5;
  Q6 закрыт: гарантия не требуется, ответственность клиента).
- Reconciliation-флоу - новый клиентский код (не реализован - основной объём
  работ; оценка - отдельная задача).
- Регистрация устройств + верификация deviceId - новая backend-поверхность
  (будущий домен; сейчас таблицы - scaffold).
- UUIDv7 в TS - own-код без новой зависимости (Q5 закрыт).
- Взаимодействие с батчем A-G PR #51: фикс B (publish создания при err)
  затрагивает путь, который при утверждении ADR-030 удаляется - батч
  реализует текущую архитектуру, ADR-030 - отдельный этап (порядок в
  «Реализация», п. 5).

## Security and Platform Impact

- **Платформы:** генерация/персист Device UUID на TV (Tizen 4+/webOS 4+
  WebView), desktop (Tauri - scaffold), mobile (RN - ADR-022/023: secure
  storage). Источник случайности UUIDv7 (Amendment 1, F3): TV/desktop
  WebView - `crypto.getRandomValues` (secure context; то же ограничение,
  что у существующей зависимости от `crypto.randomUUID` - регрессии нет);
  Hermes (RN) - `getRandomValues`/WebCrypto-polyfill недоступны
  (react-native 0.89, uuid.ts:4-8) → нативный CSPRNG-провайдер через
  composition root (D4.1); без провайдера - fail-closed. Проверка
  совместимости на реальных рантаймах - в фазе реализации (Platform
  Compatibility правило).
- **Security:** fail-closed верификация deviceId (D5; Q2 закрыт - per-op
  `DEVICE_UNKNOWN`);
  ротация device_token при повторной регистрации (D3.4); новых секретов в
  логах нет; правила ADR-021 (CWE-287/CWE-319 гейты) не затрагиваются.
- **Privacy:** Device UUID не аппаратный идентификатор (минимизация данных,
  ADR-017); wipe не трогает device-сущности (без изменений); kids-данные -
  правила ADR-020/017 без изменений.

## Implementation / Migration

**Порядок (после утверждения ADR-030; реализация - отдельные задачи с
разрешением владельца; в рамках настоящей работы реализация запрещена):**

1. **Клиент (backward-compatible, сервер не меняется):** UUIDv7-генератор
   (TS) + тесты; CSPRNG-провайдер для Hermes (инъекция через composition
   root, D4.1); регистрация устройства + обработка `DEVICE_UNKNOWN`-hold в
   pushQueue (op'ы не удаляются, D5.2/D6.2d); reconciliation-флоу по
   ADR-020 §16 (map/rename/fallback-выбор); эскалация op'ов, ожидающих
   epoch; «creation-op не удаляется молча».
2. **Backend:** удаление генерации из `EnsureFirstProfile` + retry-цикл
   (sync.go:2038-2051) + publish создания (handler.go:603-617); тесты
   (гонка двух устройств, пустой snapshot); обновление спеки (141-145).
3. **Backend:** endpoint регистрации устройств + верификация deviceId (D5) +
   ротация device_token при повторной регистрации; version-gated rollout
   верификации (clients-first, D5.2); contracts identity-полей - отдельная
   задача (генерация контрактов в настоящей работе запрещена).
4. **Legacy-миграция (задача 4.7):** клиентское создание первого профиля;
   дамп-схема ожидается от владельца.
5. **Порядок относительно батча A-G PR #51:** батч A-G (одобрен владельцем)
   реализует ТЕКУЩУЮ архитектуру и пушится первым; изменения ADR-030 - после
   его утверждения и отдельным PR/коммитом (фикс B батча затрагивает путь
   publish создания - при утверждении ADR-030 он будет удалён целиком, что
   не противоречит батчу: батч закрывает ревью текущей архитектуры).

**Миграции БД:** не требуются (таблицы `devices`/`profiles` пригодны;
`account_id` уже `uuid`; backend не в production → production-данных нет).

**План тестирования:**

- **Backend:** bootstrap пустого snapshot (нет серверного профиля); гонка
  двух устройств (B bootstrap первым → A пушит клиентский профиль → applied,
  без коллизии); `PROFILE_NAME_TAKEN` только при реальных коллизиях имён;
  верификация deviceId (при fail-closed D5); обновлённые тесты
  `EnsureFirstProfile`-идемпотентности (service_test.go:128,188,238,317;
  handler_test.go:1079).
- **Клиент:** reconciliation (map/rename/fallback); creation-op не удалён;
  эскалация зависших op'ов; UUIDv7 (формат, монотонность внутри ms,
  случайность, fail-closed при отсутствии CSPRNG-провайдера - Amendment 1).
- **Contracts (будущая задача):** fixtures identity-полей, `format: uuid`
  (v7-совместимость проверена - ajv-formats не ограничивает версию).
- **E2E:** симуляция двух устройств (паттерн Плана 3.3,
  2026-12-08-torrserver-userdata-sync.md).

## Открытые вопросы - закрыты 2026-12-16 (владелец: вариант А по всем)

Решения владельца (чат 2026-12-16, «во всех вариант А»):

- **Q1.** ✅ Утверждено: ADR-030 утверждён как есть - client-only создание
  первого профиля; amend спеки (141-145) и удаление серверной генерации - в
  задаче реализации (противоречие 1 закрыто).
- **Q2.** ✅ fail-closed: неизвестный deviceId → per-op `rejected
  DEVICE_UNKNOWN` (новый код reject; per-op, не 4xx на батч); регистрация
  устройства до push. Amendment 1 (F4): `DEVICE_UNKNOWN` - hold-код (op'ы
  сохраняются в outbox до регистрации устройства); rollout clients-first.
  Реализация - задача D5.
- **Q3.** ✅ TS-модуль (`modules/userdata`); ADR-025 не изменяется
  (противоречие 2 закрыто).
- **Q4.** ✅ opId остаётся v4 (идемпотентности сортируемость не нужна).
- **Q5.** ✅ UUIDv7 в TS - own-реализация (~20 строк, без новой
  зависимости; рантайм-проверка Tizen 4+/webOS 4+ - в фазе реализации).
  Amendment 1 (F3): источник случайности - инжектируемый CSPRNG-провайдер,
  а не «`crypto.getRandomValues` на всех рантаймах» (Hermes его не имеет -
  D4.1).
- **Q6.** ✅ Гарантия не требуется: аккаунт с нулём профилей остаётся пустым
  до создания первым устройством; bootstrap с пустым snapshot легален
  (D6.2c).
- **Q7.** ✅ (2026-12-18, владелец) Задача 4.7 отложена: реального
  legacy-источника нет (backend не в production; 0002+ `profile_id NOT NULL`).
  При появлении источника - миграция клиентски (принцип 5 + Implementation
  п.4): клиент создаёт первый профиль обычным флоу и пушит legacy-строки;
  серверный SQL-backfill не используется. Дамп-схема - по контракту из
  7 пунктов: «Контракт дампа», Task 4.7 в
  `docs/superpowers/plans/2026-12-15-userdata-phase4-tasks-4.4-4.8-plan.md`.
- **Q8.** ✅ Подтверждено: `pairingId` - flow-идентификатор, не Entity UUID
  (противоречие 3 закрыто).
- **Q9.** ✅ Документация - в текущей ветке `feat/phase4-task-4.5`
  (PR #51); коммит `38a098d`.
- **Q10.** ✅ Мгновенный отзыв device_token при повторной регистрации
  (без grace-периода).
- **Q11.** ✅ Классификация сущностей по факту кода (D1) утверждена.

## Draft Amendment 2 (2026-12-30, proposed): перенос локальной истории mobile в userdata и progress

Статус: черновик (proposed), не утверждён. Код не изменён. Поправка меняет
только план переноса локальных данных mobile из ТЗ `01-Project/Mobile
Watchlist and New Releases Specification.md` (пункт 6 «Что осталось до draft
ADR по mobile-хранилищу»); решения D1-D7 и Amendment 1 не меняются.
Предмет: `apps/mobile/src/services/history.ts` (`omp.history.v1`) -> stores
`history` и `progress` по ADR-039, локальный контейнер `omp-userdata-local`
и перенос в `omp-userdata-<accountId>`. `omp.favorites.v1` в эту поправку
не входит.

### Факты по коду (2026-12-30)

- `HistoryRecord` (`apps/mobile/src/services/history.ts`): `key` = `kind:id`,
  `kind` = `movie|tv`, `id` = tmdbId, `title`, `poster`, `year`, `rating`,
  `watchedAt` (epoch ms). Одна запись на материал, новые сверху, лимит 30.
  Хранилище - локальный AsyncStorage `omp.history.v1`; `removeHistory` и
  `clearHistory` меняют только его. Нет `profileId`, серии, позиции,
  длительности, `deviceId`/`deviceName`; записей `progress` нет.
- На mobile userdata-слой и SQLite backing (ADR-023) ещё не подключены;
  контейнер `omp-userdata-local` в коде отсутствует. Поля и удаление
  `history`/`progress`/`watchlist` утверждены ADR-039 (approved 2026-12-30),
  но миграция 0011 и код этих полей ещё не реализованы.
- В локальной истории нет позиции и длительности, поэтому перенос не может
  восстановить реальный прогресс просмотра. Он создаёт только запись-
  маркер; это ограничение важно для «Продолжить» и описано ниже.

### Решения (предлагаемые)

1. **Локальный контейнер и профиль.**
   - `omp-userdata-local` - отдельная device-local SQLite-база для режима без
     аккаунта; схема и версия те же, что у `omp-userdata-<accountId>`
     (ADR-016/ADR-023). В ней один локальный личный профиль; `profileId` -
     локальный UUID, созданный клиентом по ADR-030. База не привязана к
     `accountId` и не удаляется при logout аккаунта.
   - В локальном режиме данные не синхронизируются и outbox не отправляется.
     После входа в аккаунт перенос идёт в `omp-userdata-<accountId>` только
     после явного подтверждения пользователя, успешного bootstrap/pull
     аккаунтной базы и выбора целевого личного профиля (ADR-020 §16:
     map/rename или явный выбор). До этого локальная база остаётся целой;
     push под placeholder-UUID не выполняется.

2. **Отображение записи `omp.history.v1` в stores.**
   - `history`: одно событие на запись: новый `eventId` (UUID, создаётся один
     раз и сохраняется в строке), `profileId` целевого профиля,
     `mediaType=kind`, `tmdbId=id`, `season=0`, `episode=0` (у локальной
     истории нет серии), `positionMs=0`, `durationMs=0`, `completed=false`,
     `startedAt=watchedAt`, `endedAt=watchedAt`, `deviceId` устройства
     (`omp.device.v1`), `deviceName` из настроек или ОС, иначе поле не
     передаётся, `deleted=false`.
   - `progress`: одна строка на запись: ключ `(profileId, mediaType, tmdbId,
     0, 0)`, `positionMs=0`, `durationMs=0`, `completed=false`,
     `updatedAt=watchedAt`, `deleted=false`. Это маркер, а не реальный
     прогресс: `listContinueWatching` не покажет строку с нулевой
     длительностью. Первый реальный просмотр создаст нормальный `progress`
     с серией, позицией и длительностью.
   - `watchlist`: если в целевом контейнере нет живой строки по ключу
     `(profileId, mediaType, tmdbId)`, создать строку `status='watching'`,
     `addedAt=watchedAt`, `updatedAt=watchedAt`, `deleted=false` (статус
     «Смотрю» из ТЗ). Существующую живую строку не менять: `added`,
     `watching` и `watched` не понижаются.
   - `mediaMeta`: перенести `title`/`poster`/`year`/`rating` в device-local
     кеш `mediaMeta` целевого контейнера, чтобы «Моё» и история показывали
     названия офлайн. `mediaMeta` не синхронизируется и на другие
     устройства не уезжает.
   - Для TV без серии используется `season=0`, `episode=0`; номер серии не
     выдумывается. Это известное ограничение старых локальных записей.

3. **Транзакции, идемпотентность и порядок.**
   - Локальный импорт выполняется одной транзакцией SQLite: строки
     `history`/`progress`/`watchlist`, `mediaMeta` и маркер
     `meta.localHistoryMigrationV1` (`version=1`, `migratedAt`, `count`)
     пишутся вместе. При сбое транзакция откатывается, маркера нет, повтор
     безопасен. Outbox в локальной базе не создаётся.
   - Импорт запускается один раз при первом старте после подключения
     userdata-хранилища и до переключения «Продолжить»/«Моё» на новое
     хранилище. На время импорта старый `omp.history.v1` только читается;
     двойной записи в старый и новый store нет. При ошибке чтения или
     недоверенном preload (паттерн `AppStorage.retryRead`) импорт ждёт
     успешного чтения; повреждённые записи пропускаются по текущему
     `parseStored`.
   - Перенос в аккаунт выполняется одной транзакцией SQLite в
     `omp-userdata-<accountId>`: копируются строки с целевым `profileId`,
     создаются outbox-ops (history/progress/watchlist, `intent: add`) и
     пишется маркер `meta.localHistoryTransferV1` с идентификатором
     локального контейнера. `eventId` сохраняется, поэтому повторный
     перенос не создаёт дублей; `opId` генерируется в той же транзакции.
     После успешного коммита локальная база помечается
     `meta.transferredToAccountId` и удаляется; при сбое удаления повтор
     того же аккаунта видит маркер и не дублирует данные. Перенос в другой
     аккаунт после этой пометки запрещён.
   - После коммита переноса и подтверждения пользователем старый ключ
     `omp.history.v1` удаляется (или остаётся read-only backup по решению
     владельца, см. Open Questions). До этого он не удаляется.

4. **Правила слияния с аккаунтом.**
   - Перенос идёт только после успешного bootstrap/pull аккаунтной базы:
     иначе локальный нулевой `progress` мог бы перезаписать реальный прогресс
     с сервера. Пока bootstrap/pull не завершён, локальная база цела,
     перенос ждёт.
   - `history`: если `eventId` уже есть в целевой базе, строка пропускается;
     разные события одного материала разрешены (append-only).
   - `progress`: если ключ уже есть в целевой базе (живая или tombstone
     строка), существующая строка сохраняется всегда; нулевой маркер её не
     перезаписывает. Если строки нет, создаётся маркер и outbox-op.
   - `watchlist`: если живая строка уже есть, она не меняется; если есть
     только tombstone или строки нет, создаётся `watching` с новым `seq` на
     сервере после push. Конфликт `baseSeq`/`TOMBSTONED` решается обычными
     правилами ADR-017/ADR-039, серверное значение побеждает.
   - `profileDataEpoch` для history/progress ops подставляется после
     подтверждения целевого профиля; до подтверждения ops не уходят на wire
     (существующий profile-dependent gate).

5. **Сбой, отказ и privacy.**
   - Пользователь отказался от переноса - данные остаются в
     `omp-userdata-local`, повторное предложение при следующем входе.
   - Нет сети или bootstrap/pull не завершён - перенос отложен, локальные
     данные не теряются.
   - Logout аккаунта - обычное удаление `omp-userdata-<accountId>` по
     ADR-016/ADR-030; `omp-userdata-local` не затрагивается.
   - В логи пишутся только счётчики и тег ошибки, без названий, tmdbId,
     истории и других персональных данных (правило ADR-017/ADR-039).

### План тестирования (после утверждения и реализации)

- Локальный импорт: 0/1/N записей, лимит 30, дубли по ключу, повреждённые
  записи, маркер и повторный запуск без дублей, откат транзакции.
- Отображение: `history`/`progress`/`watchlist` поля, `season=0`/`episode=0`,
  `mediaMeta` без сети, нулевой `progress` не виден в «Продолжить».
- Перенос в аккаунт: map/rename профиля, успешный bootstrap до merge,
  существующий `progress` и `watchlist` не перезаписываются, outbox-ops с
  `intent: add` и `profileDataEpoch`, повтор после сбоя, удаление локальной
  базы, запрет второго аккаунта.
- Сценарии: отказ пользователя, нет сети, logout, два аккаунта на одном
  устройстве, старый ключ `omp.history.v1` до и после подтверждения.

### Open Questions (нужны решения владельца)

1. Показывать ли нулевые `progress`-маркеры в «Продолжить»? Предложение: нет,
   они видны в истории, а «Продолжить» появится после реального просмотра.
2. Создавать ли `watchlist` со статусом `watching` для каждой записи
   истории? Предложение: да, только если нет живой строки; иначе не менять.
3. Удалять `omp.history.v1` после успешного переноса или оставить read-only
   backup на один релиз? Предложение: удалять после явного подтверждения
   пользователя; backup-экспорт доступен штатными средствами.
4. Нужно ли переносить локальные данные `omp.favorites.v1` этой же
   поправкой? Предложение: нет, это отдельный пункт плана переноса ТЗ.

## Related Documents

- ADR-005 (Email/Telegram login; user_id из сессии), ADR-016 (Device User
  Data Store), ADR-017 (User Data Sync Protocol), ADR-020 (User Profiles;
  §16 reconciliation), ADR-021 (QR Pairing; deviceToken), ADR-023 (Mobile
  User Data Storage), ADR-025 (Rust Core Stack), ADR-029 (Wipe Generation),
  ADR-039 (Watchlist and History Contract Extensions, approved 2026-12-30 -
  контракт `watchlist`/`history`/`progress` для offline-first данных).
- `01-Project/Mobile Watchlist and New Releases Specification.md` (пункт 6
  переноса локальной истории; черновик поправки).
- `06-Backend/User Data and Sync.md` (спека; amend при утверждении:
  строки 141-145; контракт push:165; pairing:695-775).
- Мастер-план 4.4-4.8
  (`docs/superpowers/plans/2026-12-15-userdata-phase4-tasks-4.4-4.8-plan.md`),
  реестр follow-up, пункт #3 (строка 218).
- Finding E: CodeRabbit PR #51 Major, тред `PRRT_kwDOWGLb7M7E7v7w`
  (dbId 4944660412).
- RFC 9562 (UUID); MDN `Crypto.randomUUID()` (v4); docs.rs `uuid` 1.29.3
  (feature `v7`, RFC 9562).