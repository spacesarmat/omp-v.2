# ADR-030 app-wiring (срез 2): SyncEngine + IndexedDB на клиенте — дизайн v2

Дата: 2026-12-22. Статус: **одобрен владельцем 2026-12-23** — все три открытых
вопроса подтверждены (см. раздел «Открытые вопросы — закрыты»); реализация не
начиналась; ни одного коммита/пуша по срезу 2 нет.

Версия v1 (wiring-only, close-only logout) заменена: владелец расширил объём
четырьмя решениями (2026-12-22) и выбрал вариант разрешения конфликта
UUIDv7/Chromium 53 (вариант A — модуль без BigInt).

Основание: спека app-wiring среза 1 §7 follow-up «SyncEngine + IndexedDB
storage на клиенте»; ADR-016 §3/§6 (IndexedDB v1 за интерфейсом UserDataStore;
очистка device-копии при logout); ADR-017 (sync protocol); ADR-030 D1/D3
(install-scoped identity), D4.1/F3 (UUIDv7 over injected CSPRNG, fail-closed),
D5.2 (регистрация до push).

## 0. Решения владельца (2026-12-22)

1. **Каноничная идентичность** — app-level device id `omp.device.v1`
   (localStorage), UUIDv7 на установку; id СОХРАНЯЕТСЯ при смене аккаунта;
   `409 device_account_conflict` surfaced пользователю; sync откладывается до
   перепривязки устройства.
2. **Первый sync — после успешной регистрации устройства**; при ошибке
   регистрации не пушим, ошибку фиксируем, повтор при следующем старте/логине.
3. **ADR-016 §6 в этом срезе**: после успешного push outbox очистить
   device-копию (logout/смена аккаунта); при незапушенных op'ах —
   предупреждение пользователя и предложение backup-экспорта.
4. **Жизненный цикл SyncEngine** для logout/смены аккаунта: drain in-flight
   раунда (см. §5.1 — честный cancel невозможен без изменения транспорта).
5. **Разрешение UUIDv7/Chromium 53 — вариант A (выбран владельцем):**
   сделать `@omp/userdata` без BigInt в production-коде (см. §3).

## 1. Состояние на 2026-12-22 (verified чтением кода и прогонами)

### 1.1 Сборка и baseline

- `apps/client/vite.config.ts:37` — `build.target: 'chrome53'`, один чанк,
  без code-splitting. Vite 8.4.2 работает на **rolldown 1.4.0** (не esbuild).
- **Эмпирический прогон** (реальный `vite build`, target chrome53, scratch-
  каталог): BigInt-литералы НЕ роняют сборку — rolldown печатает
  `TOLERATED_TRANSFORM` warning и пропускает `74n`/`BigInt(x)` как есть.
  Итог: сборка «зелёная», а Chromium 53 (webOS 4.0 / Tizen 4.0) не может
  распарсить чанк — SyntaxError на PARSE, приложение не стартует.
- Текущий бандл среза 1 (`dist/assets/index-*.js`) BigInt НЕ содержит:
  tree-shaking выкинул `uuid.ts`/`store.ts`/`pull.ts` (срез 1 импортирует
  только классы ошибок — `UserDataError` в бандле есть, `SCHEMA_DOWNGRADE`
  и `74n` нет).
- Срез 2 импортирует `UserDataStore` + `SyncEngine` как runtime-значения →
  tree-shaking уже не удалит эти модули → BigInt попадёт в бандл.

### 1.2 BigInt в production-коде модулей (полный список, grep по src)

- `modules/userdata/src/uuid.ts` — 74-битный счётчик UUIDv7
  (`74n`, `1n << 62n`, `0n`, сдвиги, `BigInt(rand[i])`), строки 26–29, 33–35,
  55, 63–91.
- `modules/userdata/src/store.ts:1068` — `BigInt(rowEpoch) >= BigInt(epoch)`
  (сравнение epoch при stamping строки).
- `modules/userdata/src/sync/pull.ts:209-210` — `decimalEpoch()`
  (`BigInt(value)`) для wipe-epoch ordering; используется в
  `isNewerWipeEpoch` (строки 213–223).
- Тесты (`uuid.test.ts` и др.) используют BigInt — в бандл НЕ попадают
  (`modules/userdata/tsconfig.json` исключает `*.test.ts`).
- `@omp/userdata-transport` — BigInt-free (grep: ноль совпадений).

### 1.3 Контракты, проверенные для дизайна

