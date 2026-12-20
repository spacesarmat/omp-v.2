# Клиентский контракт регистрации устройств + X-Client-Version — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Закрепить клиентский контракт ADR-030 фазы 3 уровня `modules/userdata`: wire-форма `POST /v1/devices/register` + прокидывание `X-Client-Version` через push-транспорт — с симуляцией и тестами (backend и приложения НЕ меняются).

**Architecture:** Аддитивные расширения модуля: новый интерфейс `DeviceApi` + wire-типы в `types.ts`, типизированная ошибка `DeviceRegistrationError` в `errors.ts`, опциональный второй параметр `SyncApi.push(req, opts?)` с прокидыванием через `pushPending`/`SyncEngine`, и реализация register-валидации в `SyncServerSim`. Существующие fake-реализации `SyncApi` остаются совместимыми (параметр опционален).

**Tech Stack:** TypeScript (ESM), vitest 4.1.12, fake-indexeddb 6.x; запуск из `modules/userdata` (`npm run typecheck`, `npm test`, `npm run build`).

**Spec:** `docs/superpowers/specs/2026-12-20-userdata-device-registration-contract-design.md` (утверждён владельцем 2026-12-20). Контракт сервера: `docs/knowledge/06-Backend/User Data and Sync.md`, строки 1051–1075 (register) и 451–470 (X-Client-Version).

## Global Constraints

- Baseline: **283 теста / 16 файлов, все зелёные** (зафиксирован 2026-12-20 до правок). После каждого задачи full suite должен быть зелёным; итоговый счётчик — в отчёте.
- Все изменения **аддитивны**: никаких правок существующих сигнатур помимо опционального 2-го параметра `SyncApi.push`; никаких удалений экспортов.
- Новых зависимостей нет; backend/спека 06-Backend/apps НЕ меняются (кроме Task 4: строка follow-up в ADR-030).
- Байт-безопасность (правило репо): перед правкой файла — `git ls-files --eol -- <file>` (зафиксировать конвенцию); после каждой записи — grep/read-верификация; UTF-8 без BOM; окончания строк не смешивать.
- Коммиты — conventional style, English, БЕЗ Co-Authored-By. **Явное разрешение владельца на commit требуется до первого коммита** (спросить один раз в начале исполнения; план покрывает 4 коммита). Push — ОТДЕЛЬНОЕ разрешение (в этом плане не выполняется).
- Исполнение из `modules/userdata`; долгие таймауты для test-команд.

## Review Focus

1. **Опциональный 2-й параметр `push` ломает существующие fake-реализации `SyncApi`** (~10 литеральных реализаций в 5 тестовых файлах) — ожидаемое поведение: все остаются компилируемыми без правок; пин: Task 2 step «full typecheck + full suite», 0 правок fake-файлов.
2. **Руны vs байты в лимитах name/platform** (кириллические имена устройств — норма для этого продукта): 100 кириллических символов ОК, 101 — отказ; пин: Task 3 sim-валидация (тесты с кириллицей).
3. **Legacy-форма push без версии** (старые клиенты; гейт на сервере выключен по умолчанию): без `clientVersion` транспортный вызов НЕ получает opts; пин: Task 2 тест `toBeUndefined`.
4. **Версия с `v`-префиксом молча выключает серверный гейт** (`APP_VERSION` в apps/client = `'v'+semver`; backend `parseVersion` требует босое `major.minor.patch`): модуль НЕ валидирует (fail-safe принцип сервера), но пин: Task 2 — босой semver проходит транспорт-вызов без изменений + doc-комментарий на `PushTransportOptions` + заметка в Review Focus для будущей задачи «HTTP-транспорт» (снимать `v` перед отправкой).
5. **Замещение sim-хелпера `registerDevice(id)` ломает существующий two-device hold-тест** (единственный call-site `pushQueue.test.ts:1531`): пин: Task 3 обновляет call-site (uuid вместо `'dev-B'`), full suite зелёный.

## Корректировки к дизайн-доку (зафиксированы при написании плана)

