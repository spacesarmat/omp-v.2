# Дизайн: клиентский контракт регистрации устройств + X-Client-Version (ADR-030 фаза 3, app-wiring уровень модуля)

Дата: 2026-12-20. Статус: утверждён владельцем 2026-12-20; реализован
(коммиты Task 1–3 плана 2026-12-20-userdata-device-registration-contract-plan).
Область: `modules/userdata` (TypeScript-модуль) + дизайн-док. Backend НЕ меняется.

## Intent и why

Фаза 3 ADR-030 реализовала backend-часть (register-эндпоинт + deviceId-верификация
на push; origin/main = `1f2dac8`, CI зелёный). Остался follow-up «app wiring»:
клиенты должны вызывать `POST /v1/devices/register` и слать трёхчастный
`X-Client-Version` на push.

Ключевой факт разведки (2026-12-20): в репозитории НЕТ HTTP-транспорта к backend'у
и НЕТ слоя сессий в приложениях (`apps/client` общается только с TMDB; register —
session-only эндпоинт). «Точка вызова в приложении» физически отсутствует до появления
транспорта/сессий (отдельный follow-up «production session issuance»). Поэтому
объём этой задачи (решение владельца, вариант A): ЗАКРЕПИТЬ КЛИЕНТСКИЙ КОНТРАКТ
уровня модуля — wire-форму register и заголовок версии — в `modules/userdata`
(типы + симсервер + тесты), чтобы будущий HTTP-транспорт/приложения подхватили
готовый и протестированный контракт.

## Goals / Non-goals / Anti-goals

**Goals:**
- Контракт `registerDevice` в модуле: точная wire-форма из спеки 06-Backend
  (строки 1051–1075): body `{deviceId, name, platform}` (все три обязательны;
  лимиты в РУНАХ: name 1..100, platform 1..50), ответ 200
  `{status: "registered", deviceId}`, коды ошибок 400 `invalid_body` /
  `invalid_device_id` / `invalid_name` / `invalid_platform`, 403 `forbidden`,
  409 `device_account_conflict`, 413 `body_too_large`, 429 `rate_limited`.
- Контракт заголовка `X-Client-Version` на push: значение прокидывается через
  транспортный вызов push; формат — босой `major.minor.patch` (без префикса `v`;
  backend `parseVersion` требует ровно три непустых числовых части, иначе гейт
  не активируется — fail-safe).
- Симуляция register-поведения в `SyncServerSim` (валидация + регистрация +
  запись для ассертов), чтобы двухdevice-тесты шли через контракт, а не через
  прямой вызов сим-хелпера.
- Тесты пинят форму (см. «Проверки»).

**Non-goals:**
- HTTP-транспорт (fetch-клиент), слой сессий/логина, call-site в приложении —
  отдельные follow-up'ы (они есть в записях board; не в этой задаче).
- Изменения backend'а, спеки 06-Backend (контракт сервера уже задокументирован),
  production wiring (бюджет лимитера, `SetDeviceVerifyMinVersion`).

**Anti-goals:**
- НЕ валидировать/блокировать версию на стороне модуля: сервер fail-safe
  (невалидная версия = гейт не активен), клиент не должен ломать sync из-за
  заголовка. Формат документируется и пинится тестами, не рантайм-проверкой.
- НЕ ломать существующие экспорты/подписи: все изменения аддитивны
  (опциональный параметр `push`, новый интерфейс, новый тип ошибки).
- НЕ моделировать в симсервере аккаунты/лимиты (409 conflict и 429 pinятся
  через fake-реализацию `DeviceApi` в контрактных тестах; в сим — только
  валидация формы, как уже принято в списке «Not simulated»).

## Constraints

- TypeScript, ESM, vitest + fake-indexeddb; запуск из `modules/userdata`
  (`npm run typecheck`, `npm test`, `npm run build`).
- Конвенции байт-безопасности репо: UTF-8 без BOM, worktree CRLF / index LF
  (не смешивать), правки точечные (edit), верификация после каждой записи.
- Обратная совместимость: существующие fake-реализации `SyncApi` (одноаргументный
  `push`) должны оставаться компилируемыми — новый параметр опционален.
- Публичный контракт модуля меняется аддитивно (новый интерфейс/типы/ошибка +
  опциональный параметр) — по AGENTS.md это зона owner-подтверждения; дизайн-док
  и выбор варианта A владельцем 2026-12-20 такое подтверждение покрывают.

## Approaches (рассмотрены; выбор владельца)

- **A. Контракт уровня модуля (ВЫБРАНО, 2026-12-20):** типы + `DeviceApi` +
  хук `clientVersion` + симсервер + тесты. Полностью проверяемо сейчас, без
  мёртвой инфраструктуры; транспорт/приложения подхватят контракт позже.
- **B. HTTP-транспорт сразу:** fetch-клиент register + push с заголовком.
  Отклонён: нет слоя сессий (register session-only), backend pre-production —
  end-to-end непроверяемо, инфраструктура вперёд потребностей.
- **C. Полная привязка в приложение (`apps/client`):** требует login/session +
  интеграции sync-движка — отдельный большой проект (follow-up «production
  session issuance»).

