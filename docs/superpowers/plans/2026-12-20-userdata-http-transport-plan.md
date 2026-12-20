# HTTP-транспорт user data (`modules/userdata-transport`) — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Новый пакет `@omp/userdata-transport` — HTTP-клиент к backend `/v1/sync/*` + `/v1/devices/register`, реализующий контракты `SyncApi`/`DeviceApi` пакета `@omp/userdata` поверх внедрённого порта `HttpPort`, с XHR-адаптером для Chromium 53, типизированным маппингом ошибок и `X-Client-Version` (push-only, bare semver).

**Architecture:** Аддитивный новый пакет (существующие пакеты НЕ меняются): типизированный порт-интерфейс (инъекция по прецеденту TMDB `TmdbTransport`), фабрика клиента `createUserDataTransport()` (4 эндпоинта, авторизация fail-fast, валидация форм ответов, делегирование мапперам ошибок), XHR-адаптер `createXhrPort()` (Chromium 53: без fetch/async-await). Ошибки: 409 `FULL_RESYNC_REQUIRED` → `UserDataError` модуля (ловится `isFullResyncRequired` движком); register-коды → транспорт-side наследник `DeviceRegistrationTransportError` с типизированными `status`/`retryAfterSeconds` (не через `cause` — он no-op на Chromium 53).

**Tech Stack:** TypeScript (ESM, ES2022 target, NodeNext), vitest 4.1.12 (резолвится из корня workspace), `@omp/userdata: workspace:*` — единственная зависимость; ноль внешних зависимостей. Запуск из `modules/userdata-transport` (`npm run typecheck`, `npm test`, `npm run build`).

**Spec:** `docs/superpowers/specs/2026-12-20-userdata-http-transport-design.md` (утверждён владельцем 2026-12-20; NO_TOKEN fail-fast — решение владельца). Wire-источник истины: `backend/internal/userdata/handler.go` (тело ошибки `{"error": "<CODE>"}` :599; 409 `FULL_RESYNC_REQUIRED` :1116/:1187; `Retry-After` целые секунды :637/:692/:749/:800/:859; register-коды :966+), спека `docs/knowledge/06-Backend/User Data and Sync.md` (контракт sync :399–530, X-Client-Version :451–470, register :1051–1075).

## Global Constraints

- Baseline: `modules/userdata` — **299 тестов / 17 файлов, все зелёные** (зафиксировано 2026-12-20). Пакет `modules/userdata` НЕ меняется вообще (ноль правок). После каждого Task full suite нового пакета зелёный; итоговые счётчики — в отчёте.
- **Ноль новых внешних зависимостей**: `dependencies` = только `@omp/userdata: workspace:*`; `devDependencies` отсутствует (vitest/typescript резолвятся из корня workspace; `npm test`/`npm run typecheck`/`npm run build` из каталога пакета работают через ancestor `node_modules/.bin`).
- **Chromium 53 baseline** (Tizen 4+/webOS 4+; прецедент `apps/client/src/tmdb/client.ts:2` «no fetch(), no async/await»): в исходниках пакета запрещены `fetch`, `async/await`, `Error.cause` как носитель данных (cause — только отладка, на Chromium 53 no-op, shipped ~Chrome 93). Только `.then/.catch`. Данные для вызывающей стороны — в типизированных полях ошибок.
- Импорты: относительные — с суффиксом `.js` (NodeNext); типы — через `import type` (verbatimModuleSyntax); `noUncheckedIndexedAccess` включён (индексация массивов/рекордов — с guard).
- Байт-безопасность (правило репо): все новые файлы — **CRLF, UTF-8 без BOM**; после каждой записи — проверка (`pwsh -File crlf-normalize.ps1` из temp-сессии или эквивалент) и grep/read-верификация; окончания строк не смешивать.
- Коммиты — conventional style, English, БЕЗ Co-Authored-By. **Явное разрешение владельца на commit требуется до первого коммита** (спросить один раз в начале исполнения; план покрывает 4 коммита). Push — ОТДЕЛЬНОЕ разрешение (в этом плане не выполняется).
- После создания `package.json` (Task 1) — один раз `pnpm install` в корне (workspace-link) + `pnpm --filter @omp/userdata build` (кросс-пакетный импорт резолвится через `dist`; `pnpm -r build` в CI соблюдает топологический порядок).
- Не добавлять зависимости, сервисы, app call-sites, login-контракт, consent/state/devices-эндпоинты, WS, retry-политику — всё это ВНЕ scope (дизайн §1).

## Review Focus