- **Sim-поле `lastPushClientVersion` НЕ добавляем** (YAGNI): прокидывание версии пинится записывающими fake'ами в самих тестах (Task 2), сим-состояние не нужно. Остальное — по дизайну.
- Test-размещение (детализация дизайна): register-контракт/валидация/409-429 → новый файл `src/sync/deviceRegistration.test.ts`; прокидывание версии → доп. describe в существующих `pushQueue.test.ts` и `engine.test.ts` (там готовые setup-помощники: `createFakeApi`/`enqueueProgress`, `setupStore`/`fresh`).

---

### Task 1: Контрактные типы register + `DeviceRegistrationError`

**Files:**
- Modify: `modules/userdata/src/types.ts` (секция после `SyncApi`, ~строка 242)
- Modify: `modules/userdata/src/errors.ts` (после `UserDataError`, конец файла)
- Test: `modules/userdata/src/sync/deviceRegistration.test.ts` (новый файл)

**Interfaces:**
- Consumes: —
- Produces (используются Task 3): `RegisterDeviceRequest { deviceId: string; name: string; platform: string }`; `RegisterDeviceResponse { status: 'registered'; deviceId: string }`; `interface DeviceApi { registerDevice(req: RegisterDeviceRequest): Promise<RegisterDeviceResponse> }`; `DeviceRegistrationCode` (union 8 wire-кодов); `class DeviceRegistrationError extends Error { readonly code: DeviceRegistrationCode }`. Экспорт через `index.ts` НЕ требуется (он уже делает `export * from './types.js'` и `'./errors.js'`).

- [ ] **Step 1: Write the failing test**

Создать `modules/userdata/src/sync/deviceRegistration.test.ts`:

```ts
/**
 * ADR-030 phase 3 client contract: POST /v1/devices/register wire shape
 * (spec 06-Backend, строки 1051-1075) + DeviceRegistrationError.
 */
import { describe, expect, it } from 'vitest';
import { DeviceRegistrationError, type DeviceRegistrationCode } from '../errors.js';
import type {
  DeviceApi,
  RegisterDeviceRequest,
  RegisterDeviceResponse,
} from '../types.js';

const UUID = '019b8f3a-1234-7abc-8def-0123456789ab';

describe('DeviceRegistrationError', () => {
  it('carries the wire code and behaves like an Error', () => {
    const err = new DeviceRegistrationError(
      'device_account_conflict',
      'uuid belongs to another account',
    );
    expect(err).toBeInstanceOf(Error);
    expect(err.name).toBe('DeviceRegistrationError');
    expect(err.code).toBe('device_account_conflict');
  });

  it('covers exactly the eight spec wire codes', () => {
    const codes: DeviceRegistrationCode[] = [
      'invalid_body', 'invalid_device_id', 'invalid_name', 'invalid_platform',
      'forbidden', 'device_account_conflict', 'body_too_large', 'rate_limited',
    ];
    expect(codes).toHaveLength(8);
  });
});

describe('register wire contract', () => {
  it('request carries exactly the three wire fields', () => {
    const req = { deviceId: UUID, name: 'Гостиная TV', platform: 'webos' }
      satisfies RegisterDeviceRequest;
    expect(Object.keys(req).sort()).toEqual(['deviceId', 'name', 'platform']);
  });

  it('a DeviceApi fake round-trips the 200 response shape', async () => {
    const api: DeviceApi = {
      async registerDevice(req: RegisterDeviceRequest): Promise<RegisterDeviceResponse> {
        return { status: 'registered', deviceId: req.deviceId };
      },
    };
    await expect(api.registerDevice({ deviceId: UUID, name: 'TV', platform: 'webos' }))
      .resolves.toEqual({ status: 'registered', deviceId: UUID });
  });
});
```

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/sync/deviceRegistration.test.ts` (workdir `modules/userdata`)
Expected: FAIL — `DeviceRegistrationError` не экспортируется из `../errors.js` (и типы не существуют).

- [ ] **Step 3: Implement типы в `types.ts`**

Вставить ПОСЛЕ блока `SyncApi` (после строки 242 `}`), новый раздел:

```ts
// ---------- /v1/devices/register wire contract (spec «Endpoint API», ADR-030 фаза 3) ----------

