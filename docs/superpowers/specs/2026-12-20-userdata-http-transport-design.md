# HTTP-транспорт user data (ADR-030 follow-up): дизайн

Дата: 2026-12-20. Скоуп подтверждён владельцем 2026-12-20: **только транспорт**
(no login contract, no app call-sites). Размещение: владелец выбрал **новый
пакет** `modules/userdata-transport` (вариант B из разбора альтернатив).

## 1. Цель и границы

**Цель:** HTTP-клиент к backend `/v1/*`, реализующий контракты модуля
`@omp/userdata` (`SyncApi`, `DeviceApi`) поверх внедрённого порта, с
XHR-адаптером для целевых платформ (Tizen 4+/webOS 4+ = Chromium 53: без
`fetch`, без async/await в рантайме-критичном коде — по прецеденту
`apps/client/src/tmdb/client.ts`).

**В границах:**
- `POST /v1/sync/push`, `GET /v1/sync/pull`, `POST /v1/sync/bootstrap`
  (реализация `SyncApi`);
- `POST /v1/devices/register` (реализация `DeviceApi`);
- маппинг HTTP-ответов в типизированные ошибки модуля;
- заголовок `X-Client-Version` (push-only, bare semver);
- XHR-адаптер порта + тесты на фейковых порту/фабрике XHR.

**Вне границ (явно, не делать):**
- логин/выдача сессий (продолжение gap'а: `SessionStore.Issue` test-only,
  контракта login нет — ADR-005); токен-провайдер внедрается вызывающей
  стороной;
- `POST /v1/sync/consent`, `/v1/devices/*` (кроме register),
  `/v1/sync/state`, WS, QR-pairing approve;
- app call-sites (`apps/client` — заготовка, runtime не реализован);
- retry/backoff-политика (исключение 409 FULL_RESYNC_REQUIRED уже
  обработано движком; 429 — это данные для вызывающей стороны, см. §5);
- production wiring (registerLimiter budget и т.п.) — отдельные follow-up'ы.

## 2. Пакет

`modules/userdata-transport/`, имя `@omp/userdata-transport`, private, ESM,
по образцу `modules/torrserver`/`modules/userdata`:

- `package.json`: scripts `build`/`typecheck`/`test` (tsc/vitest, те же
  версии, что в workspace); dependency `@omp/userdata: workspace:*`;
  **ноль внешних зависимостей** (решение владельца: никаких новых test
  deps — фейковый порт и фейковая XHR-фабрика руками, как в TMDB-тестах);
- `tsconfig.json`: extends `../../tsconfig.base.json`, `lib: ["ES2022",
  "DOM"]` (XHR-типы), exclude tests;
- `pnpm-workspace.yaml` покрывает `modules/*` — регистрация не нужна;
  `pnpm -r` подхватит автоматически;
- структура src:
  - `index.ts` — re-export публичного API;
  - `port.ts` — порт `HttpPort` + тип ответа;
  - `client.ts` — фабрика `createUserDataTransport()` (SyncApi+DeviceApi);
  - `errors.ts` — `UserDataTransportError` + функция маппинга ответа;
  - `xhr.ts` — `createXhrPort()` (адаптер над XMLHttpRequest);
  - тесты: `client.test.ts`, `errors.test.ts`, `xhr.test.ts`.

## 3. Порт (инъекция транспорта)

По образцу `TmdbTransport` (TMDB): клиент не знает про XHR/fetch.

```ts
export interface HttpPortRequest {
  method: 'GET' | 'POST';
  /** Путь с query, напр. '/v1/sync/pull?cursor=0&limit=200&generation=3'. */
  path: string;
  /** Тело (JSON-объект); отсутствует у GET. */
  body?: unknown;
  headers?: Record<string, string>;
}

export interface HttpPortResponse {
  status: number;
  /** Сырой текст тела ('' для 204/пустого). */
  bodyText: string;
  /** Заголовки ответа; ключи в нижнем регистре (нормализует адаптер). */
  headers: Record<string, string>;
}

export interface HttpPort {
  request(req: HttpPortRequest): Promise<HttpPortResponse>;
}
```

Решения:
- `body` — объект; сериализация в JSON — забота адаптера (порт получает
  объект, а не строку: клиент не вызывает `JSON.stringify` сам).
  `Content-Type: application/json` — семантику задаёт клиент (ставит на
  push), адаптер доставляет заголовок только если вызывающая сторона не
  передала свой (реальный XHR конкатенирует дубликаты — caller wins);
- заголовки ответа в нижнем регистре — нормализация в адаптерах, клиент
  не зависит от регистра (XHR `getResponseHeader` регистронезависим);