1. **409 `FULL_RESYNC_REQUIRED` с транспорта обязан приходить как `UserDataError('FULL_RESYNC_REQUIRED')`** — движок ловит его через `isFullResyncRequired` (pull.ts:95) и pushQueue.ts:478; любой другой тип = бесконечный push без resync (outbox залипает, данные не синхронизируются). Пин: Task 1 (маппер: push и pull), Task 2 (клиент: 409 на push И на pull).
2. **Формат `X-Client-Version`**: `v`-префикс или невалидное значение молча деактивируют серверный гейт верификации устройств (dark launch, спека :451–470, backend parseVersion требует босой `major.minor.patch`) — защита от клонирования устройств тихо выключается. Пин: Task 2 (матрица версий: strip `v`/`V`, невалидное → заголовка нет, push-only).
3. **NO_TOKEN fail-fast** (решение владельца 2026-12-20): запрос без токена НЕ должен доходить до порта (без round-trip'а и 401-шума). Пин: Task 2 (тест «порт не вызван»).
4. **`retryAfterSeconds` для register-429 должен быть программно читаем** — через `cause` он теряется на Chromium 53; вызывающая сторона (будущий session-layer) honour'ит backoff по полю. Пин: Task 1 (поля наследника), Task 2 (клиент прокидывает).
5. **Нормализация заголовков ответа XHR** (lower-case ключи, разбор `K: V\r\n`): потеря/искажение `Retry-After` → у клиента нет данных backoff; регистр-зависимый доступ сломается на WebView. Пин: Task 3 (фейковый XHR: разбор, lower-case, дубликаты).

## Корректировки к дизайн-доку (зафиксированы при написании плана)

- **Фабрика XHR**: дизайн §7 говорил о «внутренней фабрике `createXhr(factory?)`»; план реализует ту же инъектируемость публичной опцией `factory?: () => XMLHttpRequest` в `XhrPortOptions` (меньше поверхность API; тесты подсовывают фейковый XHR через `createXhrPort({ factory })`).
- **Пустая строка `clientVersion`**: явное значение push-вызова (`!== undefined`, семантика движка pushQueue.ts:476) имеет приоритет над дефолтом фабрики; `''` после strip не проходит regex → заголовка нет (дефолт фабрики НЕ подставляется). Пинится тестом.
- Остальное — по дизайну (включая `hasMore` в валидации формы pull и снятие `v`-префикса в транспорте).

---

### Task 1: Каркас пакета + порт `HttpPort` + ошибки и мапперы

**Files:**
- Create: `modules/userdata-transport/package.json`
- Create: `modules/userdata-transport/tsconfig.json`
- Create: `modules/userdata-transport/src/port.ts`
- Create: `modules/userdata-transport/src/errors.ts`
- Create: `modules/userdata-transport/src/index.ts`
- Test: `modules/userdata-transport/src/errors.test.ts`

**Interfaces:**
- Consumes: `UserDataError`, `DeviceRegistrationError`, `type DeviceRegistrationCode` из `@omp/userdata` (runtime-импорты первых двух — для `throw`/`instanceof`).
- Produces (используются Task 2):
  - `port.ts`: `HttpPortRequest { method: 'GET' | 'POST'; path: string; body?: unknown; headers?: Record<string, string> }`; `HttpPortResponse { status: number; bodyText: string; headers: Record<string, string> }`; `HttpPort { request(req: HttpPortRequest): Promise<HttpPortResponse> }`.
  - `errors.ts`: `type TransportErrorCode = 'NETWORK_ERROR' | 'BAD_RESPONSE' | 'NO_TOKEN' | 'HTTP'`; `interface UserDataTransportErrorInit { cause?: unknown; status?: number; wireCode?: string; retryAfterSeconds?: number }`; `class UserDataTransportError extends Error { code; status?; wireCode?; retryAfterSeconds?; constructor(code, message, init?) }`; `class DeviceRegistrationTransportError extends DeviceRegistrationError { status?; retryAfterSeconds?; constructor(code: DeviceRegistrationCode, message, init?: { cause?: unknown; status?: number; retryAfterSeconds?: number }) }` (set `name = 'DeviceRegistrationTransportError'`); `parseWireErrorCode(bodyText: string): string | undefined`; `parseRetryAfterSeconds(headers: Record<string, string>): number | undefined`; `mapSyncResponseError(res: HttpPortResponse): Error`; `mapRegisterResponseError(res: HttpPortResponse): Error`.
  - `index.ts`: `export * from './port.js'; export * from './errors.js';`

- [ ] **Step 1: Каркас пакета + link**

Создать `package.json` (образец `modules/torrserver`/`modules/userdata`):

```json
{
  "name": "@omp/userdata-transport",
  "version": "0.1.0",
  "private": true,
  "type": "module",
  "main": "./dist/index.js",
  "types": "./dist/index.d.ts",
  "exports": {
    ".": {
      "types": "./dist/index.d.ts",
      "default": "./dist/index.js"
    }
  },
  "files": [
    "dist"
  ],
  "scripts": {
    "build": "tsc -p tsconfig.json",
    "typecheck": "tsc --noEmit -p tsconfig.json",
    "test": "vitest run"
  },
  "dependencies": {
    "@omp/userdata": "workspace:*"
  }
}
```

Создать `tsconfig.json` (образец userdata, плюс DOM-lib для XHR-типов Task 3):

```json
{
  "extends": "../../tsconfig.base.json",
  "compilerOptions": {
    "outDir": "dist",
    "rootDir": "src",
    "lib": ["ES2022", "DOM"]
  },
  "include": ["src/**/*"],
  "exclude": ["src/**/*.test.ts", "src/**/*.testutil.ts"]
}
```

Создать `src/port.ts` (типы из Interfaces; только типы, без runtime-кода) и `src/index.ts` (пока только `export * from './port.js';`).
Конвертировать оба файла в CRLF (без BOM).

Затем из корня репо:
- `pnpm install` (workspace-link пакета);
- `pnpm --filter @omp/userdata build` (dist для кросс-пакетного импорта);
- проверка link: существует `modules/userdata-transport/node_modules/@omp/userdata`.

Из `modules/userdata-transport`: `npm run typecheck` — ожидаем PASS (port.ts — только типы).

- [ ] **Step 2: Write the failing test**

Создать `modules/userdata-transport/src/errors.test.ts` (CRLF). representative-тесты (полный код); остальные — поименованы с assertions ниже:

```ts
/**
 * Transport error contract (design §5): wire-body parsing, Retry-After
 * parsing, 409 FULL_RESYNC_REQUIRED -> UserDataError, register 8 codes ->
 * DeviceRegistrationTransportError (typed status/retryAfterSeconds — NOT
 * cause: cause is a no-op on Chromium 53).
 */
import { describe, expect, it } from 'vitest';
import { UserDataError } from '@omp/userdata';
import {
  DeviceRegistrationTransportError,
  UserDataTransportError,
  mapRegisterResponseError,
  mapSyncResponseError,
  parseRetryAfterSeconds,
  parseWireErrorCode,
} from './errors.js';
import type { HttpPortResponse } from './port.js';

function res(status: number, bodyText: string, headers: Record<string, string> = {}): HttpPortResponse {
  return { status, bodyText, headers };
}

describe('parseWireErrorCode', () => {
  it('extracts the error code from the wire body', () => {
    expect(parseWireErrorCode('{"error":"rate_limited"}')).toBe('rate_limited');
  });
  it('returns undefined for non-JSON / missing / non-string error field', () => {
    expect(parseWireErrorCode('not json')).toBeUndefined();
    expect(parseWireErrorCode('{"other":1}')).toBeUndefined();
    expect(parseWireErrorCode('{"error":42}')).toBeUndefined();
    expect(parseWireErrorCode('')).toBeUndefined();
  });
});

describe('parseRetryAfterSeconds', () => {
  it('parses integer seconds', () => {
    expect(parseRetryAfterSeconds({ 'retry-after': '30' })).toBe(30);
  });
  it('returns undefined for missing / non-integer values', () => {
    expect(parseRetryAfterSeconds({})).toBeUndefined();
    expect(parseRetryAfterSeconds({ 'retry-after': '1.5' })).toBeUndefined();
    expect(parseRetryAfterSeconds({ 'retry-after': 'soon' })).toBeUndefined();
  });
});

describe('mapSyncResponseError', () => {
  it('maps 409 FULL_RESYNC_REQUIRED to UserDataError (engine resync signal)', () => {
    const err = mapSyncResponseError(res(409, '{"error":"FULL_RESYNC_REQUIRED"}'));
    expect(err).toBeInstanceOf(UserDataError);
    expect((err as UserDataError).code).toBe('FULL_RESYNC_REQUIRED');
    expect(err).not.toBeInstanceOf(UserDataTransportError);
  });
  it('maps 429 to HTTP error with status, wireCode and retryAfterSeconds', () => {
    const err = mapSyncResponseError(
      res(429, '{"error":"rate_limited"}', { 'retry-after': '7' }),
    ) as UserDataTransportError;
    expect(err).toBeInstanceOf(UserDataTransportError);
    expect(err.code).toBe('HTTP');
    expect(err.status).toBe(429);
    expect(err.wireCode).toBe('rate_limited');
    expect(err.retryAfterSeconds).toBe(7);
  });
  it('maps other statuses to HTTP error without retryAfterSeconds', () => {
    const err = mapSyncResponseError(res(401, '{"error":"unauthorized"}')) as UserDataTransportError;
    expect(err.code).toBe('HTTP');
    expect(err.status).toBe(401);
    expect(err.wireCode).toBe('unauthorized');
    expect(err.retryAfterSeconds).toBeUndefined();
  });
});

describe('mapRegisterResponseError', () => {
  it('maps each of the eight wire codes to DeviceRegistrationTransportError', () => {
    const codes = [
      'invalid_body', 'invalid_device_id', 'invalid_name', 'invalid_platform',
      'forbidden', 'device_account_conflict', 'body_too_large', 'rate_limited',
    ] as const;
    for (const code of codes) {
      const err = mapRegisterResponseError(res(400, JSON.stringify({ error: code })));
      expect(err).toBeInstanceOf(DeviceRegistrationTransportError);
      expect(err).toBeInstanceOf(Error);
      expect(err.code).toBe(code);
      expect(err.name).toBe('DeviceRegistrationTransportError');
    }
  });
  it('carries status and retryAfterSeconds as typed fields (429)', () => {
    const err = mapRegisterResponseError(
      res(429, '{"error":"rate_limited"}', { 'retry-after': '12' }),
    ) as DeviceRegistrationTransportError;
    expect(err.status).toBe(429);
    expect(err.retryAfterSeconds).toBe(12);
  });
  it('maps unknown wire codes and unparsable bodies to HTTP error', () => {
    const unknown = mapRegisterResponseError(res(418, '{"error":"teapot"}'));
    expect(unknown).toBeInstanceOf(UserDataTransportError);
    expect((unknown as UserDataTransportError).wireCode).toBe('teapot');
    const garbage = mapRegisterResponseError(res(500, '<html>'));
    expect(garbage).toBeInstanceOf(UserDataTransportError);
    expect((garbage as UserDataTransportError).wireCode).toBeUndefined();
  });
});
```

Дополнительные тесты (имя + assertions), дописать в соответствующие describe:
- `mapSyncResponseError`: 409 с другим кодом (`{"error":"device_account_conflict"}`) → НЕ UserDataError, а UserDataTransportError('HTTP') (FULL_RESYNC_REQUIRED — единственный resync-сигнал; остальные 409 не глотать).
- `mapRegisterResponseError`: 403 `forbidden` (device-token principal) → наследник с `status === 403`.

- [ ] **Step 3: Run test to verify it fails**

Run (из `modules/userdata-transport`): `npx vitest run src/errors.test.ts`
Expected: FAIL — `Failed to load url ./errors.js` / модуль не найден (errors.ts ещё не существует).

- [ ] **Step 4: Implement `errors.ts` + expand `index.ts`**

Реализовать `src/errors.ts` по сигнатурам из Interfaces:
- `REGISTER_WIRE_CODES` — приватный `ReadonlySet<string>` из 8 кодов (дословно из `DeviceRegistrationCode` в errors.ts модуля);
- `parseWireErrorCode`: `JSON.parse` в try/catch; объект; `typeof error === 'string' && error !== ''` → значение; иначе undefined;
- `parseRetryAfterSeconds`: значение заголовка `retry-after` (lower-case), `/^\d+$/` → `Number`, иначе undefined;
- `mapSyncResponseError(res)`: `parseWireErrorCode(res.bodyText) === 'FULL_RESYNC_REQUIRED' && res.status === 409` → `new UserDataError('FULL_RESYNC_REQUIRED', 'server demanded full resync')` (сообщение без пользовательских данных); иначе `new UserDataTransportError('HTTP', ...)` c `status`, `wireCode` (если есть), `retryAfterSeconds` (если есть);
- `mapRegisterResponseError(res)`: wireCode в `REGISTER_WIRE_CODES` → `new DeviceRegistrationTransportError(code, message, { status, retryAfterSeconds })`; иначе `UserDataTransportError('HTTP', ...)`;
- `UserDataTransportError`/`DeviceRegistrationTransportError`: конструкторы кладут init-поля в readonly-свойства; `cause` прокидывать в `super(message, { cause })` ТОЛЬКО если задан (на Chromium 53 no-op — данные нести в полях);
- сообщения ошибок — без пользовательских данных (правило модуля);
- типы импортировать через `import type` где возможно (verbatimModuleSyntax); `UserDataError`/`DeviceRegistrationError` — runtime-импорты из `@omp/userdata`.

Обновить `src/index.ts`: добавить `export * from './errors.js';`.
CRLF-конвертация новых/изменённых файлов.

- [ ] **Step 5: Run test to verify it passes**

Run: `npx vitest run src/errors.test.ts`
Expected: PASS (все тесты файла).

- [ ] **Step 6: Typecheck + build + full suite**

Из `modules/userdata-transport`:
- `npm run typecheck` — PASS;
- `npm run build` — PASS (появился `dist/`);
- `npm test` — PASS (1 файл, все тесты зелёные; зафиксировать счётчик для отчёта).

- [ ] **Step 7: Commit**

```bash
git add modules/userdata-transport/package.json modules/userdata-transport/tsconfig.json modules/userdata-transport/src/port.ts modules/userdata-transport/src/errors.ts modules/userdata-transport/src/index.ts modules/userdata-transport/src/errors.test.ts
git commit -m "feat(userdata-transport): add package scaffold, HttpPort port and error mapping"
```

Верификация: `git log -1 --stat` (ровно те 6 файлов) + `git status --porcelain modules/userdata-transport` (пусто кроме dist/node_modules, если не в .gitignore — проверить: `dist` и `node_modules` должны игнорироваться корневым .gitignore; если НЕТ — добавить паттерн в этом же коммите и сказать владельцу).

---

### Task 2: Клиент `createUserDataTransport` (4 эндпоинта, auth, версии, маппинг)

**Files:**
- Create: `modules/userdata-transport/src/client.ts`
- Modify: `modules/userdata-transport/src/index.ts` (добавить `export * from './client.js';`)
- Test: `modules/userdata-transport/src/client.test.ts`

**Interfaces:**
- Consumes (Task 1): `HttpPort`, `HttpPortRequest`, `HttpPortResponse`, `UserDataTransportError`, `mapSyncResponseError`, `mapRegisterResponseError`, `DeviceRegistrationTransportError`.
- Consumes (`@omp/userdata`): `SyncApi`, `DeviceApi`, `PushRequest`, `PushResponse`, `PullResponse`, `BootstrapResponse`, `PushTransportOptions`, `RegisterDeviceRequest`, `RegisterDeviceResponse`, `UserDataError`.
- Produces (используются Task 4 в доке; публичный API пакета):

```ts
export interface UserDataTransportOptions {
  port: HttpPort;
  /** Текущий auth-токен (session ИЛИ device-token); null/undefined/'' = нет.
   *  Sync или Promise — оба варианта. */
  getToken: () => string | null | undefined | Promise<string | null | undefined>;
  /** Дефолтная версия для X-Client-Version (push-only); см. матрицу ниже. */
  clientVersion?: string;
}
export interface UserDataTransport extends SyncApi, DeviceApi {}
export function createUserDataTransport(options: UserDataTransportOptions): UserDataTransport;
```

- [ ] **Step 1: Write the failing test**

Создать `modules/userdata-transport/src/client.test.ts` (CRLF). Фейковый порт — образец TMDB (`apps/client/src/tmdb/client.test.ts:14-25`): записывает вызовы, возвращает заданный ответ.

Representative-тесты (полный код):

```ts
/**
 * Client wire behaviour (design §4-§6): endpoints, Bearer auth, NO_TOKEN
 * fail-fast (owner decision 2026-12-20), X-Client-Version matrix (push-only,
 * bare semver), response shape validation, error delegation.
 */
import { describe, expect, it } from 'vitest';
import { UserDataError } from '@omp/userdata';
import { createUserDataTransport } from './client.js';
import { UserDataTransportError } from './errors.js';
import type { HttpPort, HttpPortResponse } from './port.js';

interface Call {
  method: string;
  path: string;
  body: unknown;
  headers: Record<string, string>;
}

function fakePort(responder: () => HttpPortResponse): { port: HttpPort; calls: Call[] } {
  const calls: Call[] = [];
  const port: HttpPort = {
    request(req) {
      calls.push({ method: req.method, path: req.path, body: req.body, headers: req.headers ?? {} });
      return Promise.resolve(responder());
    },
  };
  return { port, calls };
}

const OK: HttpPortResponse = { status: 200, bodyText: '{}', headers: {} };

const PUSH_OK: HttpPortResponse = {
  status: 200,
  bodyText: JSON.stringify({ results: [], cursor: 5, generation: 2 }),
  headers: {},
};

function client(port: HttpPort, getToken: () => string | null = () => 'sess-token', clientVersion?: string) {
  return createUserDataTransport({ port, getToken, clientVersion });
}

describe('auth', () => {
  it('sends Bearer token from the provider', () => {
    const { port, calls } = fakePort(() => PUSH_OK);
    return client(port).push(
      { deviceId: 'dev-1', cursor: 0, generation: 0, ops: [] },
    ).then(() => {
      expect(calls[0]?.headers.Authorization).toBe('Bearer sess-token');
    });
  });

  it('rejects NO_TOKEN without touching the port (owner fail-fast decision)', () => {
    const { port, calls } = fakePort(() => PUSH_OK);
    return client(port, () => null).push(
      { deviceId: 'dev-1', cursor: 0, generation: 0, ops: [] },
    ).then(
      () => { throw new Error('unreachable: must reject'); },
      (err: unknown) => {
        expect(err).toBeInstanceOf(UserDataTransportError);
        expect((err as UserDataTransportError).code).toBe('NO_TOKEN');
        expect(calls).toHaveLength(0);
      },
    );
  });

  it('accepts async token providers', () => {
    const { port, calls } = fakePort(() => PUSH_OK);
    return client(port, async () => 'async-token').push(
      { deviceId: 'dev-1', cursor: 0, generation: 0, ops: [] },
    ).then(() => {
      expect(calls[0]?.headers.Authorization).toBe('Bearer async-token');
    });
  });
});

describe('push', () => {
  it('POSTs the PushRequest verbatim with Content-Type json', () => {
    const { port, calls } = fakePort(() => PUSH_OK);
    const req = { deviceId: 'dev-1', cursor: 3, generation: 1, ops: [] };
    return client(port).push(req).then((res) => {
      expect(calls[0]?.method).toBe('POST');
      expect(calls[0]?.path).toBe('/v1/sync/push');
      expect(calls[0]?.body).toEqual(req);
      expect(calls[0]?.headers['Content-Type']).toBe('application/json');
      expect(res).toEqual({ results: [], cursor: 5, generation: 2 });
    });
  });
});
```

Остальные тесты — имя + assertions (дописать в describe-группы `push` / `pull` / `bootstrap` / `register` / `errors` / `X-Client-Version`):

**push / X-Client-Version** (матрица из дизайна §6; версия берётся `opts.clientVersion ?? factoryDefault`, strip одного ведущего `v`/`V`, regex `^\d+\.\d+\.\d+$`):
- `sends bare semver unchanged`: factory `clientVersion: '1.2.3'` → заголовок `X-Client-Version: 1.2.3`;
- `strips leading v/V`: `'v1.2.3'` и `'V1.2.3'` → `1.2.3`;
- `push opts override factory default`: factory `'1.0.0'`, opts `{ clientVersion: '2.0.0' }` → `2.0.0`;
- `drops invalid versions (fail-safe, no header)`: `'1.2'`, `'vabc'`, `''` (opts, явно переданная) → заголовка нет (push НЕ падает);
- `no header when no version anywhere`: без factory-дефолта и без opts → заголовка нет;
- `empty-string opts wins over factory default and drops the header`: factory `'1.0.0'`, opts `{ clientVersion: '' }` → заголовка нет (семантика `!== undefined`);
- pull/bootstrap/register НИКОГДА не несут `X-Client-Version` даже при factory-дефолте (3 assertion-проверки в соответствующих describe).

**pull:**
- `GETs with cursor/limit/generation query, no body`: `pull(7, 200, 3)` → path `/v1/sync/pull?cursor=7&limit=200&generation=3`, body undefined;
- `validates shape and tolerates missing generation`: ответ `{ changes: [], nextCursor: 9, hasMore: false }` → `{ changes: [], nextCursor: 9, hasMore: false, generation: undefined }` (не 0, не падение);
- `rejects BAD_RESPONSE on missing hasMore` и на `changes` не-массив.

**bootstrap:**
- `POSTs empty object body and validates snapshot/cursor`: тело `{}`; ответ `{ snapshot: {}, cursor: 0 }` → passthrough; `snapshot` массивом → BAD_RESPONSE.

**register:**
- `POSTs the three wire fields`: тело `{ deviceId, name, platform }` дословно; успех `{ status: 'registered', deviceId: 'x' }` → passthrough;
- `maps server codes to DeviceRegistrationTransportError`: 409 `{"error":"device_account_conflict"}` → наследник, `instanceof DeviceRegistrationError` (импорт из `@omp/userdata`), `status === 409`;
- `429 carries retryAfterSeconds`: заголовок `retry-after: 5` → поле `=== 5`.

**errors (общие):**
- `409 FULL_RESYNC_REQUIRED surfaces as UserDataError on push` И `... on pull` (оба — пин Review Focus #1): `err instanceof UserDataError`, `code === 'FULL_RESYNC_REQUIRED'`;
- `429 carries status/wireCode/retryAfterSeconds` (sync-путь);
- `port rejection wraps into NETWORK_ERROR with cause`: порт rejects `new Error('boom')` → `UserDataTransportError`, `code === 'NETWORK_ERROR'`, `status === undefined`, `cause` — исходная ошибка (отладочная, не data-carrier);
- `non-JSON 2xx body rejects BAD_RESPONSE`: `bodyText: '<html>'` при status 200;
- `getToken throw propagates unchanged and port is not called`: провайдер throws `new Error('provider boom')` → тот же объект, `calls` пусто;
- `4xx without JSON body still maps with status and no wireCode`.

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/client.test.ts`
Expected: FAIL — `./client.js` не найден.

- [ ] **Step 3: Implement `client.ts`**

Структура (сигнатуры зафиксированы; тело — по поведению из Step 1; БЕЗ async/await — `.then/.catch` цепочки, Chromium 53):

```ts
function clientVersionHeader(explicit: string | undefined, fallback: string | undefined): string | undefined
// value = explicit !== undefined ? explicit : fallback; undefined -> undefined;
// strip /^[vV]/; test ^\d+\.\d+\.\d+$; invalid -> undefined (fail-safe, без throw).

function parseJsonOrThrow(bodyText: string): unknown  // JSON.parse; бросок -> вызывающий оборачивает в BAD_RESPONSE

function requireToken(getToken): Promise<string>  // Promise.resolve(getToken()).then:
// null/undefined/'' -> throw UserDataTransportError('NO_TOKEN', 'no auth token available');
// иначе строка. Провайдерский throw — пробросить как есть.

function send(port, req, parse): Promise<T>  // ядро: token -> port.request ->
// !ok (status < 200 || >= 300) -> throw mapSyncResponseError|mapRegisterResponseError(res)
// ok -> JSON.parse (catch -> UserDataTransportError('BAD_RESPONSE', msg, { status }))
// -> shape-validation (catch/else -> BAD_RESPONSE) -> результат.
// port.request reject -> UserDataTransportError('NETWORK_ERROR', msg, { cause: err }).
```

Методы:
- `push(req, opts?)`: path `/v1/sync/push`, body = req; headers: `Content-Type: application/json`, Authorization, `X-Client-Version` ТОЛЬКО если `clientVersionHeader(opts?.clientVersion, options.clientVersion) !== undefined`; shape: `results` массив + `cursor` число (generation — passthrough, tolerant);
- `pull(cursor, limit, generation)`: path `/v1/sync/pull?cursor=${encodeURIComponent(cursor)}&limit=${encodeURIComponent(limit)}&generation=${encodeURIComponent(generation)}`; body undefined; shape: `changes` массив + `nextCursor` число + `hasMore` булево;
- `bootstrap()`: path `/v1/sync/bootstrap`, body `{}`; shape: `snapshot` объект (не массив) + `cursor` число;
- `registerDevice(req)`: path `/v1/devices/register`, body `{ deviceId: req.deviceId, name: req.name, platform: req.platform }` (ровно три поля); shape: `status === 'registered'` + `deviceId` строка; ошибки через `mapRegisterResponseError`.

Фабрика: `createUserDataTransport(options): UserDataTransport` — валидировать `options.port`/`options.getToken` (отсутствуют → throw `Error('userdata-transport: port and getToken are required')` — programming error, не wire-ошибка).

Обновить `src/index.ts`: `export * from './client.js';`. CRLF-конвертация.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/client.test.ts`
Expected: PASS (все группы).

- [ ] **Step 5: Typecheck + build + full suite**

- `npm run typecheck` — PASS;
- `npm run build` — PASS;
- `npm test` — PASS (2 файла; зафиксировать счётчик).

- [ ] **Step 6: Commit**

```bash
git add modules/userdata-transport/src/client.ts modules/userdata-transport/src/index.ts modules/userdata-transport/src/client.test.ts
git commit -m "feat(userdata-transport): add createUserDataTransport client (sync + register, error mapping, X-Client-Version)"
```

Верификация: `git log -1 --stat` (3 файла).

---

### Task 3: XHR-адаптер `createXhrPort`

**Files:**
- Create: `modules/userdata-transport/src/xhr.ts`
- Modify: `modules/userdata-transport/src/index.ts` (добавить `export * from './xhr.js';`)
- Test: `modules/userdata-transport/src/xhr.test.ts`

**Interfaces:**
- Consumes: `HttpPort`, `HttpPortRequest`, `HttpPortResponse` (Task 1).
- Produces (публичный API пакета; Task 4 документирует):

```ts
export interface XhrPortOptions {
  timeoutMs?: number; // 0/отсутствует = без таймаута
  /** Инъекция для тестов (по умолчанию globalThis.XMLHttpRequest). */
  factory?: () => XMLHttpRequest;
}
export function createXhrPort(options?: XhrPortOptions): HttpPort;
```

- [ ] **Step 1: Write the failing test**

Создать `modules/userdata-transport/src/xhr.test.ts` (CRLF). Фейковый XHR — руками, минимальный surface (без jsdom, без новых deps):

```ts
/**
 * XHR adapter (design §7): Chromium 53 baseline — Promise-wrapped XHR,
 * lower-case response headers, explicit responseType, timeout only when > 0.
 * The fake XHR is hand-rolled: no DOM, no new test dependencies.
 */
import { describe, expect, it } from 'vitest';
import { createXhrPort } from './xhr.js';

class FakeXHR {
  status = 0;
  responseText = '';
  headersRaw = '';
  timeout = 0;
  responseType = '';
  onload: (() => void) | null = null;
  onerror: (() => void) | null = null;
  ontimeout: (() => void) | null = null;
  onabort: (() => void) | null = null;
  method = '';
  url = '';
  sentBody: string | undefined;
  sentHeaders: Record<string, string> = {};

  open(method: string, url: string): void {
    this.method = method;
    this.url = url;
  }
  setRequestHeader(name: string, value: string): void {
    this.sentHeaders[name] = value;
  }
  send(body?: string): void {
    this.sentBody = body;
  }
  getAllResponseHeaders(): string {
    return this.headersRaw;
  }
  respond(status: number, bodyText: string, headersRaw = ''): void {
    this.status = status;
    this.responseText = bodyText;
    this.headersRaw = headersRaw;
    this.onload?.();
  }
  fail(kind: 'error' | 'timeout' | 'abort'): void {
    this[kind]?.();
  }
}

function harness() {
  const created: FakeXHR[] = [];
  const factory = (): XMLHttpRequest => {
    const xhr = new FakeXHR();
    created.push(xhr);
    return xhr as unknown as XMLHttpRequest;
  };
  return { created, factory };
}
```

Тесты (имя + assertions):
- `opens GET with path, text responseType, no Content-Type, no body`: `createXhrPort({ factory })`, `request({ method: 'GET', path: '/v1/sync/pull?cursor=0' })` → `method === 'GET'`, `url === path`, `responseType === 'text'`, `sentHeaders['Content-Type'] === undefined`, `sentBody === undefined`;
- `sends JSON body with Content-Type on POST`: `request({ method: 'POST', path: '/v1/sync/push', body: { a: 1 } })` → `sentBody === '{"a":1}'`, `sentHeaders['Content-Type'] === 'application/json'`;
- `forwards custom headers`: `headers: { Authorization: 'Bearer x' }` → `sentHeaders.Authorization === 'Bearer x'`;
- `resolves status, bodyText and lower-case headers`: respond(200, '{}', `'Content-Type: application/json\r\nRetry-After: 30\r\n'`) → `{ status: 200, bodyText: '{}', headers: { 'content-type': 'application/json', 'retry-after': '30' } }`;
- `duplicate response headers: last wins`: `'X-A: 1\r\nx-a: 2\r\n'` → `{ 'x-a': '2' }`;
- `sets timeout only when timeoutMs > 0`: `{ timeoutMs: 5000 }` → `xhr.timeout === 5000`; `{}` и `{ timeoutMs: 0 }` → `xhr.timeout === 0`;
- `rejects on error/timeout/abort`: `fail('error')` → reject `Error` с message `'xhr: network error'`; `'timeout'` → `'xhr: timeout'`; `'abort'` → `'xhr: aborted'`;
- `resolves non-2xx as-is (dumb port)`: respond(500, '{"error":"internal"}') → resolve c `status === 500` (маппинг — забота клиента, не порта).

- [ ] **Step 2: Run test to verify it fails**

Run: `npx vitest run src/xhr.test.ts`
Expected: FAIL — `./xhr.js` не найден.

- [ ] **Step 3: Implement `xhr.ts`**

Поведение (сигнатуры из Interfaces; тело — по тестам; БЕЗ async/await, без fetch):
- `createXhrPort(options?)`: `factory = options?.factory ?? (() => new XMLHttpRequest())` (globalThis.XMLHttpRequest — в node-тестах не вызывается, фабрика инжектирована);
- `request(req)`: создать xhr; `xhr.open(req.method, req.path)`; `xhr.responseType = 'text'`; заголовки: `Content-Type: application/json` при `req.body !== undefined` + все `req.headers` (перекрыть Content-Type, если передан свой — нет: клиент не передаёт; просто установить оба); `timeout` только при `options?.timeoutMs > 0`;
- `xhr.onload = () => resolve({ status: xhr.status, bodyText: xhr.responseText, headers: parseHeaders(xhr.getAllResponseHeaders()) })`;
- `parseHeaders(raw)`: split по `/\r?\n/`, каждая строка `'Key: Value'` → ключ trim+lowerCase, значение — rest строки; дубликаты — последнее значение побеждает; пустые строки пропускать; `noUncheckedIndexedAccess` — guard на split-результатах;
- `onerror`/`ontimeout`/`onabort` → reject `new Error('xhr: network error' | 'xhr: timeout' | 'xhr: aborted')`;
- send: `req.body !== undefined ? xhr.send(JSON.stringify(req.body)) : xhr.send()`.

Обновить `src/index.ts`: `export * from './xhr.js';`. CRLF-конвертация.

- [ ] **Step 4: Run test to verify it passes**

Run: `npx vitest run src/xhr.test.ts`
Expected: PASS (все 8 тестов).

- [ ] **Step 5: Typecheck + build + full suite**

- `npm run typecheck` — PASS; `npm run build` — PASS;
- `npm test` — PASS (3 файла; зафиксировать счётчик);
- регрессия: `pnpm --filter @omp/userdata test` из корня — 299/299 зелёные (пакет не менялся, но полная проверка cheap).

- [ ] **Step 6: Commit**

```bash
git add modules/userdata-transport/src/xhr.ts modules/userdata-transport/src/index.ts modules/userdata-transport/src/xhr.test.ts
git commit -m "feat(userdata-transport): add XHR port adapter (Chromium 53 baseline)"
```

Верификация: `git log -1 --stat` (3 файла).

---

### Task 4: Документация модуля + финальная верификация workspace

**Files:**
- Create: `docs/knowledge/04-Modules/User Data Transport.md` (по шаблону `docs/knowledge/99-Templates/Module Template.md`)
- Modify: `docs/knowledge/04-Modules/Module Catalog.md` (новая строка таблицы)

**Interfaces:**
- Consumes: публичный API пакета (Task 1–3): `createUserDataTransport`, `UserDataTransportOptions`, `UserDataTransport`, `HttpPort`/`HttpPortRequest`/`HttpPortResponse`, `createXhrPort`, `XhrPortOptions`, `UserDataTransportError`/`TransportErrorCode`/`UserDataTransportErrorInit`, `DeviceRegistrationTransportError`.

- [ ] **Step 1: Страница модуля**

Создать `docs/knowledge/04-Modules/User Data Transport.md` по секциям Module Template (frontmatter: `type: module`, `id: userdata-transport`, `status: active`, `version: 0.1.0`, `platforms: [tizen, webos, android, ios, desktop]`, `tags: [module, userdata, transport]`):
- Purpose: HTTP-транспорт клиента user data к backend `/v1/sync/*` + `/v1/devices/register` (ADR-030 follow-up);
- Scope: 4 эндпоинта, маппинг ошибок, X-Client-Version (push-only, bare semver, strip `v`), XHR-адаптер Chromium 53;
- Non-Goals: логин/сессии (gap: SessionStore.Issue test-only), consent/state/devices-эндпоинты, WS, retry-политика, app call-sites;
- Public Contracts: список из Interfaces выше;
- Dependencies: `@omp/userdata: workspace:*`, ноль внешних;
- Platform Support: Tizen 4+/webOS 4+ (Chromium 53: без fetch/async-await; XHR+Promise), desktop/phone через тот же порт;
- Testing: vitest, фейковый порт + фейковый XHR, без DOM/сети; счётчики тестов — из Task 3 Step 5;
- Related ADRs: ADR-030 (фаза 3), ADR-029 (generation gate), ADR-005 (логин — следующий шаг);
- Security: токен внедряется провайдером; NO_TOKEN fail-fast; сообщения ошибок без пользовательских данных; cause — только отладка (Chromium 53 no-op);
- Open Questions: production session issuance (SessionStore), registerLimiter budget wiring.

CRLF, UTF-8 без BOM.

- [ ] **Step 2: Строка каталога**

В `docs/knowledge/04-Modules/Module Catalog.md` (таблица) добавить строку после `User Data`:

```
| User Data Transport | HTTP-транспорт к /v1/sync/* + devices/register (XHR-порт, Chromium 53) | in-progress |
```

Статус `in-progress` — пакет реализован, но зона не завершена (session-layer follow-up); vocabulary каталога: idea/proposed/in-progress. Сохранить окончания строк файла (проверить `git ls-files --eol` до правки).

- [ ] **Step 3: Финальная верификация workspace**

Из корня репо (долгие таймауты):
- `pnpm -r build` — все пакеты зелёные (топологический порядок: userdata → userdata-transport);
- `pnpm -r typecheck` — зелёные;
- `pnpm -r test` — все пакеты зелёные; зафиксировать: userdata 299/299 (без изменений), userdata-transport N/N (из Task 3);
- байт-верификация изменённых/созданных файлов (CRLF/BOM) — скрипт из Global Constraints.

- [ ] **Step 4: Commit**

```bash
git add "docs/knowledge/04-Modules/User Data Transport.md" "docs/knowledge/04-Modules/Module Catalog.md"
git commit -m "docs: add User Data Transport module page and catalog entry"
```

Верификация: `git log -1 --stat`; `git status --porcelain` — дерево чистое (кроме untracked `.qwen/` — НЕ трогать) и gitignored dist/node_modules.

---

## Итоговая проверка (после Task 4)

- [ ] 4 коммита на main (локально; push — только по отдельному разрешению владельца);
- [ ] `modules/userdata` не изменён (299/299);
- [ ] новый пакет: все тесты зелёные, ноль внешних зависимостей, CRLF/без BOM;
- [ ] Review Focus #1–#5 каждый запинен тестом (маппер 409, матрица версий, NO_TOKEN port-not-called, retryAfterSeconds-поля, lower-case headers);
- [ ] отчёт владельцу по формату AGENTS.md (результат, файлы, проверки+результаты, документы, ограничения, риски, follow-up).