/** Request body of POST /v1/devices/register (spec: все три поля обязательны). */
export interface RegisterDeviceRequest {
  /** UUID устройства (генерируется createUuid7, ADR-030 D4.1); сервер отвергает не-UUID: 400 invalid_device_id. */
  deviceId: string;
  /** Отображаемое имя; лимит 1..100 РУН (сервер считает руны, не байты): 400 invalid_name. */
  name: string;
  /** Идентификатор платформы (напр. 'webos', 'tizen', 'android', 'ios', 'desktop'); 1..50 РУН: 400 invalid_platform. */
  platform: string;
}

/** Ответ 200 POST /v1/devices/register. */
export interface RegisterDeviceResponse {
  status: 'registered';
  deviceId: string;
}

/**
 * Транспорт регистрации устройств (POST /v1/devices/register; SESSION-ONLY:
 * device-token principal сервер отклоняет 403 forbidden). Раздельно от
 * SyncApi: регистрация не драйвится SyncEngine (движок не держит сессию),
 * и раздельность сохраняет совместимость существующих реализаций SyncApi.
 */
export interface DeviceApi {
  registerDevice(req: RegisterDeviceRequest): Promise<RegisterDeviceResponse>;
}
```

- [ ] **Step 4: Implement ошибку в `errors.ts`**

В конец файла (после `UserDataError`):

```ts
/**
 * Wire-коды POST /v1/devices/register (spec 06-Backend, ADR-030 фаза 3).
 * Транспорт маппит HTTP-статусы: 400 invalid_body / invalid_device_id /
 * invalid_name / invalid_platform; 403 forbidden; 409 device_account_conflict;
 * 413 body_too_large; 429 rate_limited.
 */
export type DeviceRegistrationCode =
  | 'invalid_body'
  | 'invalid_device_id'
  | 'invalid_name'
  | 'invalid_platform'
  | 'forbidden'
  | 'device_account_conflict'
  | 'body_too_large'
  | 'rate_limited';

/** Типизированный отказ registerDevice (wire-коды; сообщение без пользовательских данных). */
export class DeviceRegistrationError extends Error {
  readonly code: DeviceRegistrationCode;

