---
type: plan
status: proposed
date: 2026-12-17
tags: [plan, userdata, adr-030, identity, uuid, sync, client, phase-1]
---

# ADR-030 Фаза 1 — Клиентская идентичность (modules/userdata): план реализации

## Статус выполнения (live-трекер, обновляется агентом на каждом шаге)

| Задача | Статус | Результат |
|---|---|---|
| Task 1: UUIDv7-генератор + CSPRNG-провайдер | ✅ | `1e2f930` — `src/uuid.ts` + barrel; +8 тестов (204/204) |
| Task 2: Store-wiring — profileId v7 | ✅ | `b204275` — инъекция `uuidProvider` + `nextEntityId`; +7 (211/211) |
| Task 3: Device UUID — генерация + персист | ✅ | `75ecd39` — `DEVICE_ID_META_KEY` + `ensureDeviceId`; +3 (214/214) |
| Task 4: DEVICE_UNKNOWN hold | ✅ | `f59e76b` — hold `'deviceUnknown'` + `releaseDeviceHold`; +4 (218/218) |
| Task 5: creation-op не удаляется молча + pending reconciliation | ✅ | `4a2711f` — pending + sim NAME_TAKEN-гейт; +6 (224/224) |
| Task 6: resolveReconciliation — map | ✅ | `23fc5df` — re-key в одном tx + sim dataEpoch-штамп; +5 (229/229) |
| Task 7: resolveReconciliation — rename | ✅ | `9bd83d1` — rename-путь + `nextOpId` + `appendAuditTrail`; +5 (234/234) |
| Task 8: awaitingEpoch — эскалация видима | ✅ | `89262fa` — `PushOutcome.awaitingEpoch`; +3 (237/237) |
| Финал: полный прогон, окончания строк, отчёт | ✅ | 237/237 (15 файлов), typecheck/build/lint чистые; 14 файлов CRLF/no-BOM; wire-контракты не тронуты; отчёт adr030-001 |
| push/PR/merge | ✅ | PR #55 смержен 2026-12-17: merge `34a7ff4`, head `285ecb2`, ветка сохранена; 4 раунда ревью (все findings исправлены), 30/30 тредов resolved, CI green; финал 276/276 тестов (16 файлов), typecheck/lint чистые |

> **For agentic workers:** REQUIRED SUB-SKILL: superpowers:subagent-driven-development
> (рекомендуется) или superpowers:executing-plans. Шаги — чекбоксы (`- [ ]`).

**Goal:** Реализовать фазу 1 ADR-030 (утверждён 2026-12-16; владелец: вариант А по всем
Q1–Q11 + Amendment 1 F1–F4) — client-only идентичность в `modules/userdata` БЕЗ изменения
сервера и wire-контрактов: UUIDv7 для Entity/Device UUID, инжектируемый CSPRNG-провайдер
с fail-closed, `DEVICE_UNKNOWN`-hold и первоклассный reconciliation-поток (ADR-020 §16).
Закрывает failure-mode Finding E (CodeRabbit PR #51 Major, тред
`PRRT_kwDOWGLb7M7E7v7w` — намеренно OPEN как трекер до landing этой фазы): creation-op
дефолтного профиля устройства НИКОГДА не удаляется молча, dependent op'ы получают статус
и эскалацию вместо бесконечного тихого ожидания, bootstrap с пустым snapshot — легален.

