# ADR-030 App-Wiring (срез 1) Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Первый работающий call-site backend в `apps/client`: email-логин (passwordless), сессионный слой в localStorage, userdata-транспорт с явным `timeoutMs=15000` и `X-Client-Version` из `APP_VERSION`, регистрация устройства после логина.

**Architecture:** Слои: UI (LoginScreen/SettingsScreen) → `services/backend.ts` (композиционный корень) → `@omp/userdata-transport` (`createXhrPort` + `createUserDataTransport`) → `HttpPort`. Сессионный слой повторяет паттерн `settings.ts` (injected `StorageLike`, fail-safe чтение). Auth-клиент — свой типизированный клиент поверх того же `HttpPort` (UserDataTransportError userdata-специфичен, не переиспользуется). Pairing, SyncEngine+IndexedDB, apps/mobile — вне границ (спека §1).

**Tech Stack:** Preact 11 + Vite 8 (target chrome53), TypeScript 5.9 strict, vitest 4; workspace-пакеты `@omp/userdata` (uuid) и `@omp/userdata-transport` (порт/транспорт) через `workspace:*` и их `dist`.

**Spec:** `docs/superpowers/specs/2026-12-22-adr030-app-wiring-design.md` (утверждён владельцем 2026-12-22; решения: apps/client без pairing; конфиг+dev-proxy; localStorage; timeoutMs 15000).

## Global Constraints

