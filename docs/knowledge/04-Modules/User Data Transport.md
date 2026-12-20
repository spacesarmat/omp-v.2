---
type: module
id: userdata-transport
status: active
version: 0.1.0
owner:
platforms: [tizen, webos, android, ios, desktop]
tags: [module, userdata, transport]
---

# User Data Transport

## Purpose

HTTP-транспорт клиента user data к backend `/v1/*` API: `/v1/sync/push`,
`/v1/sync/pull`, `/v1/sync/bootstrap` и `/v1/devices/register`. Реализует
transport-контракты `SyncApi` и `DeviceApi` пакета `@omp/userdata` поверх
инжектируемого HTTP-порта (ADR-030, follow-up фазы 3). Пакет:
`modules/userdata-transport` (`@omp/userdata-transport`).

## Scope

- 4 эндпоинта: push/pull/bootstrap/register; тело/параметры — дословно wire-контракт
  из `@omp/userdata` (см. `06-Backend/User Data and Sync.md`).
- Auth: Bearer-токен внедряется провайдером `getToken` (sync или Promise);
  пустой токен → NO_TOKEN fail-fast (порт не дёргается; решение владельца 2026-12-20).
- `X-Client-Version`: ТОЛЬКО push; босой `major.minor.patch`; один ведущий `v`/`V`
  срезается; невалидное значение → заголовок не отправляется (fail-safe: серверный
  гейт верификации устройств деактивируется, push не падает); opts.push
  перекрывает factory-дефолт (`!== undefined`-семантика).
- Маппинг ошибок: 409 `FULL_RESYNC_REQUIRED` → `UserDataError` (сигнал resync для
  `isFullResyncRequired`); прочие не-2xx → `UserDataTransportError` (типизированные
  `status`/`wireCode`/`retryAfterSeconds`); 8 wire-кодов register →
  `DeviceRegistrationTransportError extends DeviceRegistrationError`.
- Валидация формы 2xx-ответов: push/pull/bootstrap — дополнительно `generation`
  (если present) обязан быть числом: строка вроде "0" от кривого прокси триггерила
  бы ложный wipe в движке (`?? 0` + строгое сравнение) → `BAD_RESPONSE`.
- XHR-адаптер `createXhrPort`: Promise-обёртка над XMLHttpRequest, нижний регистр
  ключей заголовков ответа, `responseType = 'text'`, timeout только при `> 0`,
  фабрика XHR инжектируется (тесты без DOM/сети).

## Non-Goals

- Логин и выдача сессий (gap: `SessionStore.Issue` test-only; ADR-005 — следующий шаг).
- Эндпоинты consent/state/devices и WebSocket-транспорт.
- Retry-политика и backoff (задача вызывающей стороны).
- Call-sites в приложении (app wiring — отдельная задача).
- Изменения пакета `modules/userdata` (транспорт его не модифицирует).

## Public Contracts

```ts
// Фабрика клиента
export interface UserDataTransportOptions {
  port: HttpPort;
  getToken: () => string | null | undefined | Promise<string | null | undefined>;
  clientVersion?: string; // дефолт X-Client-Version для push
  baseUrl?: string; // префикс пути всех запросов; по умолчанию '' (same-origin)
}
export interface UserDataTransport extends SyncApi, DeviceApi {}
export function createUserDataTransport(options: UserDataTransportOptions): UserDataTransport;

// Инжектируемый HTTP-порт
export interface HttpPortRequest {
  method: 'GET' | 'POST';
  path: string; // путь с query, напр. '/v1/sync/pull?cursor=0&limit=200&generation=3'
  body?: unknown; // JSON-сериализуемое; отсутствует для GET
  headers?: Record<string, string>;
}
export interface HttpPortResponse {
  status: number;
  bodyText: string;
  headers: Record<string, string>; // ключи в нижнем регистре
}
export interface HttpPort {
  request(req: HttpPortRequest): Promise<HttpPortResponse>;
}

// XHR-адаптер
export interface XhrPortOptions {
  timeoutMs?: number; // 0/отсутствует = без таймаута
  factory?: () => XMLHttpRequest; // инжекция для тестов
}
export function createXhrPort(options?: XhrPortOptions): HttpPort;

// Ошибки
export type TransportErrorCode = 'NETWORK_ERROR' | 'BAD_RESPONSE' | 'NO_TOKEN' | 'HTTP';
export interface UserDataTransportErrorInit {
  cause?: unknown; // ТОЛЬКО отладка: на Chromium 53 no-op
  status?: number;
  wireCode?: string;
  retryAfterSeconds?: number;
}
export class UserDataTransportError extends Error { /* code, status, wireCode, retryAfterSeconds */ }
export class DeviceRegistrationTransportError extends DeviceRegistrationError { /* status, retryAfterSeconds */ }
```