**Architecture:** (1) Новый чистый модуль `src/uuid.ts` — own UUIDv7 (RFC 9562, ~20–40 строк,
без зависимостей — Q5) поверх инжектируемого CSPRNG-источника; fail-closed без провайдера
(F3; `Math.random` для identity недопустим — только correlation-ids, что живёт ВНЕ этого
модуля: `core/engine-manager/src/event-bridge.ts` + `apps/mobile/src/platform/uuid.ts` —
прецедент паттерна, НЕ хук userdata). (2) `UserDataStore` получает инъекцию
`uuidProvider` (паттерн существующего `randomId?`, store.ts:492) и метод `nextEntityId()`;
`profileId` генерируется v7, opId остаётся v4 (Q4). (3) Device UUID (v7) персистится в
device-local meta (`ensureDeviceId`), не синизируется (DEVICE_LOCAL_STORES). (4) pushQueue
получает два hold-кодa: `deviceUnknown` (F4: op'ы живут в outbox до регистрации устройства)
и `reconciliation` (PROFILE_NAME_TAKEN на creation-op дефолтного профиля → pending-решение
в meta вместо silent drop). (5) Новый `src/reconcile.ts` — контекст подтверждения +
resolve-решения map/rename по ADR-020 §16 (ре-кей, штамп epoch, аудит-лог, атомарные
транзакции). Wire-контракты (`SyncApi`/`PushRequest`/ответы) НЕ меняются — фаза 1
backward-compatible (ADR-030 «Implementation / Migration» п.1).

**Tech Stack:** TypeScript, модуль `@omp/userdata` v0.1.0 (приватный — ноль внешних
потребителей; изменения внутренних типов безопасны), vitest 4.1.12 + fake-indexeddb 6
(реальный `UserDataStore`, инъекция SyncApi-фейков, `SyncServerSim`). Новых зависимостей нет.

**Spec:** ADR-030 (`docs/knowledge/11-ADR/ADR-030 Offline-First Identity Model.md` —
авторитет: D1–D7, Q1–Q11, Amendment 1 F1–F4, «Implementation / Migration»);
ADR-020 §16 (строки 117–215 — reconciliation: map/rename/fallback, судьба op'ов,
familyVisible-consent rounds 8–16); `docs/knowledge/06-Backend/User Data and Sync.md`
(правила 14–16; consent-контракт :283-308/:384-391/:644-658 — серверная часть НЕ
реализована, follow-up №1); мастер-план 4.4–4.8, follow-up #3 (строка 218).

## Верифицированные предпосылки (HEAD `6fd0e89`, проверено 2026-12-17 senior'ом)

| Якорь | Местоположение |
|---|---|
| plain-rejection путь (drop op + logRejection + ack) | `sync/pushQueue.ts:481-492` (в ADR :392-403 — сместился) |
| reject-коды с выделенной обработкой | `pushQueue.ts:66-67` (CONSENT, STALE_EPOCH); ветки :457-462, :464-479 |
| epoch-wait | `pushQueue.ts:209` (EPOCH_SCOPED_ENTITIES), :212-214 (awaitingProfileEpoch), :193-201 (isPushable), :242-292 (stampAwaitingProfileEpochs) |
| resyncRequired (409) | `pushQueue.ts:354` |
| hold-release паттерн | `store.ts:772-774` — `attachConsentToken`: `updateOutboxOp(opId, { consentToken, hold: undefined })` |
| hold для нового решения | `store.ts:885-906` — `holdOpForNewDecision(opId, hold, snapshotApprovalEpoch)` |
| resolveHeldOp keep/discard | `store.ts:795+` (discard → `ackOps([opId])` — существующий примитив «локально удалить op») |
| profileId v4 | `profiles.ts:233` (`randomId()`); helper :73-81 (throw `INVALID_INPUT`, без fallback) |
| ensureFirstProfile | `profiles.ts:185-194` (идемпотентен: existing[0] → return) |
| profile create-op (без intent) | `profiles.ts:146-155` (`profileOp`), tx `['profiles','outbox','meta']` :242-245 |
| opId: инъекция + default | `store.ts:492` (`randomId?`), :518-528 (default v4/throw); вызовы :592, :626, :1256 |
| bounded rejection log (cap 50) | `store.ts:138` (REJECTED_LOG_MAX), :1137-1151 (logRejection/listRejectedLog) |
| OpHold | `types.ts:101-104` — `'consent' \| 'staleEpoch' \| 'revivalConflict'` |
| PushOutcome | `pushQueue.ts:83-109` (held/rejected/deferred/...; `emptyOutcome` :111+) |
| deviceId — вход снаружи end-to-end | `engine.ts:52-54` → `pushQueue.ts:72, :305, :343`; генерации deviceId и DEVICE_UNKNOWN — 0 hits в модуле |
| meta-ключи (device-local) | `store.ts:39-72` (syncCursor/syncGeneration/syncState/rejectedLog/...); `schema.ts:156-161` DEVICE_LOCAL_STORES |
| Profile: НЕТ maturityRating/pinHash | `types.ts:244-261` (поля ADR-плана ещё не существуют — не добавлять) |
| uuidProvider/uuid.ts репозитория | `core/engine-manager/src/event-bridge.ts:21-66`, `apps/mobile/src/platform/uuid.ts:1-18` — correlation-ids event-bridge, ВНЕ modules/userdata |
| коды ошибок | `errors.ts:8-32` — 11 стабильных кодов (INVALID_INPUT, PROFILE_NAME_TAKEN, PROFILE_NOT_FOUND, ...) |
| IDB schema | `schema.ts:40` DB_SCHEMA_VERSION=2; meta — открытый KV (новые ключи БЕЗ миграции) |
| тест-инфраструктура | 196/196 (13 файлов); vitest без конфига; fake-indexeddb per-test `new IDBFactory()`; two-device паттерн `deviceSync.test.ts:85-103`; `simServer.testutil.ts` (reject-точки :227, :247, :249, :280) |
| окружение | pnpm workspace 12.26.0; baseline-прогон после `pnpm install` в корневом каталоге (fake-indexeddb отсутствовал в store — восстановлен, lockfile не тронут) |

## Проверить перед стартом (неизвестные — открыть раньше, чем писать код)

- [x] `updateOutboxOp` (`store.ts:745+`): патч `{ hold: undefined }` ОЧИЩАЕТ hold
  (attachConsentToken полагается на эту семантику — подтвердить чтением тела).
- [x] `SyncServerSim.push`: обработка profile-опов — есть ли rejected
  `PROFILE_NAME_TAKEN` при коллизии имён и выдаётся ли `dataEpoch` серверному профилю
  (реальный сервер: sync.go:1125-1138 — case-insensitive уникальность; dataEpoch
  server-assigned, types.ts:250-256). E2E фазы 1 требует обоих; при отсутствии —
  минимальное расширение sim (testutil, из build исключён).
- [x] Состав entityKey для profile-scoped сущностей (progress/watchlist/favorites/
  ratings/prefs — композитные ключи; history/lists — поле profileId): посмотреть
  `sync/conflicts.ts`, `sync/pull.ts`, `simServer.testutil.ts` ДО написания ре-кея.
- [x] Существующие тесты с literal-assertions на profileId (profiles.test.ts,
  deviceSync*.test.ts): после profileId→v7 перевести на динамическое чтение (НЕ ослабляя
  assertions — правило «без ослабления CI/тестов»).
- [x] Окончания строк файлов модуля: LF (подтвердить байтовым чеклом при первой правке).

## Global Constraints

- TDD в каждой задаче: RED (падающий тест) → GREEN → полный прогон пакета. На каждую
  задачу: `npm test` + `npm run typecheck` в `modules/userdata` → PASS. Baseline: 196/196.
- Без новых зависимостей (Q5); без ослабления CI/тестов/линта; wire-контракты
  (`SyncApi`, `PushRequest`, `PushResponse`, `PullResponse`, `BootstrapResponse`) НЕ
  меняются — фаза 1 backward-compatible (ADR-030 «Implementation» п.1: «сервер не меняется»).
- opId остаётся v4 (Q4); Device/Entity UUID — v7 (D4.1); `Math.random` для identity
  недопустим (F3 — только correlation-ids, вне этого модуля).
- fail-closed: нет CSPRNG-провайдера → ошибка создания identity (F3), без тихого fallback.
- Текстовые файлы: UTF-8 без BOM; модуль — LF, план/спека — CRLF; байтовый протокол правок
  существующих файлов (диагноз → hex → запись → побайтовая верификация).
- Коммиты: conventional, English, без Co-Authored-By; по одному коммиту на задачу.
  push/PR/merge — ТОЛЬКО с явного разрешения владельца.
- Scope: `modules/userdata/**` + этот план (live-трекер). Находки вне scope — в отчёт
  (Follow-ups), не в код.
- Reporting obligation (PROTOCOL.md): по завершении/блоке/провале — отчёт
  `.opencode/coordination/board/reports/adr030-001-report.md` (секции Result / Evidence /
  Deviations / Blockers / Follow-ups) + статус задачи на доске + сводка в harness-сессию.
  Молчание = нарушение протокола.

## Задачи

### Task 1. UUIDv7-генератор + CSPRNG-провайдер

**Файлы:** новый `src/uuid.ts`, новый `src/uuid.test.ts`; `src/index.ts` (barrel).

API (`src/uuid.ts`):

```ts
/** Заполняет dest криптографически стойкими случайными байтами (CSPRNG). */
export type UuidRandomSource = (dest: Uint8Array) => void;

export interface CreateUuid7Options {
  /** CSPRNG-источник; обязателен; fail-closed при отсутствии (ADR-030 D4.1/F3). */
  randomSource: UuidRandomSource;
  /** Часы в миллисекундах; инъекция для детерминированных тестов; default Date.now. */
  now?: () => number;
}

/** UUIDv7 (RFC 9562): 48-bit unix_ts_ms | ver=7 | rand_a(12) | var=10 | rand_b(62).
 *  Монотонен внутри миллисекунды (инкремент 74 бит rand_a||rand_b; overflow → +1 ms). */
export function createUuid7(options: CreateUuid7Options): () => string;

/** Дефолтный CSPRNG-источник поверх crypto.getRandomValues (secure context).
 *  Fail-closed: нет getRandomValues → UserDataError('INVALID_INPUT'); БЕЗ Math.random. */
export function resolveCsprngSource(): UuidRandomSource;

/** Лазовый мемоизированный дефолтный генератор v7; бросает при первом вызове без CSPRNG. */
export function defaultUuid7(): () => string;
```

Алгоритм: 16 байт — bytes[0..5] = unix_ts_ms big-endian; bytes[6] = 0x70 | (rand_a >> 8);
bytes[7] = rand_a & 0xff; bytes[8] = 0x80 | (rand_b >> 56...); rand_b — оставшиеся 62 бита;
hex lowercase `8-4-4-4-12`. Монотонность: `ms = Math.max(now(), lastMs)`; при том же ms —
74-битный счётчик (rand_a||rand_b) инкрементируется на 1; при overflow счётчика — ms+1 и
свежие случайные биты. `defaultUuid7()` строит `createUuid7({ randomSource:
resolveCsprngSource() })` при первом вызове и мемоизирует результат.

Шаги:

- [x] RED — `src/uuid.test.ts` (каждая проверка — отдельный `it`):
  - формат: `/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/`
    (version-нимбл 7, variant-биты 10xx);
  - timestamp: фиксированный `now` → декодированные первые 48 бит == ms;
  - монотонность внутри 1 ms: фикс. now + фикс. источник → 1000 id строго возрастают
    (лексикографически == побайтово, т.к. layout big-endian);
  - откат часов: `now` уменьшается → id всё равно возрастают, timestamp не уменьшается;
  - случайность: реальный источник (`resolveCsprngSource`) → 10 000 id без дублей;
  - fail-closed: `vi.stubGlobal('crypto', undefined)` → `resolveCsprngSource()` и
    `defaultUuid7()` бросают `UserDataError` с кодом `INVALID_INPUT`
    (+ `vi.unstubAllGlobals()` в cleanup);
  - нет Math.random: `vi.spyOn(Math, 'random')` → throw → генерация работает;
  - детерминизм: один и тот же фикс. источник+часы → идентичные последовательности.
- [x] GREEN — реализовать `src/uuid.ts`; в `src/index.ts` добавить
  `export * from './uuid.js';`.
- [x] Verify: `npm test` (196 baseline + новые — зелёные), `npm run typecheck`.
- [x] Commit: `feat(userdata): add UUIDv7 generator with injectable CSPRNG provider (ADR-030 D4.1/F3)`.

### Task 2. Store-wiring — Entity UUID v7 (profileId)

**Файлы:** `src/store.ts`, `src/profiles.ts`, `src/store.test.ts`, `src/profiles.test.ts`.

Решения:

- `UserDataStoreOptions` += `uuidProvider?: () => string` — «генератор Entity UUID (v7);
  инжектируется из composition root; default — UUIDv7 поверх crypto.getRandomValues,
  fail-closed при его отсутствии (ADR-030 D4.1/F3)».
- Поле `#uuidProvider = opts.uuidProvider ?? defaultUuid7()` (default линеен: бросает при
  первом вызове, не при конструировании — паттерн существующего `#randomId`).
- Новый публичный метод `nextEntityId(): string` → `this.#uuidProvider()`.
- `profiles.ts` `createProfileInternal` (:233): `profileId: randomId()` →
  `profileId: store.nextEntityId()`. `profileOp` (:148) и все opId — БЕЗ ИЗМЕНЕНИЙ (v4, Q4).
- `randomId()`-хелперы в profiles/torrents/mediaLinks остаются (opId v4).
- Миграция НЕ нужна (D4.2: существующие v4 валидны; сервер версию не навязывает; ноль
  потребителей; ajv-formats принимает любую версию — проверено в ADR Context).

Шаги:

- [x] RED — `store.test.ts`: `nextEntityId` с инъекцией `uuidProvider: () => 'fixed-v7'`
  → возвращает его; default-путь → v7-формат (regex из Task 1); fail-closed
  (`vi.stubGlobal('crypto', undefined)`) → `UserDataError('INVALID_INPUT')`;
  spy на Math.random (throw) → `nextEntityId` работает.
- [x] RED — `profiles.test.ts`: `ensureFirstProfile` → profileId соответствует v7-формату (default)
  и == инъекции (через `uuidProvider`); opId в outbox — v4-формат
  (`-4[0-9a-f]{3}-`); существующие тесты-профили зелёные (literal-assertions на profileId,
  если есть — перевести на динамическое чтение, см. «Проверить перед стартом»).
- [x] GREEN — правки store.ts/profiles.ts по решениям выше.
- [x] Verify: `npm test` (весь пакет), `npm run typecheck`.
- [x] Commit: `feat(userdata): generate profile ids as UUIDv7 via injectable provider (ADR-030 D4.1)`.

### Task 3. Device UUID — генерация + персист

**Файлы:** `src/store.ts`, `src/store.test.ts`.

Решения (ADR-030 D1 строка 5, D3.1): device UUID — device-local record в meta, НЕ
синизируется (meta входит в DEVICE_LOCAL_STORES — существующий гейт). Генерация — v7
через `nextEntityId()`. Регистрация на сервере — фаза 3 (endpoint'а ещё нет).

- `const DEVICE_ID_META_KEY = 'deviceId';` (meta; doc-комментарий: Device UUID v7,
  device-local, never synced — ADR-030 D3.1).
- Метод `async ensureDeviceId(): Promise<string>` — прочитать meta `deviceId`; если строка
  → вернуть; иначе `nextEntityId()` → записать meta → вернуть. Идемпотентен (D3.4: тот же
  UUID = то же логическое устройство; переустановка → новый UUID — новый store/очистка meta).

Шаги:

- [x] RED — `store.test.ts`: первый вызов → v7-формат + персист (НОВЫЙ экземпляр store на
  том же factory → тот же id); повторный вызов → идентичен; fail-closed прокидывается
  (crypto stub undefined → throw, в meta ничего не записано); device id НЕ попадает в
  export/sync-выгрузку (повторить паттерн device-local-тестов export.test.ts /
  deviceSyncProfilesTorrents.test.ts).
- [x] GREEN — `DEVICE_ID_META_KEY` + `ensureDeviceId` в store.ts.
- [x] Verify: `npm test`, `npm run typecheck`.
- [x] Commit: `feat(userdata): persist device UUID (v7) in device-local meta (ADR-030 D3.1)`.

### Task 4. DEVICE_UNKNOWN hold

**Файлы:** `src/types.ts`, `src/sync/pushQueue.ts`, `src/store.ts`,
`src/sync/simServer.testutil.ts`, `src/sync/pushQueue.test.ts`.

Решения (ADR-030 D5.2 + Amendment 1 F4; серверный код появится в фазе 3 — клиентская
обработка dormant и sim-тестируема; rollout version-gated — серверная часть фазы 3):

- `types.ts`: `OpHold` += `| 'deviceUnknown'` (комментарий: DEVICE_UNKNOWN — hold до
  успешной регистрации устройства, ADR-030 D5.2/F4).
- `pushQueue.ts`: `const DEVICE_UNKNOWN_REJECTION = 'DEVICE_UNKNOWN';` (:68, рядом с
  CONSENT/STALE_EPOCH). В ветке rejected — НОВАЯ ветка после STALE_EPOCH (:479), ДО plain
  (:481), зеркально consent-ветке (:457-462):
  `updateOutboxOp(op.opId, { hold: 'deviceUnknown', lastError: code })` +
  `outcome.held.push({ opId, hold: 'deviceUnknown' })` + `continue` — op НЕ акается,
  НЕ дропается, logRejection НЕ пишется (F4: silent drop недопустим).
- `store.ts`: `async releaseDeviceHold(opId: string): Promise<void>` —
  `updateOutboxOp(opId, { hold: undefined })` (зеркало `attachConsentToken` :772-774);
  doc: «освобождает hold после успешной регистрации устройства (ADR-030 F4); следующий
  раунд пушит op заново».
- `simServer.testutil.ts`: поле `readonly registeredDevices = new Set<string>()` +
  метод `registerDevice(id)` + опция `rejectUnknownDevice?: boolean` (default false —
  существующие тесты не затронуты); в `push`: если опция включена и `req.deviceId` не в
  set — ВСЕ op'ы ответа `{ status: 'rejected', code: 'DEVICE_UNKNOWN' }` (per-op reject —
  как у реального сервера, Q2).

Шаги:

- [x] RED — `pushQueue.test.ts`:
  - DEVICE_UNKNOWN → op в hold `deviceUnknown`: остаётся в outbox (readPushSnapshot),
    `outcome.held` содержит его, `listRejectedLog()` ПУСТ (F4-регрессия: не plain-путь);
  - held op не перепосылается: второй `pushPending` (тот же rejecting api) → `pushed: 0`;
  - `releaseDeviceHold(opId)` → следующий `pushPending` (принимающий api) → op applied,
    held пуст;
  - two-device sim: устройство B без регистрации (rejectUnknownDevice) → creation-op в
    hold; `registerDevice` + release → op applied.
- [x] GREEN — правки по решениям выше.
- [x] Verify: `npm test` (включая существующий plain-rejection тест :503-528 — зелёный),
  `npm run typecheck`.
- [x] Commit: `feat(userdata): hold ops on DEVICE_UNKNOWN rejection (ADR-030 D5.2/F4)`.

### Task 5. creation-op не удаляется молча + pending reconciliation

**Файлы:** `src/types.ts`, `src/sync/pushQueue.ts`, `src/store.ts`, `src/profiles.ts`,
`src/errors.ts`, новый `src/reconcile.ts` (каркас), `src/sync/simServer.testutil.ts`,
тесты: `src/sync/pushQueue.test.ts`, новый `src/reconcile.test.ts` (каркас).

Решения (ADR-030 D2.3/D2.4/D6.2a + F1; ADR-020 §16 строки 120-145):

- Триггер reconciliation = reject `PROFILE_NAME_TAKEN` на creation-op дефолтного профиля
  устройства (D2.3). Дефолтный профиль помечается device-local meta-ключом
  `defaultProfileId` (устанавливает `ensureFirstProfile`; идемпотентно, self-heal для
  установок без ключа). Прочие профили — обычный add: plain-путь БЕЗ ИЗМЕНЕНИЙ (правило 14:
  приложение предлагает переименование; D2.4).
- `types.ts`: `OpHold` += `| 'reconciliation'`; новый тип:

```ts
/** Pending reconciliation of the device default profile (ADR-020 §16 / ADR-030 D2.3). */
export interface PendingReconciliation {
  /** Id of the held creation-op. */
  opId: string;
  /** Local (device-generated) profile UUID. */
  localProfileId: string;
  /** Local profile name that collided. */
  localName: string;
  /** Epoch-ms when the rejection was recorded. */
  rejectedAt: number;
}
```

- `store.ts`: `DEFAULT_PROFILE_META_KEY = 'defaultProfileId'`,
  `PENDING_RECONCILIATION_META_KEY = 'pendingReconciliation'` (meta, device-local, без
  миграции) + аксессоры: `setDefaultProfileId(profileId)`, `getDefaultProfileId()`,
  `setPendingReconciliation(p)`, `getPendingReconciliation()`, `clearPendingReconciliation()`.
- `profiles.ts` `ensureFirstProfile` (:185-194): после получения/создания профиля —
  `if ((await store.getDefaultProfileId()) === undefined) await store.setDefaultProfileId(profile.profileId)`.
  Поведение создания не меняется.
- `pushQueue.ts`: `const NAME_TAKEN_REJECTION = 'PROFILE_NAME_TAKEN';` — новая ветка
  после DEVICE_UNKNOWN, до plain: если `op.entity === 'profile'` И
  `op.entityKey === await store.getDefaultProfileId()` → `updateOutboxOp(hold:
  'reconciliation', lastError: code)` + `setPendingReconciliation({ opId, localProfileId:
  op.entityKey, localName: op.fields['name'] (string | ''), rejectedAt: nowMs })` +
  `outcome.held.push(...)` + `continue`. Иначе — plain (существующее поведение).
- `errors.ts`: += `'RECONCILIATION_NOT_PENDING'` (resolve без pending — гонка/ошибка
  вызова; коды стабильны для UI/telemetry — конвенция errors.ts).
- `src/reconcile.ts` (каркас этой задачи; resolve — Tasks 6-7):

```ts
export interface ReconciliationCandidate {
  profileId: string;
  name: string;
  familyVisible: boolean;
  dataEpoch?: string;
}

/** Контекст для UI-подтверждения (ADR-020 §16 round 8: пользователь видит familyVisible
 *  цели до подтверждения маппинга — CWE-200). */
export interface ReconciliationContext {
  pending: PendingReconciliation;
  localProfile: Profile | undefined;
  /** Серверный профиль с тем же именем (map-кандидат §16a): dataEpoch известен
   *  (server-confirmed), не deleted, ≠ localProfileId, имя совпадает case-insensitive. */
  nameCandidate: ReconciliationCandidate | undefined;
  /** Все прочие server-confirmed личные профили (fallback-выбор §16b). */
  candidates: ReconciliationCandidate[];
}

export async function getReconciliationContext(
  store: UserDataStore,
): Promise<ReconciliationContext | undefined>; // undefined — нет pending
```

- `simServer.testutil.ts`: profile creation-op при коллизии имени с живым серверным
  профилем (case-insensitive) → `{ status: 'rejected', code: 'PROFILE_NAME_TAKEN' }`
  (семантика реального сервера sync.go:1125-1138; см. «Проверить перед стартом»).

Шаги:

- [x] RED — `pushQueue.test.ts`:
  - default creation-op + sim NAME_TAKEN → `outcome.held` = [{opId, hold:
    'reconciliation'}]; op остаётся в outbox; `listRejectedLog()` ПУСТ (никогда молча);
    `getPendingReconciliation()` == { opId, localProfileId, localName, rejectedAt };
  - НЕ-default profile op + NAME_TAKEN (sim-коллизия с другим именем) → plain-путь
    НЕИзменён: op дропнут, log-запись есть (регрессия scope D2.4);
  - повторный reject при уже существующем pending → pending перезаписан (тот же op),
    hold сохранён.
- [x] RED — `reconcile.test.ts` (каркас): контекст с pending → { pending, localProfile,
  nameCandidate (тот же имя + dataEpoch), candidates }; тот же имя НО без dataEpoch → не
  кандидат; нет pending → undefined.
- [x] GREEN — правки по решениям выше.
- [x] Verify: `npm test`, `npm run typecheck`.
- [x] Commit: `feat(userdata): never silently drop default-profile creation ops; pending reconciliation (ADR-030 D2.3/D6.2a)`.

### Task 6. resolveReconciliation — map

**Файлы:** `src/reconcile.ts` (основной объём), `src/reconcile.test.ts`, при необходимости
`src/sync/simServer.testutil.ts` (dataEpoch при применении profile-опов — см. «Проверить
перед стартом»).

API (в `reconcile.ts`; barrel через index.ts):

```ts
export type ReconciliationDecision =
  /** Явное подтверждение пользователя: ре-кей локальных данных на серверный
   *  профиль (§16a подтверждение кандидата / §16b явный выбор из списка). */
  | { kind: 'map'; serverProfileId: string }
  /** Пользователь переименовывает: creation-op заменяется новым под новым именем
   *  (§16c) — реализация в Task 7. */
  | { kind: 'rename'; newName: string };

export interface ReconciliationResult {
  kind: 'map' | 'rename';
  /** map: выживший серверный UUID. rename: локальный UUID (не меняется). */
  effectiveProfileId: string;
  /** Op'ы, удалённые локально как часть явного решения (creation-op, profile-update op'ы). */
  droppedOpIds: string[];
  /** Op'ы, переприсоединённые/отштампованные и готовые к пушу. */
  rekeyedOpIds: string[];
}

export async function resolveReconciliation(
  store: UserDataStore,
  decision: ReconciliationDecision,
): Promise<ReconciliationResult>;
```

MAP-путь (атомарно — одна IDB-транзакция поверх затронутых сторов, паттерн
`createProfileInternal` :242-245 / delete-cascade profiles.ts:352-360):

1. Прочитать pending (нет → `UserDataError('RECONCILIATION_NOT_PENDING')`; ничего не
   меняем). Валидировать цель (map): профиль существует, не deleted, `dataEpoch` —
   строка (server-confirmed), ≠ localProfileId; иначе `PROFILE_NOT_FOUND` /
   `INVALID_INPUT` (конвенция errors.ts); ничего не меняем.
2. Ре-кей записей (ADR-020 §16 строки 191-201):
   - `progress`/`watchlist`/`favorites`/`ratings`/`prefs` (profileId в композитном ключе):
     ключи с localProfileId → переставляются под serverProfileId. Конфликт ключа
     (локальная запись с тем же ключом уже есть — серверная, доставленная pull'ом):
     серверная версия побеждает, локальный дубль отбрасывается (LWW / сервер — арбитр).
   - `history` (ключ eventId) / `lists` (ключ listId): обновляется ТОЛЬКО поле profileId,
     ключ записи сохраняется.
   - `listItems` — БЕЗ ИЗМЕНЕНИЙ (ключ (listId, mediaType, tmdbId), владелец резолвится
     через родительский список); `torrents`/`torrentMediaLinks` — БЕЗ ИЗМЕНЕНИЙ
     (account-level). Состав entityKey profile-scoped op'ов — по факту кода
     («Проверить перед стартом»).
3. Outbox:
   - held creation-op (pending.opId) → удалить локально + аудит-запись
     `logRejection({ ..., code: 'RECONCILED_MAPPED' })` (bounded-лог как audit trail;
     удаление — явное решение пользователя, НЕ молчаливое — D6.2a/F1: placeholder-правило
     §16 применяется ТОЛЬКО к исходу reconciliation);
   - profile-update op'ы под localProfileId (entity 'profile', entityKey == localProfileId,
     opId ≠ pending.opId) → удалить локально + та же аудит-запись (§16 round 7:
     серверный профиль — авторитет по своим полям);
   - placeholder progress/history op'ы (profileDataEpoch == undefined, профиль ==
     localProfileId) → отштамповать current `dataEpoch` серверного профиля (§16 round 15)
     → готовы к пушу;
   - прочие op'ы с profileId == localProfileId (fields/ключ) → переприсоединить на
     serverProfileId (в `rekeyedOpIds`).