## Как устроено (решения дизайнера — можно править при ревью)

1. **Новый интерфейс `DeviceApi` в `types.ts`** (раздельно от `SyncApi`):
   register не драйвится движком (движок не держит сессию), и это не ломает
   существующие fake-реализации `SyncApi`.
   ```ts
   export interface DeviceApi {
     registerDevice(req: RegisterDeviceRequest): Promise<RegisterDeviceResponse>;
   }
   ```
2. **Wire-типы в `types.ts`** (секция «/v1/sync/* wire contract», рядом):
   `RegisterDeviceRequest { deviceId: string; name: string; platform: string }`,
   `RegisterDeviceResponse { status: 'registered'; deviceId: string }`.
   Лимиты руны — в doc-комментариях (контракт сервера).
3. **`DeviceRegistrationError` в `errors.ts`** (рядом с `UserDataError`):
   `code: DeviceRegistrationCode` = union wire-кодов
   (`'invalid_body' | 'invalid_device_id' | 'invalid_name' | 'invalid_platform' |
   'forbidden' | 'device_account_conflict' | 'body_too_large' | 'rate_limited'`).
   Будущий транспорт маппит HTTP-статусы в коды; сим бросает при валидации формы.
   Отдельный класс (не `UserDataError`): коды — серверные wire-значения, не
   локальные ошибки модуля.
4. **Заголовок версии:** `SyncApi.push(req, opts?: PushTransportOptions)` где
   `PushTransportOptions { clientVersion?: string }` (опциональный 2-й параметр —
   старые fake-реализации совместимы). `PushQueueOptions.clientVersion?` →
   `pushPending` прокидывает в `api.push`; `SyncEngineOptions.clientVersion?` →
   движок прокидывает в `pushPending`. Значение — босой semver (см. Anti-goals).
5. **`SyncServerSim implements SyncApi, DeviceApi`:**
   - `registerDevice(req)`: валидирует UUID (`invalid_device_id`), лимиты руны
     name/platform (`invalid_name`/`invalid_platform`; руны = `[...str].length`,
     кириллица = 1 руна), затем кладёт deviceId в `registeredDevices` (существующий
     гейт) и пишет запись в `registrations: Array<{deviceId,name,platform}>`
     (для ассертов формы). Возвращает `{status:'registered', deviceId}`.
   - Старый хелпер `registerDevice(id: string)` ЗАМЕЩЁН контрактным методом
     (call-site `pushQueue.test.ts:1531` обновляется; семантика гейта та же).
   - `push` записывает `lastPushClientVersion` (для ассертов прокидывания).
   - В раздел «Not simulated» добавить: accounts/409 conflict, rate limits,
     HTTP-коды (pinятся fake-`DeviceApi`).
6. **Тесты (новый файл `sync/deviceRegistration.test.ts` + правки существующих):**
   - wire-форма: body ровно `{deviceId,name,platform}`; ответ `{status,deviceId}`;
   - валидация: невалидный UUID; пустое имя; имя 101 руна (включая кириллицу:
     100 кириллических символов ОК, 101 — отказ); пустой platform; platform 51 руна;
   - `device_account_conflict` и `rate_limited` surfacing через fake-`DeviceApi`
     (типизированная ошибка доходит до вызывающей стороны);
   - прокидывание `clientVersion`: `pushPending`/движок → `api.push` получает
     значение; legacy (без значения) — opts отсутствует/undefined (форма legacy-клиента);
   - пин формата: валидное значение пинится regex `/^\d+\.\d+\.\d+$/` и уходит
     транспорт-вызову без изменений; заметка про `v`-префикс `APP_VERSION`
     (apps/client) — для будущего транспорта (в этой задаче приложения не трогаем);
   - двухdevice-сим через контракт: gated push → hold `deviceUnknown` →
     `await sim.registerDevice({...})` → `releaseDeviceHold` → applied
     (обновление существующего теста `pushQueue.test.ts:1512`).
7. **Документация:** строка follow-up «app-wiring» в ADR-030 (и board) —
   «контракт уровня модуля готов; следующий шаг — HTTP-транспорт/сессии».
   Правка ADR-030 = docs-коммит (нужно разрешение владельца; предлагаю
   объединить с коммитом реализации или сделать отдельным — на выбор владельца).
   Спека 06-Backend не меняется (серверный контракт уже описан).

## Проверки (после реализации)

- `npm run typecheck` и `npm run build` в `modules/userdata` — чисто.
- `npm test` — baseline-счётчик тестов зафиксировать ДО правок; после — все
  зелёные + новые тесты (счётчик в отчёте).
- grep-верификация каждой записи файла (правило репо); `git ls-files --eol` —
  CRLF/LF конвенция не смешана; UTF-8 без BOM.
- Платформенные проверки: не применимо (модуль транспортно-агностичен, UI нет).

## Что осталось билдеру

Практически ничего: дизайн Concrete. Единственный открытый вопрос владельца —
судьба docs-коммита ADR-030 (в одном коммите с реализацией или отдельно) и
разрешение на commit/push (по owner-rule без явного разрешения не коммичу).