  constructor(code: DeviceRegistrationCode, message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'DeviceRegistrationError';
    this.code = code;
  }
}
```

- [ ] **Step 5: Run tests + typecheck**

Run: `npx vitest run src/sync/deviceRegistration.test.ts` → Expected: PASS (4 теста).
Run: `npm run typecheck` → Expected: чисто.
Run: `npm test` → Expected: 287 passed (283 baseline + 4), 17 файлов.

- [ ] **Step 6: Байт-верификация + commit**

`git ls-files --eol -- modules/userdata/src/types.ts modules/userdata/src/errors.ts` (конвенция не смешана); grep-верификация вставок (`DeviceApi`, `DeviceRegistrationError`).

```bash
git add modules/userdata/src/types.ts modules/userdata/src/errors.ts modules/userdata/src/sync/deviceRegistration.test.ts
git commit -m "feat(userdata): add device registration contract types and DeviceRegistrationError"
```

---

### Task 2: Контракт заголовка версии — `PushTransportOptions` + прокидывание

**Files:**
- Modify: `modules/userdata/src/types.ts` (блок `SyncApi`, строки 237–242)
- Modify: `modules/userdata/src/sync/pushQueue.ts` (`PushQueueOptions` строки 71–83; вызов `api.push` строка 472)
- Modify: `modules/userdata/src/sync/engine.ts` (`SyncEngineOptions` строки 52–77; поле + конструктор строки 99–127; вызов `pushPending` строки 192–200)
- Test: `modules/userdata/src/sync/pushQueue.test.ts` (новый describe), `modules/userdata/src/sync/engine.test.ts` (новый describe)

**Interfaces:**
- Consumes: — (независим от Task 1)
- Produces: `PushTransportOptions { clientVersion?: string }`; `SyncApi.push(req: PushRequest, opts?: PushTransportOptions): Promise<PushResponse>`; `PushQueueOptions.clientVersion?: string`; `SyncEngineOptions.clientVersion?: string`.

- [ ] **Step 1: Write the failing tests**

В `pushQueue.test.ts` добавить describe (использовать существующие `createFakeApi`/`enqueueProgress`/`store`/`nowFn` — паттерн файла; fake расширить записью opts: поле `pushOptsCalls: Array<PushTransportOptions | undefined>`, запись в `push`):

```ts
describe('X-Client-Version transport contract (ADR-030 phase 3)', () => {
  it('pushPending forwards clientVersion to api.push as transport options', async () => {
    // setup как в существующих тестах: store + enqueueProgress()
    await pushPending({ store, api, deviceId: 'dev-1', now: nowFn, clientVersion: '1.2.3' });
    expect(api.pushOptsCalls.at(-1)).toEqual({ clientVersion: '1.2.3' });
  });

  it('legacy shape: no clientVersion -> api.push receives NO transport options', async () => {
    await pushPending({ store, api, deviceId: 'dev-1', now: nowFn });
    expect(api.pushOptsCalls.at(-1)).toBeUndefined();
  });

  it('pins the wire format: bare three-part semver passes through unchanged', async () => {
    await pushPending({ store, api, deviceId: 'dev-1', now: nowFn, clientVersion: '10.20.30' });
    expect(api.pushOptsCalls.at(-1)?.clientVersion).toMatch(/^\d+\.\d+\.\d+$/);
  });
});
```

ВАЖНО: в батч должен попадать ≥1 op (иначе `pushPending` делает ранний выход на пустом батче — `pushQueue.ts:455`); использовать готовый `enqueueProgress()` из файла.

В `engine.test.ts` добавить describe (записывающий fake поверх `server`, хелперы `fresh()`/`createEngine()` уже есть; в импорт из `'../types.js'` добавить `type PushTransportOptions`):

```ts
describe('SyncEngine clientVersion pass-through (ADR-030 phase 3)', () => {
  it('forwards the engine clientVersion to the push transport', async () => {
    await fresh();
    let seen: PushTransportOptions | undefined;
    const api: SyncApi = {
      push: (req, opts) => { seen = opts; return server.push(req); },
      pull: (cursor, limit, generation) => server.pull(cursor, limit, generation),
      bootstrap: () => server.bootstrap(),
    };
    await store.enqueue({ entity: 'watchlist', entityKey: 'k', fields: watchlistRow('p1', 1, 1) });
    const engine = new SyncEngine(store, api, { deviceId: 'dev-a', clientVersion: '2.0.0', now: () => now });
    await engine.syncOnce('manual');
    expect(seen).toEqual({ clientVersion: '2.0.0' });
  });

  it('legacy engine (no clientVersion): transport receives no options', async () => {
    // тот же паттерн без clientVersion; expect(seen).toBeUndefined()
  });
});
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/sync/pushQueue.test.ts src/sync/engine.test.ts`
Expected: FAIL — `clientVersion` нет в `PushQueueOptions`/`SyncEngineOptions` (typecheck-ошибка в тестах), opts не прокидываются.

- [ ] **Step 3: Implement в `types.ts`**

Перед `SyncApi` добавить:

```ts
/** Транспортные параметры ОДНОГО push-вызова (заголовок X-Client-Version; spec 06-Backend, ADR-030 фаза 3). */
export interface PushTransportOptions {
  /**
   * Заявленная версия приложения; транспорт отправляет её заголовком
   * X-Client-Version. Формат: босой `major.minor.patch` (БЕЗ префикса 'v';
   * backend parseVersion требует ровно три непустых числовые части -
   * невалидное значение fail-safe деактивирует серверный гейт верификации
   * устройств). Отсутствует = legacy-форма клиента (заголовок не шлётся).
   */
  clientVersion?: string;
}
```

Изменить сигнатуру `SyncApi.push`:

```ts
push(req: PushRequest, opts?: PushTransportOptions): Promise<PushResponse>;
```

- [ ] **Step 4: Implement в `pushQueue.ts`**

В `PushQueueOptions` добавить поле:

```ts
  /** Заявленная версия приложения -> транспортный opts push-вызова (X-Client-Version); undefined = legacy. */
  clientVersion?: string;
```

Заменить строку 472:

```ts
    response = await api.push(
      { deviceId, cursor, generation, ops },
      options.clientVersion !== undefined ? { clientVersion: options.clientVersion } : undefined,
    );