4. Профиль: локальная запись default-профиля (localProfileId) УДАЛЯЕТСЯ (локальный UUID
   отбрасывается — D2.2/F1; row никогда не синхронизировался, tombstone не нужен).
5. Meta: `activeProfileId` → serverProfileId; `defaultProfileId` → serverProfileId;
   pending Reconciliation ОЧИЩАЕТСЯ.
6. Результат: `{ kind: 'map', effectiveProfileId: serverProfileId, droppedOpIds, rekeyedOpIds }`.

Шаги:

- [x] RED — `reconcile.test.ts`:
  - полный map-матрикс: локальный default + progress-op (без epoch) + history-op (поле
    profileId, без epoch) + list-op + prefs-op + profile-update-op + held creation-op;
    серверный профиль (dataEpoch E, то же имя) → после resolve: ключи progress/
    watchlist/favorites/ratings/prefs под серверным UUID; history/lists — поле обновлено,
    ключи сохранены; profile-update-op и creation-op удалены + аудит `RECONCILED_MAPPED`;
    placeholder-опы отштампованы E; локальный profile-row удалён; activeProfileId/
    defaultProfileId = серверный UUID; pending очищен;
  - stamping разблокирует пуш: после resolve `pushPending` отправляет отштампованные
    progress/history op'ы (FakeSyncApi — push received);
  - конфликт ключа: серверная версия побеждает (локальный дубль отброшен);
  - валидация: нет pending → `RECONCILIATION_NOT_PENDING`; цель deleted/нет/dataEpoch нет/
    == local → throw, состояние НЕ изменено (pending цел, op в hold);
  - E2E two-device (регрессия Finding E): A оффлайн — ensureFirstProfile + putProgress
    (без epoch); B пушит профиль «Мой профиль» → applied; A пушит → sim rejects
    NAME_TAKEN → hold + pending; `getReconciliationContext` → nameCandidate = профиль B;
    resolve map → A тянет (pull) профиль B (dataEpoch E) — опц. порядок: pull до resolve;
    A пушит → progress под UUID B → applied; outbox A пуст. (Если sim не выдаёт dataEpoch
    — минимальное расширение sim, см. «Проверить перед стартом».)