- `SyncEngine` (engine.ts:103): `syncOnce(reason)` (coalescing одного
  раунда, never-rejects), `start()` (interval + `online`-подписка, немедленного
  sync НЕ делает), `stop()` (строки 179–190: таймеры/лисенеры; **in-flight
  раунд остаётся выполняться**). `SyncEngineOptions.deviceId` обязателен;
  `clientVersion` — босой semver (строки 72–76); `eventTarget` инъектируется.
  `SyncTriggerReason` включает `'app-start'`, `'account-login'`, `'manual'`.
- `HttpPort` (userdata-transport/src/port.ts:27-29): только
  `request(req): Promise<HttpPortResponse>` — **abort/cancel нет**.
- `PushOutcome` (pushQueue.ts:87+): нет поля «оставшиеся op'ы» — проверка
  пустоты outbox требует отдельного чтения store.
- `UserDataStore` (store.ts): `init(accountId)` идемпотентен, при другом
  accountId закрывает и переоткрывает (строки 611–622); `close()`;
  `exportAll()`/`importAll()` (строки 1629–1641; `ExportBundle = { format,
  schemaVersion, exportedAt, stores }`, types.ts:460–465 — только
  синхронизируемые сторы, device-local исключены); `ensureDeviceId()`
  (строки 582–608, UUIDv7 в per-account `meta`) — **production-вызовов нет**
  (только тесты); API удаления/очистки БД НЕТ (grep: только серверные
  wipe-ветки в pull.ts и `session.clear()` в localStorage).
- `openUserDataDatabase` (database.ts:43): инъектированный IDBFactory,
  `SCHEMA_DOWNGRADE` refusal; `userDataDatabaseName(accountId)` →
  `omp-userdata-<accountId>` (строки 36–41).
- `apps/client/src/services/backend.ts` — швы уже есть:
  `waitForLoginRegistration()`, `ensureDeviceRegistered()`,
  `getRegistrationError()`, `registrationPending()`,
  `subscribeRegistration()`; `login()` регистрацию НЕ ждёт (строки 137–141);
  `logout()` — revoke → clear session, fail-safe (строки 155–180);
  `deviceId.get()` используется в `performRegistration` (строка 96).
- `apps/client/src/session/deviceId.ts` — app-level UUIDv4 (Greptile P1:
  Chromium 53 без BigInt), валидатор принимает только UUIDv4 (строка 72),
  fail-closed без `crypto.getRandomValues` (строка 42); seam `opts.uuid`
  для тестов. Сервер принимает любую непустую строку
  (`backend/internal/userdata/devices.go:262`).
- Транспорт мапит `409 {"error":"device_account_conflict"}` →
  `DeviceRegistrationTransportError extends DeviceRegistrationError` с
  `code: 'device_account_conflict'` (transport errors.ts:47–76; client.test.ts:351–363).
  `DeviceRegistrationError.code: DeviceRegistrationCode` — публичный экспорт
  `@omp/userdata` (errors.ts:84–85).