Мапперы (`mapSyncResponseError`, `mapRegisterResponseError`, `parseWireErrorCode`,
`parseRetryAfterSeconds`) — internals пакета, не публичный API.

## Dependencies

- `@omp/userdata: workspace:*` — runtime-импорты `UserDataError`,
  `DeviceRegistrationError`, типы wire-контрактов.
- Ноль внешних зависимостей (policy пакета).

## Events

Нет: транспорт не эмитит событий; результаты возвращаются через Promise.

## Permissions / Capabilities

Сетевой доступ к backend `/v1/*` через инжектированный порт; хранение токена —
зона вызывающей стороны (провайдер `getToken`), транспорт токен не хранит.

## Platform Support

- Tizen 4+ / webOS 4+ (Chromium 53 baseline): без `fetch`, без `async/await`,
  только XHR + Promise; `Error.cause` — no-op (появился ~Chrome 93), поэтому все
  данные для вызывающей стороны — в типизированных полях ошибок.
- Desktop/phone/TV — через тот же порт (XHR доступен везде); адаптеры платформ
  не требуются.
- Проверки на реальных устройствах НЕ выполнены (только unit-тесты с фейковым XHR).

## Data and Migrations

Нет: транспорт stateless; персистентность — зона `@omp/userdata` (IndexedDB)
и backend. Миграций нет.

## Security

- Токен внедряется провайдером; транспорт не логирует и не хранит его.
- NO_TOKEN fail-fast: запрос без токена не отправляется (решение владельца
  2026-12-20); альтернатива (отправить и ждать 401) отвергнута.
- Сообщения ошибок не содержат пользовательских данных (правило модуля).
- `cause` — только отладочный контекст (на Chromium 53 теряется); данные
  (`status`, `wireCode`, `retryAfterSeconds`) — в типизированных полях.
- 409 `FULL_RESYNC_REQUIRED` — единственный код, отображаемый в
  `UserDataError`; любой другой 409 остаётся HTTP-ошибкой (batch не глотается
  как resync).

## Testing

- vitest 4.1.12 (из root node_modules); запуск: `npm test` в
  `modules/userdata-transport` или `pnpm --filter @omp/userdata-transport test`.
- 56 тестов / 3 файла: errors 12, client 36, xhr 8.
- Фейковый порт (записывает вызовы) и фейковый XHR (руками, без jsdom/DOM/сети).
- Регрессия: `modules/userdata` — 299/299 (пакет не изменялся).

## Compatibility and Versioning

- Пакет private, version 0.1.0; семантический версионирование после стабилизации.
- Chromium 53 — минимальная целевая платформа (см. Platform Support).
- Wire-контракт фиксируется пакетами `@omp/userdata` (типы) и backend
  (`backend/internal/userdata/handler.go`).

## Acceptance Criteria

- [x] 4 эндпоинта соответствуют wire-контракту (`@omp/userdata` + spec 06-Backend).
- [x] NO_TOKEN fail-fast без обращения к порту.
- [x] Матрица X-Client-Version: push-only, strip `v`/`V`, fail-safe невалидных.
- [x] 409 FULL_RESYNC_REQUIRED → `UserDataError` (pin Review Focus #1).
- [x] Retry-After/wireCode/status — типизированные поля (не cause).
- [x] XHR-порт: lower-case заголовки, dumb port (non-2xx resolve).
- [ ] App wiring и session-layer — отдельные задачи (вне scope).

## Related ADRs

- ADR-030 — клиентская регистрация устройств и transport-слой (фаза 3).
- ADR-029 — generation gate (wipe detection) в sync-контракте.
- ADR-005 — логин/сессии (production session issuance — следующий шаг).

## Open Questions

- Production session issuance: `SessionStore.Issue` пока test-only; кто и где
  выдаёт токены для `getToken` (зона ADR-005).
- Бюджет `registerLimiter` на клиенте: нужна ли клиентская side-политика
  поверх серверного 429 `retryAfterSeconds`.