- [x] GREEN — реализация map-пути в `reconcile.ts`.
- [x] Verify: `npm test` (весь пакет), `npm run typecheck`.
- [x] Commit: `feat(userdata): reconciliation map decision — re-key local data to the server profile (ADR-020 §16)`.

### Task 7. resolveReconciliation — rename

**Файлы:** `src/reconcile.ts`, `src/reconcile.test.ts`, `src/profiles.ts` (экспорт
констант валидации имени — DRY).

Решения (§16c; ADR-030 D2.3c; F1: UUID дефолтного профиля пушится — НЕ placeholder):

- Валидация newName: правила createProfile (длина PROFILE_NAME_MIN..MAX = 1..40 —
  constants profiles.ts:31-32, экспортнуть; trim/символы — по факту кода profiles.ts);
  серверная коллизия: newName совпадает (case-insensitive) с server-confirmed профилем
  (dataEpoch известен, не deleted, ≠ localProfileId) → throw `PROFILE_NAME_TAKEN`
  (UI переспрашивает; состояние НЕ меняется).
- Атомарно (одна транзакция `['profiles','outbox','meta']`, паттерн createProfileInternal):
  1. локальный profile-row: name → newName (+ updatedAt по конвенции модуля);
  2. held creation-op удалить (аудит-код `RECONCILED_RENAMED`);
  3. НОВЫЙ creation-op: новый opId v4 (новый публичный метод store `nextOpId(): string` —
     обёртка `#randomId`; Q4: opId остаётся v4), entityKey == локальный UUID (тот же
     профиль, имя другое), fields == обновлённый профиль, очередь — по существующему
     паттерну queueOrder/putOpWithQueueOrder;
  4. pending очистить.