- Chromium 53 baseline для ВСЕГО нового кода в `apps/client/src` (repo rule, прецеденты: `router.ts:15-16`, `settings.ts:8-10`): без optional chaining (`?.`), без nullish coalescing (`??`), без object spread (только `Object.assign`), без `async/await`, без `fetch`; Promise `.then`-цепочки; `indexOf` вместо `includes`. В тестах (vitest/node) эти ограничения НЕ действуют.
- Ноль внешних зависимостей: только `@omp/userdata` + `@omp/userdata-transport` (`workspace:*`). UUIDv7 — `defaultUuid7()` из `@omp/userdata` (verified `modules/userdata/src/uuid.ts`; CSPRNG fail-closed).
- Хранилище: session `omp.session.v1`, deviceId `omp.device.v1`, config `omp.config.v1`; чтение fail-safe (повреждённый JSON/недоступный storage → дефолт, без throw); guard `typeof localStorage` ВНУТРИ try (прецедент: `settings.ts:166-182`, CodeRabbit PR #14).
- `timeoutMs` для порта: ровно `15000` (экспортируемая константа `BACKEND_TIMEOUT_MS`).
- `clientVersion`: в `createUserDataTransport` передаётся `APP_VERSION` ('v0.1.0') как есть — 'v'-strip делает транспорт (`clientVersionHeader`, `modules/userdata-transport/src/client.ts:52-62`).
- i18n: каждый новый ключ — в ОБА каталога ru/en в одном изменении (parity-тест `i18n.test.ts`); ключи ASCII dot-notation.
- Коммиты: conventional style, English, без Co-Authored-By; explicit-path `git add` (НИКОГДА не стейджить 27 phantom-файлов `backend/internal/(auth|userdata)` и `.qwen/`).
- Пакеты-модули отдаются через `dist` — скрипты apps/client строят зависимости перед test/typecheck/build (паттерн `apps/mobile/package.json:6-11`).
- Ветки: работа от свежего `main` (после merge PR #66, `b81c1ef`); ветка задачи `feat/app-wiring`.

## Review Focus

1. Повреждённый/чужой JSON в `omp.session.v1` (старая схема, garbage) → пользователь считается невошедшим, без crash и без «полу-сессии». → пинится в Task 2 (sessionStore.test.ts).
2. localStorage недоступен (приватный WebView, TV-policy: сам геттер бросает) → memory-fallback, приложение работает, сессия живёт до перезагрузки. → Task 2 (throwing storage).
3. Неверный/просроченный код при verify → типизированная ошибка на экране, сессия НЕ сохраняется. → Task 5 (authClient) + Task 6 (services.login).
4. Сбой регистрации устройства (409/429/network) после успешного логина → сессия сохранена, login не падает, ошибка видна в Settings, повтор при следующем запуске. → Task 6 (backendServices.test.ts).
5. Logout при недоступном backend → локальная сессия всё равно очищена (fail-safe), пользователь попадает на login. → Task 6.
6. `X-Client-Version` passthrough: `'v0.1.0'` из `APP_VERSION` уходит в фабрику как есть (заголовок `0.1.0` пинится транспортом; здесь пиним именно passthrough-значение и что заголовок НЕ шлётся на pull/bootstrap/register — это уже пинится в PR #64, здесь регрессия wiring). → Task 6.

---

### Task 1: Workspace-зависимости, build-пайплайн, dev-proxy, спека в git

**Files:**
- Modify: `apps/client/package.json` (dependencies + scripts)
- Modify: `apps/client/vite.config.ts` (dev-proxy)
- Commit: `docs/superpowers/specs/2026-12-22-adr030-app-wiring-design.md` (untracked спека)

**Interfaces:**
- Consumes: ничего.
- Produces: `@omp/client` может импортировать `@omp/userdata`, `@omp/userdata-transport`; `pnpm --filter @omp/client {test,typecheck,build}` строят зависимости первыми; dev-сервер проксирует `/v1` → `http://localhost:8080`.

- [ ] **Step 0: Ветка задачи**

```powershell
git checkout main; git pull; git checkout -b feat/app-wiring
```
Expected: новая ветка от `b81c1ef` (или новее).

- [ ] **Step 1: Зафиксировать спеку**

```powershell
git add docs/superpowers/specs/2026-12-22-adr030-app-wiring-design.md
git commit -m "docs(spec): add ADR-030 app-wiring slice-1 design (owner-approved)"
```

- [ ] **Step 2: Зависимости и скрипты в `apps/client/package.json`**

В `dependencies` добавить (alphabetical): `"@omp/userdata": "workspace:*"`, `"@omp/userdata-transport": "workspace:*"`.
Скрипты — по паттерну `apps/mobile` (сначала build зависимостей):

```json
"dev": "vite",
"build": "pnpm --filter \"@omp/client...\" --filter \"!@omp/client\" build && vite build",
"test": "pnpm --filter \"@omp/client...\" --filter \"!@omp/client\" build && vitest run",
"typecheck": "pnpm --filter \"@omp/client...\" --filter \"!@omp/client\" build && tsc --noEmit"
```

- [ ] **Step 3: Dev-proxy в `apps/client/vite.config.ts`**

В `defineConfig` добавить (рядом с `base`):

```ts
  // Dev: same-origin /v1 -> local omp-server (spec §3). Production builds
  // are served behind the same host or via the runtime backend-URL config.
  server: {
    proxy: {
      '/v1': { target: 'http://localhost:8080', changeOrigin: false },
    },
  },
```

- [ ] **Step 4: Установка и проверка**

Run (repo root): `pnpm install`
Expected: lockfile обновлён, два workspace-link добавлены.
Run: `pnpm --filter @omp/client typecheck` → exit 0.
Run: `pnpm --filter @omp/client test` → все существующие тесты зелёные.

- [ ] **Step 5: Commit**

```powershell
git add apps/client/package.json apps/client/vite.config.ts pnpm-lock.yaml
git commit -m "build(client): depend on userdata modules, build deps first, dev proxy for /v1"
```

---

### Task 2: Session store (`omp.session.v1`)

**Files:**
- Create: `apps/client/src/session/sessionStore.ts`
- Test: `apps/client/src/session/sessionStore.test.ts`

**Interfaces:**
- Consumes: `StorageLike` (type, export из `../settings/settings`).
- Produces (используют Tasks 6-8):

```ts
export interface Session { token: string; accountId: string; }
export interface SessionStore {
  get(): Session | null;
  set(session: Session): void;
  clear(): void;
}
export const SESSION_STORAGE_KEY = 'omp.session.v1';
export interface CreateSessionStoreOptions { storage?: StorageLike; key?: string; }
export function createSessionStore(opts?: CreateSessionStoreOptions): SessionStore;
// Browser-обёртка; null если localStorage недоступен (guard ВНУТРИ try):
export function createBrowserStorage(): StorageLike | null;
```

- [ ] **Step 1: Падающие тесты** — `sessionStore.test.ts` (fake storage: Map-backed объект с getItem/setItem + throw-вариант):
  - `set` затем `get` возвращает `{token, accountId}`; после `clear` — `null`;
  - персистентность: второй store на том же storage читает ту же сессию;
  - повреждённый JSON (`'{'`), не-объект (`'[]'`), неполный объект (`'{"token":"t"}'`), не-строковые поля → `get() === null`, без throw;
  - `set` с невалидным аргументом (null/пустой token) → `get()` остаётся `null` (защита от полу-сессии);
  - storage, у которого getItem/setItem бросают → конструктор и вызовы не падают, `get() === null`;
  - `createBrowserStorage()` без localStorage (stub `globalThis.localStorage = undefined`) → `null` (не throw).

- [ ] **Step 2: Прогон — FAIL** (`createSessionStore is not defined`).

- [ ] **Step 3: Реализация** — паттерн `settings.ts`: in-memory state + injected storage; `readPersisted`-аналог: try/catch, JSON.parse, валидация `typeof token === 'string' && token !== ''` и то же для accountId; запись только валидных сессий. Решение по clear (зафиксировано, без выбора исполнителю): `clear()` пишет `setItem(key, '')` и читатель трактует пустую строку как «нет сессии» — `StorageLike` НЕ расширяем (removeItem отсутствует в общем типе), лишней зависимости от removeItem нет.
  - `createBrowserStorage()`: копия guard'а из `createBrowserSettingsStore` (try вокруг `typeof localStorage`), возвращает `localStorage as StorageLike` или null.

- [ ] **Step 4: Прогон — PASS.**

- [ ] **Step 5: Commit**

```powershell
git add apps/client/src/session/
git commit -m "feat(client): session store with fail-safe localStorage persistence"
```

---

### Task 3: Device ID store (`omp.device.v1`, UUIDv7 из @omp/userdata)

**Files:**
- Create: `apps/client/src/session/deviceId.ts`
- Test: `apps/client/src/session/deviceId.test.ts`

**Interfaces:**
- Consumes: `StorageLike` (из `../settings/settings`); `defaultUuid7` из `@omp/userdata` (export проверен: `modules/userdata/src/index.ts:18`).
- Produces (Task 6):

```ts
export const DEVICE_ID_STORAGE_KEY = 'omp.device.v1';
export interface DeviceIdStore { get(): string; }
export interface CreateDeviceIdStoreOptions { storage?: StorageLike; key?: string; uuid?: () => string; }
export function createDeviceIdStore(opts?: CreateDeviceIdStoreOptions): DeviceIdStore;
```

- [ ] **Step 1: Падающие тесты** — `deviceId.test.ts`:
  - первый `get()` генерирует id (injected `uuid: () => 'test-id-1'`), возвращает его и ПЕРСИСТит; второй `get()` — тот же id, uuid-фабрика вызвана ровно 1 раз;
  - повреждённое значение (пустая строка, не-строка, `'{'`) → регенерация + перезапись;
  - без storage → id стабилен в рамках процесса, uuid вызван 1 раз;
  - throwing storage → не падает, id генерируется в памяти.

- [ ] **Step 2: Прогон — FAIL.**

- [ ] **Step 3: Реализация** — in-memory cache + storage read/write по тому же fail-safe паттерну; `uuid` по умолчанию `defaultUuid7()` (lenient: вызывать лениво при первой необходимости, НЕ в конструкторе — `defaultUuid7()` throw'ит без CSPRNG, а store должен создавать universally). Валидация прочитанного: `typeof v === 'string' && v.length > 0 && v.length <= 64`.

- [ ] **Step 4: Прогон — PASS.**

- [ ] **Step 5: Commit**

```powershell
git add apps/client/src/session/
git commit -m "feat(client): persistent device id (UUIDv7 via @omp/userdata)"
```

---

### Task 4: Backend config store (`omp.config.v1`)

**Files:**
- Create: `apps/client/src/config/backendConfig.ts`
- Test: `apps/client/src/config/backendConfig.test.ts`

**Interfaces:**
- Consumes: `StorageLike`.
- Produces (Tasks 6, 8):

```ts
export const BACKEND_CONFIG_STORAGE_KEY = 'omp.config.v1';
export interface BackendConfig {
  get(): { baseUrl: string };
  // true если значение валидно и сохранено; false — иначе (state не меняется):
  setBaseUrl(url: string): boolean;
}
export interface CreateBackendConfigOptions { storage?: StorageLike; key?: string; }
export function createBackendConfig(opts?: CreateBackendConfigOptions): BackendConfig;
```

- [ ] **Step 1: Падающие тесты**:
  - default `baseUrl === ''` (same-origin);
  - `setBaseUrl('http://localhost:8080')` → true, persist, `get()` возвращает его; второй store на том же storage читает его;
  - `setBaseUrl('')` → true (явный сброс на same-origin);
  - валидация: `'ftp://x'`, `'javascript:alert(1)'`, `'http://'`, `'not a url'`, строка с пробелами → false, state НЕ меняется;
  - trailing slash срезается один раз (`'http://h/'` → хранится `'http://h'`);
  - повреждённый JSON в storage → default `''`;
  - value cap: >2048 символов → false.

- [ ] **Step 2: Прогон — FAIL.**

- [ ] **Step 3: Реализация** — валидатор: `url === ''` → ok; иначе trim и `/^https?:\/\/[^\s]+$/` (без пробелов внутри), длина ≤ 2048, срезать один trailing `/`. Хранение `JSON.stringify({ baseUrl })`; чтение fail-safe как в Task 2.

- [ ] **Step 4: Прогон — PASS.**

- [ ] **Step 5: Commit**

```powershell
git add apps/client/src/config/
git commit -m "feat(client): backend base-url config with validation"
```

---

### Task 5: Auth client (`/v1/auth/*`)

**Files:**
- Create: `apps/client/src/auth/authClient.ts`
- Test: `apps/client/src/auth/authClient.test.ts`

**Interfaces:**
- Consumes: `HttpPort`, `HttpPortRequest`, `HttpPortResponse` (type-only из `@omp/userdata-transport`); `Session` (Task 2).
- Produces (Task 6):

```ts
export type AuthErrorCode =
  | 'invalid_email' | 'invalid_code' | 'code_expired' | 'rate_limited'
  | 'NETWORK_ERROR' | 'BAD_RESPONSE' | 'HTTP';
export class AuthError extends Error {
  code: AuthErrorCode;
  status?: number;            // HTTP-статус для HTTP/BAD_RESPONSE-веток
  retryAfterSeconds?: number; // из заголовка Retry-After (целое), если пришёл
}
export interface AuthClient {
  requestEmailCode(email: string): Promise<void>;
  verifyEmailCode(email: string, code: string): Promise<Session>;
  logout(): Promise<void>;
}
export interface CreateAuthClientOptions {
  port: HttpPort;
  getToken: () => string | null | undefined;
}
export function createAuthClient(opts: CreateAuthClientOptions): AuthClient;
```

- [ ] **Step 1: Падающие тесты** (fake `HttpPort` = `{request: vi.fn()}` с настрачиваемым ответом; фикстуры ответов backend-формата: `{"error":"<code>"}`, `{"token":"t1","accountId":"a1"}`):
  - `requestEmailCode('a@b.c')` → `POST /v1/auth/email/code`, body `{email:'a@b.c'}`, status 202 → resolve `undefined`, без throw;
  - 400 `{"error":"invalid_email"}` → reject `AuthError` c `code==='invalid_email'`, `status===400`;
  - 429 `{"error":"rate_limited"}` + header `retry-after: 30` (lowercased порт-адаптером) → `code==='rate_limited'`, `retryAfterSeconds===30`;
  - `verifyEmailCode` 200 `{"token":"t1","accountId":"a1"}` → resolve `{token:'t1',accountId:'a1'}`;
  - verify 401 `invalid_code` / `code_expired` → соответствующие коды;
  - verify 200 с невалидным телом (`'{}'`, `'null'`, token не-строка) → `BAD_RESPONSE`;
  - port rejects (network) → `NETWORK_ERROR` (не голый Error);
  - success, но не-JSON тело на requestEmailCode (202 + `'not json'`) → resolve без parse (тело не читается) — зафиксировать выбор тестом;
  - `logout()`: при наличии токена → `POST /v1/auth/logout` с header `Authorization: Bearer t1`, 204 → resolve; без токена (getToken → null) → resolve БЕЗ обращения к порту; 500 → `HTTP` c `status===500`;
  - неизвестный wire-код (`{"error":"weird"}`) на 400 → `HTTP` c `status===400` (не падать на незнакомом коде).

- [ ] **Step 2: Прогон — FAIL.**

- [ ] **Step 3: Реализация** — `.then`-цепочки (baseline). Парсинг тела ошибки: try JSON.parse, `typeof parsed.error === 'string'` и код из allowlist (`invalid_email|invalid_code|code_expired|rate_limited`) → typed code; иначе `HTTP`. `Retry-After`: целое через `parseInt`, игнорировать не-целые/отрицательные. Verify-валидация: plain object, token/accountId — непустые строки.

- [ ] **Step 4: Прогон — PASS.**

- [ ] **Step 5: Commit**

```powershell
git add apps/client/src/auth/
git commit -m "feat(client): auth client for /v1/auth/* with typed errors"
```

---

### Task 6: Backend services (композиционный корень)

**Files:**
- Create: `apps/client/src/services/backend.ts`
- Test: `apps/client/src/services/backend.test.ts`

**Interfaces:**
- Consumes: Tasks 2-5 (`Session`, `SessionStore`, `createSessionStore`, `DeviceIdStore`, `createDeviceIdStore`, `BackendConfig`, `createBackendConfig`, `AuthClient`, `createAuthClient`, `AuthError`); `createXhrPort`, `createUserDataTransport`, `UserDataTransport`, `HttpPort` из `@omp/userdata-transport`; `APP_VERSION` из `../version`; `Platform` из `../platform/platform`; `StorageLike`.
- Produces (Tasks 7-8):

```ts
export const BACKEND_TIMEOUT_MS = 15000;
export interface BackendServices {
  session: SessionStore;
  config: BackendConfig;
  deviceId: DeviceIdStore;
  auth: AuthClient;
  transport: UserDataTransport;
  // Проверить код, сохранить сессию, запустить регистрацию устройства
  // (НЕ ожидая её).Throw'ит AuthError при сбое verify.
  login(email: string, code: string): Promise<void>;
  // Резолв, когда регистрация, запущенная login(), завершилась
  // (немедленный резолв, если login() ещё не вызывался). Для тестов/UI.
  waitForLoginRegistration(): Promise<void>;
  // Регистрация с броском ошибки наружу (для startup-retry и тестов).
  ensureDeviceRegistered(): Promise<void>;
  // Ошибка последней регистрации (null если ok/не было).
  getRegistrationError(): Error | null;
  // Никогда не throw: попытка logout + ВСЕГДА локальная очистка сессии.
  logout(): Promise<void>;
}
export interface CreateBackendServicesOptions {
  storage?: StorageLike;
  platform: Platform;          // 'mobile' | 'desktop' | 'tv' — уходит как-is в registerDevice.platform
  port?: HttpPort;             // injection для тестов; default createXhrPort({ timeoutMs: BACKEND_TIMEOUT_MS })
  uuid?: () => string;         // injection для тестов; default defaultUuid7()
}
export function createBackendServices(opts: CreateBackendServicesOptions): BackendServices;
```

- [ ] **Step 1: Падающие тесты** (fake port; фикстуры: verify→`{"token":"t1","accountId":"a1"}`, register→`{"status":"registered","deviceId":"..."}`):
  - `BACKEND_TIMEOUT_MS === 15000` (pin);
  - `login('a@b.c','123456')`: verify вызван с correct path/body; затем сессия сохранена (`services.session.get()` deep-equals `{token:'t1',accountId:'a1'}`); `await services.waitForLoginRegistration()`; fake port получил `POST /v1/devices/register` с body `{deviceId:<persisted>, name:'OMP tv', platform:'tv'}` при `platform:'tv'`;
  - registration fails (register → 409 `{"error":"device_account_conflict"}`): `login` НЕ throw'ит, сессия сохранена, `getRegistrationError()` не null, `waitForLoginRegistration()` резолвится;
  - registration network-fails → то же; затем успешный `ensureDeviceRegistered()` сбрасывает `getRegistrationError()` в null;
  - `login` при verify 401 `invalid_code` → throw AuthError, сессия НЕ сохранена, регистрация НЕ запускалась (порт не получил register);
  - transport wiring: `services.transport.pull(0,10,0)` с активной сессией → port получил `GET /v1/sync/pull?...` с `Authorization: Bearer t1` и `baseUrl`-префиксом из config (`setBaseUrl('http://h')` до создания services → path начинается с `http://h/v1/...`);
  - `X-Client-Version` passthrough: `services.transport.push({cursor:0, ops:[]})` → header `X-Client-Version === '0.1.0'` (pin: passthrough `'v0.1.0'` в фабрике даёт валидный bare-semver заголовок); заголовок НЕ появляется на pull/bootstrap/register (регрессия wiring — pinnится PR #64, здесь проверяем, что services не ломает);
  - `logout()` при working backend: auth logout вызван (Bearer), сессия очищена;
  - `logout()` при network-fail на logout-запросе: НЕ throw, сессия очищена (fail-safe);
  - `logout()` без сессии: resolve, порт не трогался.

- [ ] **Step 2: Прогон — FAIL.**

- [ ] **Step 3: Реализация**:
  - composition: `config = createBackendConfig({storage})`; `session = createSessionStore({storage})`; `deviceId = createDeviceIdStore({storage, uuid})`; `port = opts.port ?? createXhrPort({ timeoutMs: BACKEND_TIMEOUT_MS })`; `transport = createUserDataTransport({ port, getToken: () => { var s = session.get(); return s === null ? null : s.token; }, clientVersion: APP_VERSION, baseUrl: config.get().baseUrl })`; `auth = createAuthClient({ port, getToken: <тот же> })`.
  - `login`: `auth.verifyEmailCode(email, code).then(setSession).then(startRegistration)`; `startRegistration` присваивает `loginRegistration = runRegistration()`; `runRegistration()` = `ensureDeviceRegistered().then(() => { registrationError = null; }).catch((e) => { registrationError = e; })`; `waitForLoginRegistration()` = `loginRegistration ?? Promise.resolve()`;
  - `ensureDeviceRegistered`: `transport.registerDevice({ deviceId: deviceId.get(), name: 'OMP ' + opts.platform, platform: opts.platform })`;
  - `logout`: `auth.logout().catch(noop).then(() => session.clear())` — очистить ВСЕГДА;
  - registrationError хранится в замыкании; getter возвращает его.
  - Имена файлов/экспортов — строго как в Interfaces (Task 7 их использует).

- [ ] **Step 4: Прогон — PASS.**

- [ ] **Step 5: Commit**

```powershell
git add apps/client/src/services/
git commit -m "feat(client): backend services composition (transport, login, device registration)"
```

---

### Task 7: LoginScreen + auth-gate в App

**Files:**
- Create: `apps/client/src/components/LoginScreen.tsx`
- Modify: `apps/client/src/App.tsx` (services, auth-gate)
- Modify: `apps/client/src/components/Shell.tsx` (prop `services` для Task 8 — здесь просто проброс)
- Modify: `apps/client/src/i18n/catalog.ts` (ключи login/auth.error — ОБА locale)

**Interfaces:**
- Consumes: `BackendServices` (Task 6), `Translate`, `AuthError`/`AuthErrorCode` (Task 5).
- Produces: `LoginScreen(props: { services: BackendServices; translate: Translate; onLoggedIn: () => void })`; `App` рендерит LoginScreen вместо Shell до входа; `ShellProps.services: BackendServices`.

- [ ] **Step 1: i18n-ключи** (в `catalog.ts`, обе локали одним изменением; parity-тест зелёный):
  - `login.title` ('Вход'/'Sign in'), `login.email` ('Email'/'Email'), `login.code` ('Код из письма'/'Code from email'), `login.sendCode` ('Получить код'/'Send code'), `login.verify` ('Войти'/'Sign in'), `login.back` ('Назад'/'Back');
  - `auth.error.invalid_email` ('Некорректный email'/'Invalid email'), `auth.error.invalid_code` ('Неверный код'/'Wrong code'), `auth.error.code_expired` ('Код устарел'/'Code expired'), `auth.error.rate_limited` ('Слишком часто — подождите'/'Too many attempts — wait'), `auth.error.network` ('Сеть недоступна'/'Network unavailable'), `auth.error.generic` ('Ошибка входа'/'Sign-in failed').

- [ ] **Step 2: `LoginScreen.tsx`** — двухшаговый экран без unit-тестов (owner rule: no DOM test libraries; верификация typecheck+build+manual):
  - локальный state через `useState`: `step: 'email' | 'code'`, `email`, `code`, `busy: boolean`, `errorKey: string | null`;
  - шаг 1: input email + кнопка `login.sendCode` → `services.auth.requestEmailCode(email)` → `.then(() => step='code')` / `.catch(showError)`;
  - шаг 2: input code + кнопка `login.verify` → `services.login(email, code)` → `.then(onLoggedIn)` / `.catch(showError)`; кнопка `login.back` → step='email';
  - `showError(e)`: `e instanceof AuthError && KNOWN_CODES.indexOf(e.code) !== -1` → `translate('auth.error.' + e.code)`, иначе `translate('auth.error.generic')`;
  - `busy` блокирует кнопки (disabled) на время запроса;
  - разметка — существующие классы `omp-screen`/`omp-screen__title` + простые input/button (стили не изобретаем: минимальные отступы через существующие утилитарные классы допустимы; НОВЫХ css-файлов не добавлять);
  - Chromium 53: `.then/.catch`, без async/await.

- [ ] **Step 3: `App.tsx`** — services + gate:
  - `const [services] = useState(() => createBackendServices({ platform: props.platform, storage: createBrowserStorage() ?? undefined }))`;
  - `const [loggedIn, setLoggedIn] = useState(() => services.session.get() !== null)`;
  - mount-effect: если `loggedIn` → fire-and-forget `services.ensureDeviceRegistered().catch(noop)` (startup retry, spec §2);
  - рендер: `<Splash/>` как есть; далее `loggedIn ? <Shell ... services={services}/> : <LoginScreen services={services} translate={translate} onLoggedIn={() => setLoggedIn(true)}/>`;
  - `createAppInit()` НЕ трогать (splash не блокируется сетью — spec §2).

- [ ] **Step 4: `Shell.tsx`** — добавить в `ShellProps` поле `services: BackendServices` (App уже передаёт из Step 3); в `<SettingsScreen/>` НЕ прокидывать (его пропсы меняются только в Task 8 — иначе typecheck Task 7 сломается).

- [ ] **Step 5: Верификация**

Run: `pnpm --filter @omp/client typecheck` → exit 0.
Run: `pnpm --filter @omp/client test` → все тесты (включая i18n parity) зелёные.
Run: `pnpm --filter @omp/client build` → exit 0, single chunk.

- [ ] **Step 6: Commit**

```powershell
git add apps/client/src/components/LoginScreen.tsx apps/client/src/App.tsx apps/client/src/components/Shell.tsx apps/client/src/i18n/catalog.ts
git commit -m "feat(client): login screen and session auth gate in App"
```

---

### Task 8: SettingsScreen — секции «Аккаунт» и «Backend»

**Files:**
- Modify: `apps/client/src/components/SettingsScreen.tsx`
- Modify: `apps/client/src/components/Shell.tsx` (props уже есть из Task 7 — убедиться, что services доходит)
- Modify: `apps/client/src/i18n/catalog.ts` (обе локали)
- Modify: `apps/client/src/App.tsx` (onLoggedOut: выход из gate)

**Interfaces:**
- Consumes: `BackendServices` (session/config/auth/logout/getRegistrationError/waitForLoginRegistration).
- Produces: `SettingsScreenProps` += `services: BackendServices; onLoggedOut: () => void`.

- [ ] **Step 1: i18n-ключи** (обе локали):
  - `settings.account` ('Аккаунт'/'Account'), `settings.account.deviceOk` ('Устройство зарегистрировано'/'Device registered'), `settings.account.deviceError` ('Устройство не зарегистрировано — повторим при следующем запуске'/'Device not registered — retrying on next launch'), `settings.account.logout` ('Выйти'/'Sign out');
  - `settings.server` ('Backend'), `settings.server.url` ('Адрес сервера'/'Server URL'), `settings.server.hint` ('Пусто — тот же хост. Применяется после перезапуска.'/'Empty means same host. Applies after restart.'), `settings.server.save` ('Сохранить'/'Save'), `settings.server.saved` ('Сохранено — применится после перезапуска'/'Saved — applies after restart'), `settings.server.invalid` ('Некорректный адрес'/'Invalid URL').

- [ ] **Step 2: `SettingsScreen.tsx`**:
  - секция «Аккаунт» (перед language-секцией): строка статуса — если `services.getRegistrationError()` не null → `translate('settings.account.deviceError')`, иначе `translate('settings.account.deviceOk')`; кнопка `settings.account.logout` → `services.logout().then(() => props.onLoggedOut())` (logout не throw'ит — Task 6; onLoggedOut сбрасывает gate в App);
  - секция «Backend»: input (value из локального state, init `services.config.get().baseUrl`) + кнопка save → `services.config.setBaseUrl(value)`; true → показать `settings.server.saved` (локальный state `savedMsg`), false → `settings.server.invalid`; hint под полем;
  - без новых css-файлов; классы по образцу существующих секций (`omp-settings__label` и т.п.).

- [ ] **Step 3: `App.tsx`** — прокинуть `onLoggedOut={() => setLoggedIn(false)}` в Shell → SettingsScreen (Shell пробрасывает оба prop'а).

- [ ] **Step 4: Верификация**

Run: `pnpm --filter @omp/client typecheck` → exit 0; `pnpm --filter @omp/client test` → зелёно (parity); `pnpm --filter @omp/client build` → exit 0.

- [ ] **Step 5: Commit**

```powershell
git add apps/client/src/components/SettingsScreen.tsx apps/client/src/components/Shell.tsx apps/client/src/App.tsx apps/client/src/i18n/catalog.ts
git commit -m "feat(client): account and backend-url sections in Settings, logout flow"
```

---

### Task 9: Документация и финальная верификация

**Files:**
- Modify: `apps/client/README.md`
- Modify: `docs/knowledge/11-ADR/ADR-030 Offline-First Identity Model.md` (статус app-wiring: срез 1 выполнен + ссылка на PR)
- Modify: `docs/knowledge/00-Dashboard/OMP Dashboard.md` — только если по факту меняется статус фазы (иначе не трогать)

- [ ] **Step 1: `apps/client/README.md`** — раздел «Backend wiring»: переменные окружения нет; dev-proxy `/v1` → localhost:8080; запуск backend `DEV_EMAIL_EXPOSE_CODES=1` (код письма виден ТОЛЬКО в серверном логе — `backend/internal/auth/provider.go`); storage-ключи `omp.session.v1` / `omp.device.v1` / `omp.config.v1`; поле «Адрес сервера» в Settings (применяется после перезапуска); ограничение: токен в localStorage (XSS-риск принят для MVP, spec §5).

- [ ] **Step 2: ADR-030** — в раздел статуса (строки ~142-155, «production-wiring... app-wiring (клиент)») дописать: app-wiring срез 1 (email-логин, сессии, userdata-транспорт с timeoutMs=15000, регистрация устройства, X-Client-Version) выполнен <дата>, PR <номер>; остальное (SyncEngine+IndexedDB, pairing, mobile) — открытые follow-up. Сохранить CRLF-окончания файла (файл с кириллицей — править минимальными вставками, проверить `git diff` после).

- [ ] **Step 3: Полная верификация (фактические результаты в отчёт)**

Run (repo root): `pnpm lint` → exit 0.
Run: `pnpm test` → все пакеты зелёные.
Run: `pnpm build` → exit 0.
Run: `node tools/ci/architecture-checks.mjs` → 'All architecture checks passed'.
Run (secret scan через инструмент сессии, не shell): secret_scan по изменённым путям → чисто.
Run: `git status --porcelain` → phantom-count по-прежнему 27, ничего лишнего не застейджено.

- [ ] **Step 4: Commit**

```powershell
git add apps/client/README.md "docs/knowledge/11-ADR/ADR-030 Offline-First Identity Model.md"
git commit -m "docs: app-wiring slice-1 usage and ADR-030 status"
```

- [ ] **Step 5: Push + PR (только с явного разрешения владельца)**

По команде владельца: `git push -u origin feat/app-wiring`; создать PR (base main, merge-commit стиль); дождаться CI + CodeRabbit/Greptile; ответить в КАЖДЫЙ тред finding'ов (English, с SHA фикса); merge — только по «Слить».

---

## Self-Review Notes (выполнено при написании)

- Spec coverage: §1 in-scope → Tasks 1-8; §2 архитектура → Task 6 (+7-8 UI); §3 dev-режим → Tasks 1, 9; §4 тесты → Tasks 2-6 (каждый файл из спеки имеет таск); §5 риски → Review Focus 1-2 (storage), Task 5 (429/Retry-After), Task 6 (registration failure); §6 документация → Task 9; §7 follow-ups → не реализуются (явно).
- Type consistency: `Session`/`SessionStore` (Task 2) → Task 5 verify-результат → Task 6; `BackendServices` поля login/waitForLoginRegistration/ensureDeviceRegistered/getRegistrationError/logout/session/config — единый контракт в Tasks 6-8; `StorageLike` импортируется из settings.ts (не дублируется).
- Пропорция: план ≈ спека × 3 — приемлемо для 9 TDD-тасков с точными сигнатурами.