- `apps/client/src/App.tsx`: initial mount returning-session регистрация
  best-effort, НЕ ожидается (строки 107–117); `isInitialMount` guard от
  двойной регистрации (PR #67); `loggedIn` state; `onLoggedOut` →
  `setLoggedIn(false)`.
- `apps/client/src/components/SettingsScreen.tsx:92-104` — `handleLogout()`:
  `services.logout().then(log; onLoggedOut)`; статус регистрации уже
  отображается через `subscribeRegistration` (строки 70–82).
- `apps/client/src/i18n/`: каталог ru/en (`catalog.ts`), паритет проверяется
  тестом; ключи `settings.account.*` существуют (строки 70–74, 144–148);
  **интерполяции в translate() НЕТ** (i18n.ts:3) — числа рендерим отдельно.
- `apps/client/src/version.ts`: `APP_VERSION = 'v' + pkg.version` →
  `'v0.1.0'` (с префиксом 'v'); для engine нужен босой `'0.1.0'`.
- `apps/client/src/platform/platform.ts`: адаптер описывает только input-режим
  и nav-layout — **примитивов download/share/export НЕТ**.
- `apps/client/package.json`: зависимости `@omp/userdata`,
  `@omp/userdata-transport`, `preact` — все уже есть, новых не добавляем;
  `fake-indexeddb` — devDependency только модуля `@omp/userdata` (в client не
  добавляем, owner rule).

## 2. Цель и границы

**Цель:** первый работающий SyncEngine на клиенте поверх существующих модулей
с расширенным объёмом владельца: per-account IndexedDB, движок с триггерами
app-start/account-login/interval/online, корректный жизненный цикл
login/logout (drain + ADR-016 §6 очистка/экспорт), каноничный UUIDv7
device-id, регистрация-before-push, и предварительное условие —
BigInt-free `@omp/userdata`.

**В границах (work packages, порядок §12):**

- **WP1** — `@omp/userdata` без BigInt в production-коде (§3): переписывание
  счётчика `uuid.ts` и сравнений epoch (`store.ts`, `pull.ts`) + guard-тест.
- **WP2** — app-level device id → UUIDv7 через переиспользование генератора
  модуля (§4); валидатор принимает существующие v4 и новые v7; surfacing
  `409 device_account_conflict`.
- **WP3** — additive API модуля для жизненного цикла (§5):
  `SyncEngine.awaitIdle()`, `UserDataStore.countOutbox()`,
  `deleteUserDataDatabase()`.
- **WP4** — `apps/client/src/services/userDataSync.ts`: композиция
  store+engine над существующим transport; registration gate; идемпотентный
  `start(reason)`; `handleLogout()` с drain и ADR-016 §6 логикой; wiring в
  `App.tsx` (§6).
- **WP5** — logout UI в `SettingsScreen`: busy-состояние, предупреждение о
  незапушенных op'ах, backup-экспорт (§6.3); новые i18n-ключи ru/en (§7).
- **WP6** — документация (§11).

**Вне границ (явно, не делать):**

- pairing / перепривязка устройства (flow и UI) — follow-up; в этом срезе
  409 только surfaced, sync откладывается;
- reconciliation UI (ADR-020 §16) — отдельная большая задача;
- WS `/v1/events` триггеры, playback/watchlist триггеры — follow-up;
- apps/mobile wiring; production email-провайдер; refresh-токены;
- `fake-indexeddb` как зависимость apps/client;
- НОВЫЙ external-генератор UUID (Repository-First: переиспользуем модульный);
- настоящий cancel sync-раунда (нужен abort в HttpPort) — follow-up (§5.1);
- platform-native доставка backup-файла (Tauri download, Android
  DownloadListener) и общий export/backup UI (quota/eviction) — follow-up.

## 3. WP1 — `@omp/userdata` без BigInt (предусловие всего среза)

Принцип: **behavior-preserving**, публичный API модуля не меняется, все
существующие тесты модуля (283) остаются зелёными без правок.

### 3.1 `uuid.ts` — 74-битный счётчик без BigInt

Замена: счётчик представим ДВУМЯ числами-лимбами, каждое — точное целое в
диапазоне double:

- `low` — биты 0..52 счётчика (≤ 53 бит, < 2^53);
- `high` — биты 53..73 счётчика (≤ 21 бит).

Операции (все точны, без потериprecision):

- **Seed из CSPRNG** (новые миллисекунды / overflow): сейчас читаются 10
  байт (80 бит) и маскируют до 74 бит — т.е. берётся МЛАДШИЕ 74 бита.
  Эквивалентно без больших чисел: `low` = биты 0..52 из байтов 1..9 (OR
  непересекающихся битовых полей, каждое < 2^53), `high` = биты 53..73
  (младшие 2 бита байта 0 + байты 1..3 в соответствующих сдвигах). Значение
  счётчика бит-в-бит равно прежнему (74 младших бита тех же 80).
- **Инкремент** (тот же мс): `low === 2^53 - 1` → `low = 0, high += 1`,
  иначе `low += 1`. Переполнение 74 бит ⇔ `high === 2^21 - 1 && low === 2^53 - 1`
  → как и сейчас: `ms + 1` и reseed.
- **Извлечение полей в байты UUID** (без склейки в одно число):
  - `randA` (биты 62..73, 12 бит) = `high >>> 9`;
    `bytes[6] = 0x70 | ((randA >>> 8) & 0x0f)`, `bytes[7] = randA & 0xff`;
  - `randB` (биты 0..61): верхние 6 бит (56..61) = `(high >>> 3) & 0x3f` →
    `bytes[8] = 0x80 | ...`; `bytes[9] = ((high & 0x07) << 5) | Math.floor(low / 2**48)`;
    `bytes[10..15]` = младшие 48 бит `low` (шесть байт, offset 40/32/24/16/8/0):
    для 40/32 — `Math.floor(low / 2**k) & 0xff` (деление точно для low < 2^53;
    `>>>` с операндом ≥32 wrap-ится modulo 32 — НЕЛЬЗЯ), для 24/16/8/0 — `>>>`.
- Семантика commit-after-randomSource (Greptile P1, PR #55), монотонность
  внутри мс, seed-per-ms — без изменений; `CreateUuid7Options`,
  `UuidRandomSource`, `resolveCsprngSource`, `defaultUuid7` — без изменений.

### 3.2 Сравнение epoch без BigInt — internal helper

Новый внутренний файл `modules/userdata/src/decimal.ts` (НЕ реэкспортируется
из index.ts — публичный API не растёт):

- `compareDecimalStrings(a, b): number` для входов, соответствующих
  `/^\d+$/`: нормализация (снятие ведущих нулей) → сравнение длины →
  лексикографическое сравнение. Корректно для произвольной длины (число
  цифр монотонно определяет порядок; при равных длинах лексикографический
  порядок равен числовому).
- `store.ts:1068`: `BigInt(rowEpoch) >= BigInt(epoch)` →
  `compareDecimalStrings(rowEpoch, epoch) >= 0` (проверки `/^\d+$/` на
  строке 1067 уже есть; ветка opaque-epoch не меняется).
- `pull.ts`: `decimalEpoch()` возвращает нормализованную десятичную строку
  (ведущие нули сняты) или `undefined` для нечисловых; `isNewerWipeEpoch`
  сравнивает через helper (`> 0`); opaque-семантика (каждый отличный epoch
  применяется один раз) сохраняется.
- Обоснование точности (CodeRabbit Minor, PR #41 round 9: Number теряет
  точность выше 2^53) сохраняется — строковое сравнение не использует Number
  для значения; комментарии, цитирующие BigInt, обновляем так, чтобы
  обоснование осталось, а BigInt не упоминался как реализация.

### 3.3 Guard-тест против регрессии

Новый тест модуля (`bigint-guard.test.ts`): обходит production-исходники
`src/**/*.ts` (исключая `*.test.ts`/`*.testutil.ts` — как tsconfig) и падает
при обнаружении `BigInt` или bigint-литералов (`\d+n\b`). Детерминированный,
быстрый; ловит случайное добавление BigInt в обход baseline.

### 3.4 Верификация WP1

- Полный suite `@omp/userdata` (включая существующие uuid/store/pull тесты —
  правки не требуются, поведение сохранено) + `@omp/userdata-transport`.
- После WP4 (когда модуль реально попадёт в бандл): скан
  `apps/client/dist/assets/*.js` на BigInt-литералы → ноль; отсутствие
  `TOLERATED_TRANSFORM` warning при `vite build` (проверяется прогоном).

## 4. WP2 — app-level device id UUIDv7 (решение 1)

- `apps/client/src/session/deviceId.ts`:
  - генератор по умолчанию — `defaultUuid7()` из `@omp/userdata`
    (Repository-First: второй генератор не плодим; ленивый memoized
    CSPRNG-over-`crypto.getRandomValues`, fail-closed — бросает при отсутствии
    CSPRNG, как и сейчас);
  - seam `opts.uuid` для тестов сохраняется;
  - валидатор: принимает ЛЮБОЙ корректный UUID с variant-битами 10xx
    (существующие персистированные v4 сохраняются — continuity dev-установок;
    повреждённые/мусорные regenerируются); новые id — v7 (byte 6 начинается
    с '7');
  - заголовок-комментарий: Greptile P1 закрыт (модуль без BigInt, §3),
    id генерируется как UUIDv7 (решение владельца);
  - ключ хранилища `omp.device.v1` НЕ меняется; id per-install, при смене
    аккаунта сохраняется (localStorage не per-account).
- Тесты `deviceId.test.ts`: новый id соответствует v7-regex; персистированный
  v4 сохраняется (не регенерит); мусор регенерит; fail-closed без CSPRNG.
- **Смена аккаунта / 409:** сервер отвечает
  `409 {"error":"device_account_conflict"}` → транспорт мапит в
  `DeviceRegistrationTransportError` с `code === 'device_account_conflict'` →
  `backend.ts` фиксирует в `registrationError` (существующий шов) → Settings
  показывает отдельный статус (новый i18n-ключ `settings.account.deviceConflict`,
  детект: `error instanceof DeviceRegistrationError && error.code ===
  'device_account_conflict'`; `DeviceRegistrationError` — публичный экспорт
  `@omp/userdata`, в бандле уже есть errors.ts) → sync НЕ запускается
  (registration gate, §6.1) → повтор регистрации при следующем старте/логине
  (существующий retry-механизм). Перепривязка (pairing flow) — follow-up.

## 5. WP3 — additive API модуля для жизненного цикла (решение 4 + 3)

### 5.1 `SyncEngine.awaitIdle(): Promise<void>` — drain, НЕ cancel

- Честная оговорка: **настоящий cancel невозможен** — `HttpPort` не имеет
  abort/cancel (порт-контракт среза 1), XHR-адаптер не дёргали; раунд
  ограничен таймаутом XHR-порта (15 s на запрос, `BACKEND_TIMEOUT_MS`),
  поэтому drain — bounded-операция. Добавление abort в HttpPort + отмена в
  движке — отдельный follow-up (затронет утверждённый транспорт).
- Реализация: если `#inFlight` есть — дождаться его (раунды never-reject);
  иначе resolve немедленно. `stop()` НЕ меняем (идемпотентен, таймеры/
  лисенеры; существующие тесты зелёные). Новый API только добавляет.

### 5.2 `UserDataStore.countOutbox(): Promise<number>`

- Число строк outbox (включая held — они тоже незапушены и живут в outbox).
  Нужен для решения «очистить или предупредить» (§6.2): `PushOutcome` поля
  «оставшиеся» не имеет.

### 5.3 `deleteUserDataDatabase({ factory, accountId }): Promise<void>`

- Новый экспорт `database.ts` (зеркало `openUserDataDatabase`; re-export из
  index.ts через существующий `export * from './database.js'`).
- Семантика: `factory.deleteDatabase(userDataDatabaseName(accountId))`;
  идемпотентна (нет БД → success); app вызывает ПОСЛЕ `store.close()` —
  иначе `blocked` (открытое соединение). На `blocked` — reject
  `UserDataError('OPEN_FAILED', ...)` (в app-потоке это fail-safe: logout
  продолжается, ошибка логируется).
- Удаляется БД ЦЕЛИКОМ (per-account): синхронизируемые данные + device-local
  (`meta`, `outbox`, `syncState`, `imageCache`, ...) — интерпретация ADR-016
  §6 «device-копия очищается» как полной изоляции аккаунта на устройстве
  (shared-TV hazard). App-level `omp.device.v1` НЕ трогается.

### 5.4 Тесты WP3 (в модуле, fake-indexeddb доступен)

- `awaitIdle`: резолв после завершения in-flight раунда; немедленный резолв
  без раунда; coalescing-повтор не ломает;
- `countOutbox`: 0 на пустом; N после N ops; held считаются;
- `deleteUserDataDatabase`: удаляет (открыта закрыта); идемпотентна;
  `blocked` при открытом соединении → reject; после удаления `init()`
  создаёт свежую БД.

## 6. WP4 — `apps/client/src/services/userDataSync.ts` (ядро среза)

### 6.1 compose + `start(reason)` — registration gate (решение 2)

```
createUserDataSync(opts: { services: BackendServices; factory?: IDBFactory;
  clientVersion?: string }): UserDataSyncServices
  → { start(reason), handleLogout(), exportBackup(), getSyncError() }
```

- `factory` по умолчанию `globalThis.indexedDB`; absent → fail-safe ошибка в
  `getSyncError()`, логин не блокируется (как в срезе 1);
- `clientVersion` — босой semver: снятие leading 'v' из `APP_VERSION`
  (`'v0.1.0'` → `'0.1.0'`); невалидная форма → undefined (legacy, заголовок
  не шлётся) — контракт `SyncEngineOptions.clientVersion`;
- `start(reason)` — **идемпотентна на accountId** (защита от двойного запуска
  из двух путей App; повтор для того же аккаунта — no-op):
  1. registration gate: `waitForLoginRegistration()` (для fresh login) /
     `ensureDeviceRegistered()` (для returning session — вызывается в App,
     см. §6.4); если `getRegistrationError() !== null` (включая 409
     conflict) → sync НЕ запускаем, ошибка уже зафиксирована в backend,
     ретрай при следующем старте/логине;
  2. `store.init(accountId)` из сессии (accountId из `session.get()`);
  3. `new SyncEngine(store, transport, { deviceId: services.deviceId.get(),
     clientVersion })` — тот же transport-объект из `backend.ts`;
  4. `engine.start()` (interval 5 мин + online) + `engine.syncOnce(reason)`;
  5. любая ошибка (IDB absent/открытие/SCHEMA_DOWNGRADE/quota) → запись в
     internal error-state, partial-state не оставляем (engine не создан /
     закрыт), логин не блокируется; повтор при следующем старте/логине;
- Chromium 53 baseline app-кода: Promise .then chains, без async/await, без
  optional chaining/nullish (правило репо; внутри модуля async разрешён).

### 6.2 `handleLogout()` — ADR-016 §6 (решение 3) + drain (решение 4)

Последовательность (вызывается ДО `services.logout()`, пока токен жив —
push требует авторизации):

1. `engine.stop()` (таймеры/лисенеры);
2. `engine.awaitIdle()` (drain in-flight раунда);
3. финальный `engine.syncOnce('manual')` — best-effort push остатка
   (bounded: XHR-таймауты; при большом outbox может занять время — UI busy,
   §6.3; ограничение объёма — follow-up);
4. `count = await store.countOutbox()`:
   - `count === 0` → `store.close()` + `deleteUserDataDatabase(accountId)` →
     результат `{ state: 'cleared' }`;
   - `count > 0` → БД НЕ удаляем; результат `{ state: 'unpushed', count }` —
     UI предупреждает и предлагает экспорт (§6.3); данные остаются на
     устройстве и при следующем логине в ТОТ ЖЕ аккаунт досинхронизируются
     (открывается та же БД, engine пушит остаток) — это путь восстановления;
5. store не инициализирован (start падал) → `{ state: 'cleared' }` no-op
   (нечего пушить/чищить);
6. ошибки любого шага фиксируются (getSyncError-стиль), handleLogout не
   бросает — logout (revoke+clear) выполняется всегда (fail-safe, срез 1).

### 6.3 `SettingsScreen` — logout flow + предупреждение (WP5, UI минимальный)

- `handleLogout()` теперь: busy-статус («Синхронизируем…») →
  `sync.handleLogout()`:
  - `cleared` → `services.logout()` → лог ошибок (как сейчас) →
    `onLoggedOut()`;
  - `unpushed` → inline-блок в секции Account (без модалки — TV d-pad
   friendly, переиспользуем стили `omp-settings__row`): текст-предупреждение
    (число op'ов рендерим отдельным элементом — интерполяции в translate()
    нет) + кнопки `[Экспортировать backup]` / `[Выйти без экспорта]`;
- Экспорт: `sync.exportBackup()` → `store.exportAll()` → `ExportBundle` →
  JSON. Доставка по платформе (адаптер primitives не имеет, §1.3):
  - `desktop` — `<a download>` + blob URL (работает в Chromium 53 desktop);
  - `tv` / `mobile` — file-save UI недоступен (WebView): read-only overlay
    с отформатированным JSON (scrollable `<pre>`); при bundle > ~200 КБ —
    сводка (сторы + число строк) вместо полного текста; platform-native
    доставка (Tauri download / Android DownloadListener) — follow-up;
  - после экспорта (или «Выйти без экспорта») → `services.logout()` →
    `onLoggedOut()`;
- `onLoggedOut` → App unmount Shell; sync-service сбрасывается при следующем
  логине (новый `start()` под новый accountId; store.init переоткрывает БД).

### 6.4 `App.tsx` — wiring (единственная точка оркестрации)

- sync-сервис создаётся лениво вместе с `services` (useState initializer);
- существующий initial-mount effect (returning session): вместо
  fire-and-forget `ensureDeviceRegistered().catch(log)` →
  `ensureDeviceRegistered().then(() => sync.start('app-start'))`, ошибка
  реестрации → лог в console (поведание среза 1 сохранено) + sync не
  стартует; splash НЕ блокируется (IndexedDB в splash не трогается);
- fresh login: `loggedIn` flip → `sync.start('account-login')` (внутри
  ждёт `waitForLoginRegistration()`); идемпотентность `start()` на accountId
  исключает двойной запуск (аналог guard'а PR #67, но без ref-хаков);
- LoginScreen НЕ меняется (`onLoggedIn` → App).

## 7. WP5 — i18n (ru/en паритет, тест паритета обязателен)

Новые ключи (без интерполяции; числа — отдельными элементами):

- `settings.account.unpushedWarning` — «Есть данные, не синхронизированные с
  сервером. Они останутся на устройстве и синхронизируются при следующем
  входе в этот аккаунт. Рекомендуем экспортировать backup.» / EN-эквивалент;
- `settings.account.exportBackup` — «Экспортировать backup» / «Export backup»;
- `settings.account.logoutWithoutExport` — «Выйти без экспорта» /
  «Sign out without export»;
- `settings.account.syncing` — «Синхронизируем…» / «Syncing…»;
- `settings.account.exported` — «Backup экспортирован» / «Backup exported»;
- `settings.account.deviceConflict` — «Устройство привязано к другому
  аккаунту — требуется перепривязка» / «Device is bound to another account —
  re-pairing required».

## 8. Версия клиента

- `APP_VERSION = 'v0.1.0'` (version.ts:20); для engine — `'0.1.0'` (снятие
  leading 'v' в userDataSync); невалидная форма → undefined (legacy);
  транспорт свой 'v' снимает сам (срез 1, не трогаем).

## 9. Тесты (vitest, без новых зависимостей)

- **Модуль** (`@omp/userdata`): существующие 283 зелёные без правок
  (behavior-preserving) + guard-тест (§3.3) + тесты `compareDecimalStrings`
  (ведущие нули, длины, равные, opaque-ветки) + `awaitIdle`/`countOutbox`/
  `deleteUserDataDatabase` (§5.4);
- **Client** (`userDataSync.test.ts`, seam-фабрики store/engine инъектируются,
  без vi.mock и без fake-indexeddb): registration gate (error → engine не
  создан; успех → init(accountId) + engine получает тот же transport и босой
  clientVersion + start + syncOnce с правильным reason); идемпотентность
  start; absent factory → ошибка, не бросает; handleLogout последовательности
  (stop → awaitIdle → final syncOnce → countOutbox → clear/delete vs
  unpushed); счётчик op'ов в результате; без init → no-op; смена аккаунта →
  новый init под новым accountId;
- **deviceId.test.ts**: v7-regex для новых; v4 persistence; мусор
  регенерит; fail-closed;
- **App/Settings**: wiring-эффекты (returning session → start('app-start')
  после успешной регистрации; fresh login → start('account-login'); ошибка
  регистрации → не стартует); logout flow с unpushed (warning виден, экспорт
  вызывает exportAll, «выйти без экспорта» → services.logout);
- **i18n**: паритет ru/en (существующий тест) на новые ключи;
- **Build-верификация**: `pnpm --filter @omp/client... build` без
  TOLERATED_TRANSFORM; скан dist на BigInt-литералы → ноль (§3.4);
- все существующие тесты workspace зелёные; typecheck/eslint — зелёные.

## 10. Риски и смягчения

- **Переписывание утверждённого кода модуля** (uuid.ts/store.ts/pull.ts —
  высокий уровень риска по классификации репо): behavior-preserving; safety
  net — 283 существующих теста + guard-тест + точная арифметика лимбов (все
  операции < 2^53, побайтовое извлечение без склейки); реализация только
  после одобрения дизайна;
- **deleteUserDataDatabase blocked**: app закрывает соединение до удаления;
  blocked → typed error → fail-safe (logout продолжается). Queued delete НЕ
  отменяется: он стирает БД, когда блокирующие соединения закроются (spec
  §5.3), а same-name open ждёт в connection queue за ним (spec §2.8.2) —
  retention НЕ гарантируется; стор не переоткрывается, исход
  `{ state: 'unpushed', exportAvailable: false }` (экспорт не предлагается);
  кросс-табная координация writers/deletion — follow-up;
- **Финальный push на logout может быть долгим** (большой outbox): busy-
  статус в UI; каждый запрос ограничен XHR-таймаутом 15 s; ограничение
  общего времени/объёма — follow-up;
- **Экспорт на TV/mobile WebView без file-save**: overlay-fallback (§6.3);
  native-доставка — follow-up; дизайн-точка на подтверждение;
- **409 conflict UX**: отдельный i18n-статус; sync откладывается; повтор при
  следующем старте/логине; перепривязка — follow-up;
- **IndexedDB в WebView TV**: доступен (ADR-016), quota/eviction/blocked —
  fail-safe ошибка, логин не блокируется;
- **localStorage XSS (срез 1)** остаётся; session token не попадает в
  IndexedDB (ADR-016 D4); при logout сессия стирается всегда (fail-safe);
- **Регрессия baseline**: guard-тест (§3.3) + build-скан (§3.4) — два
  независимых барьера против возврата BigInt в бандл.

## 11. WP6 — Документация (в том же PR)

- `ADR-030`: статус app-wiring — срез 2 выполнен (ссылка на PR); nota:
  UUIDv7 реализован без BigInt (D4.1 не менялся — тот же инjectированный
  CSPRNG, тот же layout, fail-closed); device-id app-level — UUIDv7;
- `ADR-016`: §6 реализован в client-срезе 2 (очистка после push;
  предупреждение + backup-экспорт при остатке); nota про полное удаление
  per-account БД;
- `apps/client/README.md`: storage keys (`omp-userdata-<accountId>`,
  `omp.device.v1`), жизненный цикл engine на login/logout, logout flow;
- документация модуля `@omp/userdata` (каталог 04-Modules): новые API
  `awaitIdle`, `countOutbox`, `deleteUserDataDatabase`, internal
  `compareDecimalStrings` (не public API);
- Dashboard/Roadmap — только если статус фазы меняется по факту;
- CRLF-файлы ADR — минимальными вставками с байтовой верификацией (правило
  репо).

## 12. Порядок работ и проверка (для импл-плана после одобрения)

1. **WP1** (модуль без BigInt) → тесты модуля+транспорта зелёные;
2. **WP3** (additive API модуля) → тесты модуля зелёные;
3. **WP2** (device-id v7 + 409 surfacing) → тесты client зелёные;
4. **WP4** (userDataSync + App wiring) → тесты client зелёные;
5. **WP5** (Settings UI + i18n) → тесты client + паритет зелёные;
6. **WP6** (документация) → build + скан dist (BigInt = 0, warning = 0);
   полный прогон workspace (tests/typecheck/lint/build);
7. Отчёт владельцу: результат, файлы, проверки, ограничения, риски.

Уровень риска среза: **высокий** (утверждённый код модуля, additive public
API, очистка данных пользователя) → реализация ТОЛЬКО после явного одобрения
этого дизайна владельцем; каждый WP верифицируется до перехода к следующему.

## 13. Follow-ups (зафиксировать, не делать)

- pairing / перепривязка устройства (разрешение 409 device_account_conflict
  полноценным флоу);
- reconciliation-флоу ADR-020 §16 (UI + ре-кейинг);
- ручной sync UI и статус; WS `/v1/events` триггеры; playback/watchlist
  триггеры;
- abort/cancel в HttpPort + настоящий cancel раунда в SyncEngine;
- platform-native доставка backup-файла (Tauri download API, Android
  DownloadListener); общий export/backup UI (quota/eviction);
- apps/mobile wiring; `SetDeviceVerifyMinVersion` после деплоя клиента;
- ограничение общего времени финального push на logout.

## Approaches

- **A (выбрано владельцем 2026-12-22):** wiring существующих модулей в
  apps/client (композиционный корень `userDataSync.ts`), расширенный объём:
  регистрация-gate, ADR-016 §6 очистка/экспорт, drain-жизненный цикл,
  UUIDv7 device-id. Переиспользование, ноль дублирования, ноль новых
  зависимостей.
- **B (отклонено):** свой app-level sync-сервис, дублирующий engine/store —
  Repository-First.
- **C (отклонено):** in-memory store сейчас, IndexedDB позже — противоречит
  утверждённому follow-up и ADR-016.

### Разрешение UUIDv7/Chromium 53 (решение 5, вариант A выбран владельцем)

- **A (выбрано):** `@omp/userdata` без BigInt в production-коде (§3) —
  сохраняет UUIDv7 + baseline Chromium 53 + все целевые TV (webOS 4+/Tizen 4+),
  помогает mobile (Hermes). Затрагивает утверждённый модуль — behavior-
  preserving, 283 теста как safety net, guard-тест против регрессии.
- **B (отклонено):** поднять baseline клиента выше Chromium 53 — отказ от
  webOS 4.0/Tizen 4.0, противоречит матрице платформ и ADR-016.
- **C (отклонено):** отложить wiring движка (только device-id) — частичный
  срез, против выбранного объёма.
- **D (рассмотрено, отклонено):** BigInt-полифилл/build-трансформ — `74n`
  синтаксическая фича без глобального `BigInt`; надёжного полифилла нет.

## Открытые вопросы — закрыты владельцем 2026-12-23 (одобрение дизайна)

1. Доставка backup на TV/mobile: **overlay-fallback принят** (§6.3): desktop —
   `<a download>` + blob; tv/mobile — read-only overlay (при bundle > ~200 КБ —
   сводка); platform-native доставка — follow-up.
2. Удаление per-account БД при logout-clear: **принято удаление ЦЕЛИКОМ**
   (§5.3), включая device-local сторы (imageCache и т.п.).
3. Финальный push на logout: **best-effort без общего лимита времени принят**
   (§6.2, шаг 3); лимит общего времени — follow-up.