- Результат: `{ kind: 'rename', effectiveProfileId: localProfileId, droppedOpIds:
  [oldOpId], rekeyedOpIds: [newOpId] }`.
- Дальнейший цикл (существующий код, без изменений): новый op пушится (F1 — не
  placeholder) → applied → pull доставляет dataEpoch → `stampAwaitingProfileEpochs`
  (:242-292) разблокирует placeholder progress/history op'ы.
- Fallback-выбор (§16b) — отдельной функции НЕ требует: `getReconciliationContext`
  (Task 5) уже возвращает `candidates`; resolve map с явно выбранным serverProfileId
  покрывает (b). (YAGNI.)

Шаги:

- [x] RED — `reconcile.test.ts`:
  - happy: pending + локальный профиль → resolve rename 'Мой профиль 2': row
    переименован; старый op удалён + аудит `RECONCILED_RENAMED`; новый op существует
    (entityKey == локальный UUID, fields.name == новый, opId ≠ старого, v4-формат);
    pending очищен; результат корректен;
  - rename → push: новый op applied в sim (нет коллизии); pull доставляет профиль;
  - коллизия: newName == server-confirmed имя → throw `PROFILE_NAME_TAKEN`, состояние
    НЕ изменено (pending цел, op в hold);
  - валидация: пустое/слишком длинное имя → throw; нет pending →
    `RECONCILIATION_NOT_PENDING`.