- baseUrl НЕ в порту: клиент собирает полный путь сам (порт — «голый»
  транспорт; у TMDB baseUrl живёт в клиенте). Опция `baseUrl` у фабрики
  клиента; путь = `baseUrl + path` (по умолчанию `baseUrl = ''`, путь
  абсолютный —same-origin приложение).

## 4. Фабрика клиента

```ts
export interface UserDataTransportOptions {
  port: HttpPort;
  /** Текущий auth-токен (session ИЛИ device-token после QR-pairing);
   *  null/undefined/'' = нет токена. Sync или Promise — оба варианта. */
  getToken: () => string | null | undefined | Promise<string | null | undefined>;
  /** Bare semver приложения для X-Client-Version (push-only).
   *  Передаётся КАЖДЫМ вызовом через opts.clientVersion движком;
   *  опция фабрики — значение по умолчанию, если движок не передал. */
  clientVersion?: string;
  /** Базовый префикс пути для всех запросов (§3); по умолчанию '' —
   *  same-origin относительные пути. */
  baseUrl?: string;
}

export interface UserDataTransport extends SyncApi, DeviceApi {}

export function createUserDataTransport(
  options: UserDataTransportOptions,
): UserDataTransport;
```

Поведение:
- **Авторизация:** если токен есть — заголовок `Authorization: Bearer
  <token>` на всех четырёх эндпоинтах (сервер сам решает, какой principal
  допустим: register — session-only, sync — session или device-token).
  Если токена нет — **fail-fast локально**: reject `UserDataTransportError`
  с кодом `NO_TOKEN`, без сетевого вызова (избегает заведомого 401
  round-trip'а; детерминировано для всех эндпоинтов).
- **push:** `POST /v1/sync/push`, body = `PushRequest` как есть
  (`{deviceId, cursor, generation, ops}`). `X-Client-Version` шлётся, только
  если версия доступна (opts push-вызова или дефолт фабрики); см. §6.
- **pull:** `GET /v1/sync/pull?cursor=<n>&limit=<n>&generation=<n>` —
  все три параметра обязательны (backend: missing generation == 0, но
  клиент всегда шлёт явный generation из syncState; параметры кодируются
  через `encodeURIComponent`).
- **bootstrap:** `POST /v1/sync/bootstrap`, тело `{}` (backend тело не
  читает; пустой объект — валидный JSON, проходит транспортную валидацию).
- **register:** `POST /v1/devices/register`, body
  `{deviceId, name, platform}` — все три поля обязательны (спека).
- **Успешные ответы:** 2xx + JSON, форма проверяется терпимо:
  push — `results` массив + `cursor` число; pull — `changes` массив +
  `nextCursor` число + `hasMore` булево (backend всегда его шлёт; движок
  читает напрямую, pull.ts:1096); bootstrap — `snapshot` объект + `cursor` число;
  register — `status === 'registered'` + `deviceId` строка. Несовпадение
  формы → `BAD_RESPONSE` (защита от silent corruption; сервер — источник
  истины, но кривой ответ не должен протекать в движок как валидные данные).
  `generation` в ответах — tolerant read (missing == 0), как в типах модуля;
  если present — обязан быть числом (backend шлёт int64-число или отсутствие;
  строка вроде "0" от кривого прокси триггерила бы ложный wipe в движке →
  `BAD_RESPONSE`).

## 5. Ошибки

Свой класс в пакете (не в `@omp/userdata` — тот не трогаем):

```ts
export type TransportErrorCode =
  | 'NETWORK_ERROR'    // сетевой сбой/timeout/abort (без HTTP-ответа)
  | 'BAD_RESPONSE'     // 2xx, но тело не JSON или форма не та
  | 'NO_TOKEN'         // fail-fast: токен отсутствует (локально)
  | 'HTTP';            // нетет-ответ, не маппящийся в спец-коды (§5.1)

export class UserDataTransportError extends Error {
  readonly code: TransportErrorCode;
  readonly status?: number;          // HTTP-статус (кроме NETWORK_ERROR)
  readonly wireCode?: string;        // код из тела {"error": "<CODE>"}
  readonly retryAfterSeconds?: number; // 429 + Retry-After (целые секунды)
  constructor(code, message, options?: { cause?: unknown });
}
```

Сообщения ошибок не содержат пользовательских данных (правило модуля).

Опция `cause` в конструкторах ошибок — ТОЛЬКО для отладки: ES2022-конструктор
`Error` с `cause` на Chromium 53 — no-op (shipped ~Chrome 93), поэтому в
WebView Tizen 4+/webOS 4+ cause молча теряется. Данные, нужные вызывающей
стороне (status, retryAfterSeconds, wireCode), носятся ТОЛЬКО в типизированных
полях, никогда через cause.

**Маппинг (backend — источник истины, верифицировано по handler.go):**

| Ответ | Что бросает транспорт |
|---|---|
| 409 + `{"error":"FULL_RESYNC_REQUIRED"}` (push или pull; handler.go:1116,1187) | `UserDataError('FULL_RESYNC_REQUIRED')` из `@omp/userdata` — движок ловит через `isFullResyncRequired` (pull.ts:95, спроектирован «под любой транспорт») и отвечает bootstrap'ом. Это resync-сигнал, НЕ сетевой сбой. |
| 429 + `Retry-After: <secs>` | `UserDataTransportError('HTTP')` + `status=429`, `wireCode='rate_limited'`, `retryAfterSeconds` (ceil, как сервер). Retry-политика — на вызывающей стороне. |
| 401/403/400/500 и прочее | `UserDataTransportError('HTTP')` + `status`, `wireCode` из тела. |
| Сетевой сбой / timeout / abort XHR | `UserDataTransportError('NETWORK_ERROR')`, без status. |
| 2xx, но не-JSON или форма не та | `UserDataTransportError('BAD_RESPONSE')` + status. |

**Register маппинг отдельно** (контракт `DeviceRegistrationError`, 8
wire-кодов из errors.ts): если тело содержит один из 8 кодов
(`invalid_body`, `invalid_device_id`, `invalid_name`, `invalid_platform`,
`forbidden`, `device_account_conflict`, `body_too_large`, `rate_limited`)
— бросаем транспорт-side наследник:

```ts
export class DeviceRegistrationTransportError extends DeviceRegistrationError {
  readonly status?: number;            // HTTP-статус ответа
  readonly retryAfterSeconds?: number; // 429 + Retry-After (целые секунды)
}
```

`instanceof DeviceRegistrationError` сохраняется (существующие вызывающие
стороны/тесты, ловящие тип модуля, продолжают работать); `status` /
`retryAfterSeconds` — типизированные поля пакета транспорта (не через
cause: см. выше — на Chromium 53 он теряется; @omp/userdata не трогаем).
Неизвестный wireCode → `UserDataTransportError('HTTP')`. Сетевой сбой на
register → `UserDataTransportError('NETWORK_ERROR')` (не
DeviceRegistrationError — это не отказ контракта регистрации).

Почему 409 маппится в `UserDataError`, а не в свой класс: `isFullResyncRequired`
(pull.ts:95) принимает `UserDataError` ИЛИ любой объект с `code ===
'FULL_RESYNC_REQUIRED'` — оба варианта работают, но `UserDataError` из
модуля — канонический тип движка (pushQueue.ts:478, engine.test.ts:227).

## 6. X-Client-Version (push-only)

Спека 06-Backend:451-470 + ADR-030 фаза 3:
- заголовок читается ТОЛЬКО на push; опционален; невалидное значение
  fail-safe деактивирует серверный гейт (не ошибка клиента);
- формат: босой `major.minor.patch`, БЕЗ префикса `v` (backend
  parseVersion требует ровно три непустые числовые части);
- `apps/client/src/version.ts` отдаёт `APP_VERSION = 'v' + semver` —
  **снятие `v`-префикса делает транспорт** (единственная точка перед
  wire; решение владельца из planning-сессии фазы 3).

Логика в клиенте:
1. версия = `opts.clientVersion` push-вызова, иначе дефолт фабрики,
   иначе заголовок НЕ шлётся (legacy-форма, спека: «отсутствует = legacy»);
2. если передана строка: с strip одного ведущего `v`/`V`;
3. валидация regex `^\d+\.\d+\.\d+$`: не проходит → заголовок НЕ шлётся
   (fail-safe по спеке: невалидная версия не должна активировать гейт;
   молча не шлём, а не ломаем push — сервер трактует отсутствие как
   legacy) и причина фиксируется в telemetry-сообщении ошибки НЕ
   бросается (push не должен падать из-за косметики версии);
4. валидная → заголовок `X-Client-Version: <bare>`.

Тесты пинят: bare-форма уходит как есть; `v1.2.3` → `1.2.3`; `1.2` /
`vabc` / пустая → заголовка нет; push без версии → заголовка нет;
pull/bootstrap/register → заголовка НИКОГДА (spec: push-only).

## 7. XHR-адаптер (`xhr.ts`)

```ts
export interface XhrPortOptions {
  timeoutMs?: number; // 0/отсутствует = без таймаута
}
export function createXhrPort(options?: XhrPortOptions): HttpPort;
```

- XMLHttpRequest, Promise-обёртка (Chromium 53 совместимо: XHR + Promise
  есть в всех целевых WebView; без fetch, без async/await — только
  `.then/.catch`, как TMDB);
- GET/POST; `Content-Type: application/json` при наличии body;
  `body: JSON.stringify(req.body)`;
- `responseType = 'text'` (явно, чтобы не полагаться на дефолты);
- заголовки ответа: копировать через `getAllResponseHeaders()` (строка
  `K: V\r\n`), парсить, ключи в lower-case;
- `onload` → resolve `{status, bodyText, headers}`; `onerror`/`ontimeout`
  /`onabort` → reject `Error` (клиент маппит в `NETWORK_ERROR`);
- timeout: `xhr.timeout = timeoutMs` при `timeoutMs > 0`;
- **тестируемость без DOM:** внутренняя фабрика
  `createXhr(factory?: () => XMLHttpRequest)` — тесты подсовывают
  фейковый XHR (руками, минимальный surface: open/send/setRequestHeader/
  timeout/responseStatus/responseText/getAllResponseHeaders + onload/
  onerror-колбэки). Ни jsdom, ни новых deps.

## 8. Тесты (Vitest, node-окружение, без сети/DOM)

- `client.test.ts` (фейковый порт, записывает вызовы — как TMDB):
  URL/метод/тело/заголовки каждого из 4 эндпоинтов; pull-query
  (cursor/limit/generation, encodeURIComponent); Bearer-заголовок из
  провайдера; NO_TOKEN fail-fast (порт не дёргается); X-Client-Version
  матрица из §6; tolerance read generation (missing == 0); BAD_RESPONSE
  на кривых телах; 409 → UserDataError FULL_RESYNC_REQUIRED на push И
  pull; 429 → retryAfterSeconds из заголовка; сетевой reject →
  NETWORK_ERROR; register: 8 кодов → `DeviceRegistrationTransportError`
  (instanceof `DeviceRegistrationError`; поля status/retryAfterSeconds),
  неизвестный код → HTTP, успех → `{status:'registered', deviceId}`.
- `errors.test.ts`: маппер тела `{"error": code}` (в т.ч. не-JSON тело,
  отсутствие поля error), парсинг Retry-After (целые/мусор/отсутствует).
- `xhr.test.ts`: фейковая XHR-фабрика — успешный путь (status/text/
  headers lower-case), onerror/ontimeout → reject, таймаут ставится только
  при timeoutMs > 0, Content-Type при body.

Математика: новый пакет — свой vitest-ран (`npm test` в
`modules/userdata-transport`); `pnpm -r test` в корне прогонит все
пакеты. Существоющие 299 тестов userdata не затрагиваются (пакет не
меняется).

## 9. Документация

- `docs/knowledge/` — Module-документация нового пакета по шаблону
  `99-Templates/Module Template.md` (README_MODULE_STARTER: новый модуль
  описывается по шаблону; каталог модулей — если существует, добавить
  запись);
- ссылка в `06-Backend/User Data and Sync.md` не требуется (контракт не
  меняется), но в ADR-030 follow-up-строку (~104-108) вписать факт
  реализации транспорта — в фаза-документации, не в дизайн-эту;
- CHANGELOG не ведётся в репо (проверено на предыдущих фазах).

## 10. Риски и открытые вопросы

1. **NO_TOKEN fail-fast** — РЕШЕНО владельцем 2026-12-20: fail-fast
   (reject `NO_TOKEN` локально, без round-trip'а). Альтернатива (слать без
   заголовка и ждать 401) отклонена. Прецедент: TMDB «rejects without a key
   instead of hitting the network».
2. **Strip `v` в транспорте** — решение зафиксировано владельцем в
   planning-сессии фазы 3 («transport must strip v from APP_VERSION»),
   здесь реализовано как single point перед wire.
3. **XHR vs fetch**: fetch есть в Chromium 53 только с флагами/позже
   (полноценно ~Chromium 66+/Android WebView новые); XHR — безопасный
   знаменатель для Tizen 4+/webOS 4+. Прецедент TMDB подтверждает выбор.
4. **Без retry внутри транспорта**: 429/NETWORK_ERROR пробрасываются как
   данные/ошибка; политика (backoff, очередь) — уровень движка/приложения.
   409 уже обрабатывает SyncEngine (resync-сигнал).
5. Пакет не добавляет зависимостей; CI (`pnpm -r`) подхватит автоматически.

## 11. Критерии приёмки

- `npm test` в новом пакете зелёный (все сценарии §8);
- `npm run typecheck` и `npm run build` — чисто;
- `pnpm -r test` / `pnpm -r build` в корне — все пакеты зелёные
  (существоующие 299+ тестов userdata не сломаны);
- публичный API пакета: `createUserDataTransport`, `createXhrPort`,
  `HttpPort`/типы, `UserDataTransportError`/`TransportErrorCode`,
  `DeviceRegistrationTransportError`;
- ни одной новой внешней зависимости;
- 409 FULL_RESYNC_REQUIRED с транспорта поднимается как
  `UserDataError('FULL_RESYNC_REQUIRED')` (пин-тест на push и pull);
- X-Client-Version: bare-семвер, push-only, `v` снимается, невалидное
  значение не ломает push.