```

- [ ] **Step 5: Implement в `engine.ts`**

В `SyncEngineOptions` добавить поле (doc: «App version forwarded to every push as X-Client-Version (ADR-030 phase 3); bare major.minor.patch; undefined = legacy»). В классе: поле `#clientVersion: string | undefined;`, присваивание в конструкторе `this.#clientVersion = opts.clientVersion;`, и в вызове `pushPending` (строка ~192) добавить `clientVersion: this.#clientVersion,`.

- [ ] **Step 6: Run tests + typecheck + full suite**

Run: `npx vitest run src/sync/pushQueue.test.ts src/sync/engine.test.ts` → Expected: PASS.
Run: `npm run typecheck` → Expected: чисто; **ни один существующий fake-файл НЕ правился** (Review Focus #1).
Run: `npm test` → Expected: все зелёные (baseline + 5 новых).

- [ ] **Step 7: Байт-верификация + commit**

grep-верификация (`PushTransportOptions`, `clientVersion` в трёх файлах); `git ls-files --eol` для изменённых файлов.

```bash
git add modules/userdata/src/types.ts modules/userdata/src/sync/pushQueue.ts modules/userdata/src/sync/engine.ts modules/userdata/src/sync/pushQueue.test.ts modules/userdata/src/sync/engine.test.ts
git commit -m "feat(userdata): forward X-Client-Version through the push transport contract"
```

---

### Task 3: `SyncServerSim` реализует `DeviceApi` + two-device поток через контракт

**Files:**
- Modify: `modules/userdata/src/sync/simServer.testutil.ts` (class declaration строка 130; `registerDevice` строки 143–146; header-комментарий «Not simulated» строки 56–61)
- Modify: `modules/userdata/src/sync/pushQueue.test.ts` (call-site строка 1531 + deviceId в этом тесте)
- Test: `modules/userdata/src/sync/deviceRegistration.test.ts` (расширение: sim-валидация + контрактный поток + 409/429 через fake)

**Interfaces:**
- Consumes (Task 1): `RegisterDeviceRequest`, `RegisterDeviceResponse`, `DeviceApi`, `DeviceRegistrationError`, `DeviceRegistrationCode`.
- Produces: `SyncServerSim implements SyncApi, DeviceApi`; метод `registerDevice(req: RegisterDeviceRequest): Promise<RegisterDeviceResponse>` (валидирует + регистрирует в гейте + пишет в `registrations`); поле `readonly registrations: RegisterDeviceRequest[]`.

- [ ] **Step 1: Write the failing tests**

Расширить `deviceRegistration.test.ts`. Новые импорты к уже имеющимся (Task 1):
в строке vitest добавить `beforeEach` (`import { beforeEach, describe, expect, it } from 'vitest';`),
а также `import { IDBFactory } from 'fake-indexeddb';`, `import { UserDataStore } from '../store.js';`,
`import { pushPending } from './pushQueue.js';`, `import { SyncServerSim } from './simServer.testutil.js';`.
Setup store — лёгкий паттерн из `engine.test.ts:42-50` (`new UserDataStore({ factory: new IDBFactory(), now: () => now, randomId: () => `op-${(idCounter += 1)}` })` + `init('acc1')`); для push-потока — enqueue profile-creation op (без epoch — creation-op его не требует), паттерн `pushQueue.test.ts:1513-1524`.

```ts
const REG = { deviceId: UUID, name: 'Гостиная TV', platform: 'webos' };

describe('SyncServerSim registerDevice validation', () => {
  let sim: SyncServerSim;
  beforeEach(() => { sim = new SyncServerSim({ rejectUnknownDevice: true }); });

  it('rejects a non-UUID deviceId with invalid_device_id', async () => {
    await expect(sim.registerDevice({ ...REG, deviceId: 'not-a-uuid' }))
      .rejects.toMatchObject({ name: 'DeviceRegistrationError', code: 'invalid_device_id' });
  });

  it('rejects an empty or 101-rune name with invalid_name; accepts 100 Cyrillic runes', async () => {
    await expect(sim.registerDevice({ ...REG, name: '' }))
      .rejects.toMatchObject({ code: 'invalid_name' });
    await expect(sim.registerDevice({ ...REG, name: 'я'.repeat(100) }))
      .resolves.toEqual({ status: 'registered', deviceId: UUID });
    await expect(sim.registerDevice({ ...REG, name: 'я'.repeat(101) }))
      .rejects.toMatchObject({ code: 'invalid_name' });
  });

  it('rejects an empty or 51-rune platform with invalid_platform', async () => {
    await expect(sim.registerDevice({ ...REG, platform: '' }))
      .rejects.toMatchObject({ code: 'invalid_platform' });
    await expect(sim.registerDevice({ ...REG, platform: 'п'.repeat(51) }))
      .rejects.toMatchObject({ code: 'invalid_platform' });
  });

  it('records the registration and returns the 200 shape', async () => {
    await sim.registerDevice(REG);
    expect(sim.registrations).toEqual([REG]);
    expect(sim.registeredDevices.has(UUID)).toBe(true);
  });
});

describe('two-device flow through the register contract', () => {
  it('gated push -> DEVICE_UNKNOWN hold -> registerDevice -> releaseDeviceHold -> applied', async () => {
    const now = 1000;
    let idCounter = 0;
    const store = new UserDataStore({
      factory: new IDBFactory(), now: () => now, randomId: () => `op-${(idCounter += 1)}`,
    });
    await store.init('acc1');
    await store.enqueue({
      entity: 'profile', entityKey: 'p1',
      fields: { profileId: 'p1', kind: 'adult', name: 'P1', familyVisible: true, deleted: false, createdAt: 1 },
    });
    const sim = new SyncServerSim({ rejectUnknownDevice: true });
    const held = await pushPending({ store, api: sim, deviceId: UUID, now: () => now });
    expect(held.held).toEqual([{ opId: 'op-1', hold: 'deviceUnknown' }]);
    await sim.registerDevice({ deviceId: UUID, name: 'Device B', platform: 'test' });
    await store.releaseDeviceHold('op-1');
    const done = await pushPending({ store, api: sim, deviceId: UUID, now: () => now });
    expect(done.applied).toEqual(['op-1']);
  });
});

describe('wire-code surfacing (fake DeviceApi)', () => {
  it('device_account_conflict reaches the caller as a typed error', async () => {
    const api: DeviceApi = {
      registerDevice: async () => {
        throw new DeviceRegistrationError('device_account_conflict', 'uuid belongs to another account');
      },
    };
    await expect(api.registerDevice(REG))
      .rejects.toMatchObject({ code: 'device_account_conflict' });
  });

  it('rate_limited reaches the caller as a typed error', async () => {
    const api: DeviceApi = {
      registerDevice: async () => {
        throw new DeviceRegistrationError('rate_limited', 'too many registrations');
      },
    };
    await expect(api.registerDevice(REG))
      .rejects.toMatchObject({ code: 'rate_limited' });
  });
});
```

Обновить существующий тест `pushQueue.test.ts:1512` («two-device sim...»): `deviceId: 'dev-B'` → uuid-константа (2 места: pushPending x2), `sim.registerDevice('dev-B')` → `await sim.registerDevice({ deviceId: <uuid>, name: 'Device B', platform: 'test' })`.

- [ ] **Step 2: Run tests to verify they fail**

Run: `npx vitest run src/sync/deviceRegistration.test.ts src/sync/pushQueue.test.ts`
Expected: FAIL — у sim нет контрактного `registerDevice(req)` (существует старый `registerDevice(id: string)`), `registrations` нет.

- [ ] **Step 3: Implement в `simServer.testutil.ts`**

- Class declaration: `export class SyncServerSim implements SyncApi, DeviceApi` (+ импорт типов из `../types.js`: `DeviceApi`, `RegisterDeviceRequest`, `RegisterDeviceResponse`; `DeviceRegistrationError` из `../errors.js`).
- Удалить старый `registerDevice(id: string)` (строки 143–146); добавить:

```ts
  /** Записи успешных register-вызовов (для ассертов wire-формы). */
  readonly registrations: RegisterDeviceRequest[] = [];

  /** POST /v1/devices/register simulation (spec 06-Backend 1051-1075):
   * форма-валидация (uuid + руны), затем гейт-регистрация. Аккаунты/409/
   * rate limits НЕ симулируются (см. «Not simulated»). */
  async registerDevice(req: RegisterDeviceRequest): Promise<RegisterDeviceResponse> {
    if (!/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/.test(req.deviceId)) {
      throw new DeviceRegistrationError('invalid_device_id', 'deviceId is not a UUID');
    }
    const nameRunes = [...req.name].length;
    if (nameRunes < 1 || nameRunes > 100) {
      throw new DeviceRegistrationError('invalid_name', `name must be 1..100 runes (got ${nameRunes})`);
    }
    const platformRunes = [...req.platform].length;
    if (platformRunes < 1 || platformRunes > 50) {
      throw new DeviceRegistrationError('invalid_platform', `platform must be 1..50 runes (got ${platformRunes})`);
    }
    this.registeredDevices.add(req.deviceId);
    this.registrations.push({ ...req });
    return { status: 'registered', deviceId: req.deviceId };
  }
```

- Header-комментарий: в список «Not simulated» (строки 56–61) добавить `device accounts / 409 device_account_conflict, register rate limits, HTTP status codes (pinned by fake DeviceApi tests)`.
- `pushQueue.test.ts`: обновить call-site (Step 1).

- [ ] **Step 4: Run tests + full suite**

Run: `npx vitest run src/sync/deviceRegistration.test.ts src/sync/pushQueue.test.ts` → Expected: PASS.
Run: `npm run typecheck` → чисто.
Run: `npm test` → Expected: все зелёные (baseline + 4 + 5 + новые sim-тесты; счётчик в отчёте).

- [ ] **Step 5: Байт-верификация + commit**

grep (`registrations`, `invalid_device_id`); eol-конвенция.

```bash
git add modules/userdata/src/sync/simServer.testutil.ts modules/userdata/src/sync/pushQueue.test.ts modules/userdata/src/sync/deviceRegistration.test.ts
git commit -m "feat(userdata): simulate device registration in the sync server sim"
```

---

### Task 4: Документация (ADR-030 follow-up + статусы доков)

**Files:**
- Modify: `docs/knowledge/11-ADR/ADR-030 Offline-First Identity Model.md` (строка follow-up «app-wiring», ~101–105)
- Modify: `docs/superpowers/specs/2026-12-20-userdata-device-registration-contract-design.md` (статус: утверждён + реализован)
- Modify: `.opencode/coordination/board/state.md` (history-запись; локально, НЕ коммитить — gitignored)

**Interfaces:**
- Consumes: факт выполнения Task 1–3 (счётчики тестов, хеши коммитов).

- [ ] **Step 1: Обновить строку follow-up в ADR-030**

Заменить формулировку «app-wiring (клиенты вызывают register и шлют `X-Client-Version`)» на: «app-wiring (частично выполнено 2026-12-20: клиентский Контракт уровня модуля — DeviceApi/RegisterDeviceRequest + прокидывание clientVersion через push-транспорт, тесты пинят wire-форму; следующий шаг — HTTP-транспорт/слой сессий, после чего transport шлёт босой `major.minor.patch` БЕЗ 'v'-префикса APP_VERSION)».

- [ ] **Step 2: Статусы доков**

В дизайн-доке: «Статус: предложен» → «утверждён владельцем 2026-12-20; реализован (коммиты Task 1–3)». Board state.md: history-запись «2026-12-20: app-wiring module-level contract COMPLETE (4 коммита, тесты N→M)».

- [ ] **Step 3: Финальная верификация**

`npm run typecheck` + `npm test` + `npm run build` из `modules/userdata` — всё зелёное; итоговые счётчики тестов.

- [ ] **Step 4: Commit**

```bash
git add "docs/knowledge/11-ADR/ADR-030 Offline-First Identity Model.md" docs/superpowers/specs/2026-12-20-userdata-device-registration-contract-design.md docs/superpowers/plans/2026-12-20-userdata-device-registration-contract-plan.md
git commit -m "docs(adr030): record client registration contract and app-wiring progress"
```

---

## Post-plan (вне этого плана)

- Push — ОТДЕЛЬНОЕ разрешение владельца (owner-rule).
- Future follow-ups (не здесь): HTTP-транспорт (fetch-клиент к `/v1/*` + сессии; снимает `v`-префикс версии), production session issuance, app call-site register.