- [x] GREEN — rename-путь + `store.nextOpId()` + экспорт констант имени из profiles.ts.
- [x] Verify: `npm test`, `npm run typecheck`.
- [x] Commit: `feat(userdata): reconciliation rename decision (ADR-020 §16)`.

### Task 8. awaitingEpoch — эскалация видима

**Файлы:** `src/sync/pushQueue.ts`, `src/sync/pushQueue.test.ts`.

Решения (ADR-030 D6.2b: «op'ы, ждущие epoch профиля, получают пользовательский статус и
эскалацию — тихого бесконечного ожидания нет»): канал статуса — поле раунда пуша.

- `PushOutcome` += `awaitingEpoch: string[]` — «epoch-scoped op'ы (progress/history),
  которые НЕ могут быть отправлены, потому что dataEpoch профиля неизвестен;
  пользовательский статус-канал (ADR-030 D6.2b)». `emptyOutcome` += `awaitingEpoch: []`.
- В `pushPending`: после snapshot (:316) и stampHolds (:323) — для каждого op из
  snapshot, где `awaitingProfileEpoch(op)` И `op.hold === undefined` → opId в
  `outcome.awaitingEpoch`. Поведение пуша НЕ меняется (isPushable уже фильтрует); held-опы
  не дублируются (их канал — `held`).

Шаги:

- [x] RED — `pushQueue.test.ts`:
  - progress-op, профиль без dataEpoch → opId в `outcome.awaitingEpoch`; op НЕ отправлен
    (`pushed: 0` / нет в запросе); hold отсутствует;
  - после появления dataEpoch профиля → op не в списке (отштампован + отправлен);
  - op с hold (consent/staleEpoch/deviceUnknown) → НЕ дублируется в awaitingEpoch.
- [x] GREEN — поле + вычисление.
- [x] Verify: `npm test`, `npm run typecheck`.
- [x] Commit: `feat(userdata): surface epoch-blocked ops in push outcome (ADR-030 D6.2b)`.

### Финал (после Task 8)

- [x] Полный прогон: `npm test` (baseline 196 + все новые — зелёные), `npm run typecheck`,
      `pnpm build` (tsc), `pnpm lint` — всё чистое.
- [x] Окончания строк: байтовый чек всех изменённых файлов (модуль — LF, план — CRLF,
      без BOM, UTF-8 валиден).
- [x] Wire-контракты не изменились: diff `types.ts` — только OpHold/PendingReconciliation
      (локальные типы), SyncApi/PushRequest/PushResponse/PullResponse/BootstrapResponse —
      без изменений.
- [x] Live-трекер этого плана заполнен (коммиты, счётчики тестов по задачам).
- [x] Отчёт `.opencode/coordination/board/reports/adr030-001-report.md`
      (Result / Evidence / Deviations / Blockers / Follow-ups) + статус adr030-001 на доске
      + сводка senior'у. Senior верифицирует каждый коммит (тесты+typecheck) до следующего.
- [x] push/PR — выполнено 2026-12-17 (разрешение владельца): ветка
      `feat/adr030-phase1-client-identity`, один PR на всю фазу 1 (**PR #55**), merge-commit
      (конвенция репозитория), ветка сохранена. Merge: `34a7ff4` (head `285ecb2`); 4 раунда
      ревью закрыты (все findings исправлены + ответы, 30/30 тредов resolved, CI green),
      финал 276/276 тестов. После merge — ответ в тред CodeRabbit #51 (англ.,
      `r4970997914`) со ссылкой на ADR-030 + этот план + PR #55 и resolve — выполнено
      2026-12-17 (секция Consequences ADR-030; доска координации, review-thread
      dispositions).

## Критерии приёмки фазы 1

1. Все 8 задач — TDD (RED зафиксирован до GREEN), по одному коммиту на задачу.
2. Baseline 196/196 сохранён; все новые тесты зелёные; typecheck/build/lint чистые.
3. Wire-контракты не изменились (backward-compatible; сервер не тронут).
4. Finding E-сценарий (E2E two-device, Task 6) закрывается без тихой потери: creation-op
   дефолтного профиля не дропается молча (ни одним путём), dependent op'ы разблокируются
   явным решением пользователя, статус epoch-блока видим.
5. UUIDv7: формат/монотонность/fail-closed покрыты тестами; opId v4 (Q4); Math.random для
   identity отсутствует.
6. Ограничения scope соблюдены: backend/спека/контракты не менялись (фазы 2-3).

## Фазы 2-3 (обзорно — отдельными планами/задачами, НЕ в этом PR)

**Фаза 2 — backend: удаление серверной генерации профиля** (ADR-030 «Implementation» п.2):

Статус: **ВЫПОЛНЕНО 2026-12-18** — PR #57 → merge `5138de7` (head
`f46a082`); детальный план: `docs/superpowers/plans/2026-12-18-userdata-adr030-phase2-backend-plan.md`.

- `backend/internal/userdata/service.go:33-79` — `EnsureFirstProfile` теряет `uuid.New()`
  (:71); advisory-lock (:45) и `ProfileCreation` (:18-21) — ретируются вместе с вызовами;
- `sync.go` — retry-цикл «no live profile» (:2542-2583; в ADR :2038-2051),
  `ErrBootstrapNoLiveProfile` (:195, :2564, :2579-2583, :2669), вызов в `bootstrapOnce`
  (:2597) — удаляются; bootstrap аккаунта с нулём живых профилей → пустой snapshot, без
  ошибки (D6.2c; Q6);
- `handler.go` — publish создания :614-617 (фикс B батча PR #51 — удаляется целиком,
  ADR-030 «Implementation» п.5) и :632-639;
- тесты: bootstrap пустого snapshot; гонка двух устройств (B bootstrap первым → пусто;
  A пушит клиентский профиль → applied); PROFILE_NAME_TAKEN только при реальных коллизиях;
  обновить тесты идемпотентности EnsureFirstProfile (ADR-якоря: service_test.go:128,188,
  238,317; handler_test.go:1079 — перепроверить на HEAD);
- спека `06-Backend/User Data and Sync.md` :141-145 — amend (правило bootstrap-создания →
  client-only; Q1a).

**Фаза 3 — backend: домен устройств** (ADR-030 «Implementation» п.3): endpoint регистрации
устройств; верификация deviceId (per-op `DEVICE_UNKNOWN` reject, D5.2/F4); ротация
`device_token` при повторной регистрации (Q10 — мгновенный отзыв); перенос в другой аккаунт
(F2: `UPDATE devices SET account_id`, глобальный PK `devices.id`); version-gated rollout
(clients-first). Клиентская часть фазы 3: вызов регистрации + `releaseDeviceHold` после
успешной регистрации (примитив готов — Task 4). Контракты identity-полей — ОТДЕЛЬНАЯ задача
(генерация контрактов здесь запрещена — ADR-030 «Implementation» п.3).

**Задача 4.7 (legacy-миграция)** — п.5 решён 2026-12-18 (владелец): задача
отложена до реального cutover / legacy-источника (сейчас нет); при появлении
источника — миграция клиентски (ADR-030 принцип 5), дамп-схема — по контракту
из 7 пунктов («Контракт дампа», Task 4.7 в плане 4.4–4.8). Клиентское создание
первого профиля готово с фазы 1.

## Follow-ups (вне scope фазы 1 — в отчёт, не в код)

1. **Серверный consent-гейт** (`POST /v1/sync/consent` + `PROFILE_VISIBLE_REQUIRES_CONSENT`
   + per-device статус ожидания согласия видимости): спроектирован (06-Backend
   :283-308/:384-391/:644-658; ADR-020 §16 rounds 8-16, CWE-200/CWE-367), в backend НЕ
   реализован (есть только wire-поле `ConsentToken`, sync.go:46). Клиентская hold-ветка
   готова и dormant (pushQueue.ts:457-462 + attachConsentToken). Отдельная задача после
   фаз 1-3 ADR-030.
2. **Проактивный триггер reconciliation** при pull/bootstrap (§16 «при первой
   авторизованной синхронизации»): в фазе 1 триггер — push-reject (ADR-030 D2.3).
   Pull-детект (серверный одноимённый профиль пришёл до reject'а) — решение уровня
   app-wiring/UI; API (`getReconciliationContext`) позволяет запускать проверку из
   sync-цикла приложения.
3. **App-wiring**: `modules/userdata` — ноль внешних потребителей; подключение
   `ensureDeviceId` → SyncEngine, UI reconciliation-флоу (подтверждение map/rename,
   familyVisible — §16 round 8), показ `awaitingEpoch`/`held` — задачи app-слоя
   (Dashboard/mobile), не этого плана.
4. **listId/eventId v7**: генераторы listId (нет в модуле — app-слой) и eventId
   (caller-supplied) при появлении должны использовать v7 через тот же `uuidProvider`
   (D4.1) — напоминание в задаче lists-UI.
5. **Тред CodeRabbit #51** (`PRRT_kwDOWGLb7M7E7v7w`, Finding E): **ЗАКРЫТ 2026-12-17** —
   после merge фазы 1 (PR #55 → `34a7ff4`) опубликован ответ (англ., `r4970997914`) со
   ссылкой на ADR-030 + план + PR #55 и scope-оговоркой (клиентская фаза; backend-фазы
   2–3 — follow-up), тред resolve (проверено: 17/17 resolved).
6. **VCC Brain**: запись состояния фазы 1 после merge (append-only, паттерн vcc-001);
   перестроение индекса — действие владельца (`/vcc-brain:index`).

## Реестр отклонений (deviations)

| Задача | Отклонение от плана | Причина | Решение владельца |
|---|---|---|---|
| — | — | — | — |

(Пусто на момент создания. Любое отклонение — строка здесь + секция Deviations отчёта.)

## Владелец: открытые решения, блокирующие фазы 2-3

- п.5 — формат legacy-дампа (задача 4.7) — ✅ решён 2026-12-18: отложен до
  реального cutover/источника; при появлении — клиентски (ADR-030);
- п.6 — scope device token (задача 4.8 / QR pairing);
- rollout `wipe_generation` после миграции 0006 (спека ~строка 197);
- 4.6 follow-up: FK-гейт link-op с отсутствующим родителем; идемпотентный delete поверх
  tombstoned link.

На фазу 1 ADR-030 эти решения НЕ влияют (сервер не меняется).