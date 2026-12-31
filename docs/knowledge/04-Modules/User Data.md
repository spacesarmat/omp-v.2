---
type: module
id: userdata
status: active
version: 0.1.0
owner:
platforms: [tizen, webos, android, ios, desktop]
tags: [module, userdata, indexeddb, sync]
---

# User Data

## Purpose

Device-хранилище пользовательских данных (ADR-016): IndexedDB-профили,
прогресс, история, watchlist, библиотека торрентов, outbox и sync-state;
движок синхронизации push/pull/reconcile (ADR-017) и генерация device
UUIDv7. Пакет: `modules/userdata` (`@omp/userdata`). Клиентский wiring -
ADR-030 app-wiring срез 2 (`apps/client/src/services/userDataSync.ts`).
Контракт полей и удаления `watchlist`/`history`/`progress` - ADR-039
(approved 2026-12-30; amend к ADR-017).

## Scope

- Per-account IndexedDB-база `omp-userdata-<accountId>`
  (`userDataDatabaseName(accountId)`); IDBFactory инжектируется
  (`openUserDataDatabase({factory, accountId})`; в тестах - fake-indexeddb).
- Store'ы v1 (ADR-016 п.3): `meta`, `profiles`, `progress`, `history`,
  `watchlist`, `favorites`, `ratings`, `lists`, `listItems`, `prefs`,
  `torrents`, `torrentMediaLinks`, `outbox`, `syncState`, `torrserverSources`,
  `torrentSources`, `imageCache`.
- SyncEngine: push outbox + pull/reconcile; причины - `SyncTriggerReason`
  ('app-start', 'account-login', 'playback-pause', 'playback-end',
  'watchlist-change', 'server-changed', 'online', 'interval', 'retry',
  'manual'); дефолтный интервал 5 мин (`DEFAULT_SYNC_INTERVAL_MS`),
  engine-level retry 30 с; подписка на событие `online` (инжектируемый
  `eventTarget`, дефолт `window`).
- Device UUIDv7 (RFC 9562): `createUuid7({randomSource})` - инжектированный
  CSPRNG, fail-closed (никогда `Math.random`); layout: ms + 74-битный
  монотонный счётчик (ADR-030 D4.1/F3); overflow → ms+1 + reseed.
- Backup: `exportAll()`/`importAll()` (формат `omp-userdata-export`).
- Logout-очистка (ADR-016 п.6, срез 2): `deleteUserDataDatabase(name)`.

## Non-Goals

- HTTP-транспорт - пакет `@omp/userdata-transport` (см. его страницу).
- Секреты в БД (ADR-016 п.4): не хранятся; `torrserverSources` - только
  `secretRef`.
- SQLite-кэш - будущее (ADR-016 п.2); mobile - ADR-023 (тот же интерфейс
  `UserDataStore`).
- Проверки на реальных устройствах НЕ выполнены (только unit-тесты).

## Public Contracts

Новые поверхности среза 2 (ADR-030 app-wiring); всё реэкспортируется из
`index.ts`:

```ts
// sync/engine.ts - SyncEngine
awaitIdle(): Promise<void>; // дождаться завершения текущей синхронизации
                            // (logout drain); syncOnce(reason?): Promise<SyncResult>
start(): void;              // interval (дефолт 5 мин) + событие 'online'
stop(): void;

// store.ts - UserDataStore
countOutbox(): Promise<number>; // число ops в outbox (решение logout:
                                // очистить БД или backup-экспорт)
releaseDeviceHolds(): Promise<number>; // снять ВСЕ hold='deviceUnknown'
// (ADR-030 D5.2/F4): вызывается клиентом после успешной регистрации
// устройства; курсор по ВСЕЙ outbox (без окна постраничной выборки -
// Greptile PR #73), hold других типов (consent) не трогает, idempotent,
// возвращает число снятых holds; ошибка свипа - syncError в сервисе,
// startup НЕ блокируется (holds переживут до следующего start).

// database.ts
userDataDatabaseName(accountId: string): string; // `omp-userdata-<accountId>`
deleteUserDataDatabase(name: string): Promise<void>; // name ОБЯЗАТЕЛЕН (дефолта
// нет); вызывается ПОСЛЕ close() всех соединений; blocked/failed -> reject
// (OPEN_FAILED); blocked НЕ отменяет удаление - запрос остаётся в очереди и
// завершится при закрытии блокирующих соединений; same-name open ждёт за ним
// в connection queue (spec §2.8.2) и увидит пустую БД, поэтому вызывающая
// сторона обязана трактовать blocked консервативно (syncError + исход без
// экспорта), а не как «БД остаётся» и не как success; retention НЕ
// гарантируется; несуществующая БД -> success (идемпотентно)

// uuid.ts
createUuid7(options: CreateUuid7Options): () => string; // randomSource инжектируется
defaultUuid7(): () => string; // lazy-memoized дефолт; читает bare `crypto` с
                              // typeof-guard (Chromium 53-safe; PR #76) -
                              // app-пути по-прежнему инжектируют createUuid7
resolveCsprngSource(): UuidRandomSource; // inject-only; без getRandomValues -
                                         // UserDataError('INVALID_INPUT'), fail-closed
```

Internal, НЕ public API: `compareDecimalStrings` (`decimal.ts` - сравнение
decimal-строк epoch'ов outbox без BigInt; из `index.ts` не реэкспортируется).

## BigInt-Free Baseline (WP1, срез 2)

- `BigInt`/`123n` в коде модуля нет: epoch outbox сравнивается decimal-
  строками (`compareDecimalStrings`; тесты сверяют с нативным сравнением).
- Два независимых барьера: guard-тест `sync/bigint-guard.test.ts` (скан
  исходников) + dist-скан при build-верификации клиента (дизайн §3.4/§9).

## Storage Port (WP2)

- Персистентность доменных модулей идёт через storage-порт
  (`modules/userdata/src/storage/types.ts`): `StorageBackend` открывает
  `StorageDatabase` на аккаунт, `StorageDatabase.transaction(stores, mode,
  work)` выполняет одну атомарную транзакцию с `StorageTransaction`
  (`get`, `getAll`, `getAllKeys`, `getAllByIndex`, `getAllKeysByIndex`,
  `openCursorByIndex`, `count`, `put`, `delete`, `clear`). Порт не содержит
  типов IndexedDB. Публичный API `UserDataStore` не меняется.
- IndexedDB-реализация - `storage/idbBackend.ts` (`IdbStorageBackend`,
  `runTransaction`). Типы `IDB*` допустимы только в `idbBackend.ts` и
  тестовых helper'ах. Другой backend (например, SQLite - ADR-023) реализует
  `StorageBackend` и сам переводит ключи и ошибки (`InvalidStateError` и др.)
  в ошибки порта/домена.
- Доменный модуль получает `StorageDatabase` через WeakMap-реестр
  `storage/context.ts` (`storageOf`, `bindStoreStorage`,
  `unbindStoreStorage`); `store.ts` привязывает и отвязывает storage при
  open/close/переключении аккаунта. Сама `StorageDatabase` привязана к
  аккаунту: все её чтения и записи идут в БД `omp-userdata-<accountId>`.
- Привязка к аккаунту после `await`: `storageOf(store)` вызывается ДО первого
  `await`, и этот захваченный `StorageDatabase` используется для всех
  последующих чтений и записей операции. `await` может переключить store на
  другой аккаунт; повторный `storageOf(store)` после `await` направит запись
  в чужую БД. Внутренние helpers работают с переданным `storage`, а не с
  `store` (`storage/txHelpers.ts`: `listProfilesInStorage`,
  `getDefaultProfileIdInStorage`, `setDefaultProfileIdInStorage`). Для
  операций, которые начинаются с нескольких чтений, стартовые чтения
  вызываются до первого `await` (см. `sync/pull.ts`). Регрессии -
  `accountBinding.test.ts`.
- В `work` транзакции можно ожидать только операции собственной транзакции
  (`tx.*`): IndexedDB может зафиксировать транзакцию, когда управление
  возвращается в event loop. Вложенный вызов `storage.transaction` внутри
  `work` недопустим - используйте helpers, принимающие `tx`
  (`storage/txHelpers.ts`).

## SQLite Backend (WP3)

- `storage/sqliteBackend.ts` (`SqliteStorageBackend`) реализует
  `StorageBackend` через инжектируемый `SqliteDriver` (`open`,
  `deleteDatabase`, `execute`, `query`, `close`); нативный пакет SQLite в
  `@omp/userdata` не импортируется. Одно соединение на БД аккаунта,
  транзакции сериализуются очередью; запись идёт через `BEGIN IMMEDIATE`,
  чтение - через `BEGIN`, коммит после успешного `work`, откат при любой
  ошибке. Открытие выполняет `PRAGMA busy_timeout = 5000`.
- `storage/sqliteSchema.ts`: одна таблица на store (`progress`, `history`,
  `watchlist`, `favorites`, `ratings`, `lists`, `listItems`, `prefs`,
  `profiles`, `torrents`, `torrentMediaLinks`, `torrserverSources`,
  `torrentSources`, `meta`, `outbox`, `mediaMeta`). Ключи, поля индексов и
  поля ADR-039 (`watchlist.status`/`updated_at`, `history.deleted`/
  `device_name`, `progress.deleted`) - типизированные колонки snake_case;
  полная запись хранится в `data` JSON и возвращается без изменений.
  Булевы колонки - 0/1, временные метки - INTEGER.
- `storage/sqliteMigrations.ts`: версия схемы - `PRAGMA user_version`;
  шаги соответствуют версиям `VERSION_STORES` (1 - базовые stores, 2 -
  stores v2, 3 - `mediaMeta`), DDL только additive (`IF NOT EXISTS`).
  Открытие с более старой версией - `SCHEMA_DOWNGRADE`, неизвестная
  версия - `SCHEMA_VERSION_UNKNOWN`, миграция выполняется в транзакции.
- `storage/contract.test.ts` прогоняет общий контрактный набор на
  `SqliteStorageBackend` с fake-драйвером
  (`storage/fakeSqliteDriver.testutil.ts`); `storage/sqliteBackend.test.ts`
  проверяет схему, `PRAGMA user_version`, апгрейд v2 -> v3, ошибки и откат.
- `accountId` проверяется до формирования имени SQLite-базы: допустимы
  только `[A-Za-z0-9_-]+`, иначе `INVALID_INPUT`; это не даёт WP4-драйверу
  выйти за пределы каталога баз.
- `UserDataStoreOptions` принимает либо `factory` (IDB, как раньше), либо
  `storageBackend` (например, `SqliteStorageBackend`); `UserDataStore`
  экспортирует `SqliteStorageBackend` и типы `SqliteDriver`/`SqliteConnection`.
  Геттер `database` доступен только для IDB-режима.
- Mobile-адаптер реального драйвера `@op-engineering/op-sqlite@19.1.1` -
  `apps/mobile/src/platform/sqlite/opSqliteDriver.ts` (`createOpSqliteDriver`);
  integration на устройстве и composition root - остаток WP4. Секреты в БД
  не хранятся, логи не содержат payload.

## Local History (WP5)

- `localHistory.ts` (`@omp/userdata`): публичные helpers локального контейнера
  `omp-userdata-local` - `importLocalHistory`, `recordLocalHistory`,
  `removeLocalHistory`, `clearLocalHistory`, `listLocalHistory`; типы
  `LocalHistoryRecord`, `MediaMeta`, константы `LOCAL_HISTORY_MIGRATION_META_KEY` и
  `LOCAL_HISTORY_VIEW_LIMIT` (30). Записи локального контейнера не создают outbox.
- Импорт одной транзакцией: `profiles` (локальный личный профиль), `history`
  (событие на запись, `season`/`episode` 0, нулевые `positionMs`/`durationMs`,
  `deviceId`, необязательный `deviceName`, `deleted=false`), `progress` (нулевой
  маркер), `watchlist` (`watching` только если нет живой строки и tombstone),
  `mediaMeta` (`title`/`poster`/`year`/`rating`), маркер
  `meta.localHistoryMigrationV1` `{version:1,migratedAt,count}`.
- Mobile migration `apps/mobile/src/services/historyMigration.ts` сохраняет разбор
  `omp.history.v1`: повреждённые записи пропускаются, дубли по `key` схлопываются
  в первую запись, лимит 30, trusted preload через `AppStorage.preFailures` и
  `retryRead`; старый ключ удаляется только после успешного коммита SQLite.
- Фасад `apps/mobile/src/services/history.ts` синхронный и оптимистичный поверх
  SQLite; экраны «Продолжить» и «Моё» читают последнее живое событие на материал с
  `mediaMeta`, лимит 30. «×» ставит tombstone на все живые события материала;
  «Очистить историю» - на все `history` и живые `progress` профиля. Нулевые
  `progress`-маркеры в «Продолжить» не показываются.
- Проверка на Android S21 (2026-12-31): импорт, повторный запуск без дублей,
  «×» и «Очистить историю» подтверждены осмотром SQLite и UI (см. план
  `2026-12-30-mobile-userdata-sqlite.md`, WP5).

## Local-to-Account Transfer (WP6)

- `apps/mobile/src/services/localTransfer.ts` (мобильный orchestration-слой, не
  экспортируется из `@omp/userdata`): `inspectLocalTransfer` сравнивает локальный
  контейнер `omp-userdata-local` с аккаунтом; `executeLocalTransfer` одной
  операцией переносит профили, историю, прогресс, watchlist и mediaMeta в
  выбранный профиль аккаунта с epoch-ops в outbox, ставит маркер переноса и
  удаляет локальную БД. Повторный запуск после сбоя удаления продолжает cleanup
  без дублей. Пустой свежий локальный контейнер при наличии маркера считается уже
  перенесённым; свежие локальные записи предлагаются к переносу, а не удаляются.
  Ядро `@omp/userdata` (`modules/userdata/src/localTransfer.ts`) предоставляет
  `readLocalTransferSnapshot` и `transferLocalContainerToAccount`.
- `apps/mobile/src/services/userData/userData.ts`: prompt переноса появляется
  только после bootstrap/pull и регистрации устройства; отказ сохраняется на
  сессию. Подтверждение блокирует очередь истории, переносит данные, переключает
  фасад на аккаунт и удаляет локальную БД; сбой удаления сохраняет маркер и
  повторяется на следующем sync. Cold launch восстанавливает привязку истории к
  аккаунту по маркеру до сети, а после неудачного logout с пустым outbox
  перепривязывает историю после pull к подтверждённому профилю.
- `apps/mobile/src/services/history.ts`: очередь истории привязана к scope
  (local или account profile), при ошибке записи сохраняет порядок и повторяет
  голову очереди по таймеру или при refresh, не применяя более новые действия
  раньше неё. После возврата на local неудачные account-записи отбрасываются;
  локальные записи переходят в аккаунт только при подтверждённом переносе.
- Legacy `omp.history.v1` при ранней привязке к аккаунту импортируется
  `importLegacyHistoryForAccount`: выбранный профиль, outbox-ops, сохранение
  существующего прогресса и durable-маркер
  `meta.localHistoryAccountMigrationV1:<profileId>`, чтобы сбой удаления старого
  ключа не вернул позднее очищенные записи.

## Dependencies

- Ноль runtime-зависимостей (policy пакета); dev: `fake-indexeddb` (тесты).
- Потребитель: `apps/client` (импортирует из `dist`).

## Events

SyncEngine событий не эмитит; результат раунда - через `SyncResult`/Promise.
Подписывается на событие `online` (инжектируемый `eventTarget`).

## Permissions / Capabilities

IndexedDB на устройстве (storage). Сети нет (транспорт - зона
`@omp/userdata-transport`); секреты не хранятся (ADR-016 п.4).

## Platform Support

- Chromium 53 baseline (Tizen 4+/webOS 4+): production-код НЕ трогает
  `globalThis` (исправлено PR #76, 2026-12-23: `resolveCsprngSource` читает
  bare `crypto` с typeof-guard вместо `globalThis.crypto` - bare-чтение
  `globalThis` давало ReferenceError вместо fail-closed ошибки на реальном
  webOS 4 TV; событие найдено CDP-инструментацией на устройстве).
  `deleteUserDataDatabase` использует bare `indexedDB` (window-свойство,
  Chromium 53-safe). Клиент инжектирует `factory` (bare `indexedDB` с
  typeof-guard), `randomId`/`uuidProvider` (`createUuid7` с app CSPRNG).
- Runtime polyfills клиента (PR #76): `apps/client/src/polyfills.ts`
  (первый импорт classic-чанка) добавляет `queueMicrotask` (Chrome 71+;
  Preact 11 планирует через него КАЖДЫЙ re-render - на реальном TV первый
  setState падал с ReferenceError и splash застревал в 'initializing') и
  `window.globalThis = window` (алиас для bare-чтений в зависимостях).
  Оба устанавливаются только при отсутствии built-in.
- Built-in gaps (TV-client-phase, РЕШЕНО PR #72, 2026-12-23): клиент
  собирается в единый classic IIFE-бандл (не ESM - Chromium 53 не исполняет
  module-скрипты, `<script defer>` в index.html через transformIndexHtml),
  а `apps/client/src/polyfills.ts` (импортируется ПЕРВЫМ в entry - в
  single-chunk IIFE порядок исполнения = порядок импортов) полифиллит
  `Object.entries`/`Object.values` и `padStart/padEnd` только при
  отсутствии built-in. Оставшийся риск: проверка на реальном Chromium 53
  (device-verification фаза).
- Проверки на реальных устройствах не выполнены (fake-indexeddb).

## Data and Migrations

- Версионирование `onupgradeneeded`, шаги additive (ADR-016 п.5); downgrade
  отклоняется (`SCHEMA_DOWNGRADE`); неизвестная версия - `SCHEMA_VERSION_UNKNOWN`.
- Схема v3: добавлен device-local store `mediaMeta` (ключ
  `[mediaType, tmdbId]`, поля показа `title`, `poster`, `year`, `rating`
  по ADR-030/mobile-ТЗ); не синхронизируется и не входит в export/import
  (`DEVICE_LOCAL_STORES`, `EXPORT_STORES`). Существующие ключи и индексы
  stores не менялись (ADR-039); миграция v2 -> v3 только создаёт `mediaMeta`.
- Per-account изоляция: `omp-userdata-<accountId>`; logout удаляет БД при
  пустом outbox (ADR-016 п.6, срез 2).
- Контракт ADR-039 (approved 2026-12-30; backend реализован): типы
  `WatchlistItem` (`status`: `added|watching|watched`, `updatedAt`: epoch ms;
  обязательные поля, для старых локальных строк `listWatchlist` подставляет
  `added`/`addedAt`), `HistoryEvent`/`HistoryItem` (`deleted`, `deviceName`),
  `Progress` (`deleted`) обновлены. В
  `UserDataStore` добавлены `deleteHistory`, `deleteProgress` и
  `clearHistory`: они ставят локальный tombstone и формируют канонический
  delete-op (верхний `deleted: true`, полная строка в `fields` с
  `deleted: true`); обычная запись `progress` снимает tombstone по LWW.
  `listContinueWatching`, `listHistory`, `listWatchlist` и `family.ts`
  фильтруют `deleted === true`.   `putWatchlist` записывает `watchlist` по ADR-039:
  значения по умолчанию `status='added'`/`updatedAt=addedAt`, частичный
  update сохраняет поля строки, revive сбрасывает `status` в `added`.
  `addHistory` нормализует `deviceName` по ADR-039 (trim Unicode-пробелов,
  NFC, 1-100 рун, запрет control characters; пустое/`null` не пишется,
  невалидное - `DEVICE_NAME_INVALID`). Pull и bootstrap сохраняют `seq`
  watchlist-строк как внутренние sync-метаданные; `putWatchlist` с `revive`
  берёт его в `baseSeq`, а API чтения (`listWatchlist`) поле `seq` не отдаёт.
- Удаление профиля (правило 16, ADR-039): `history` и `progress` физически
  удаляются и не восстанавливаются; `watchlist` остаётся в каскаде с
  `cascade_deleted_by` и восстанавливается с прежними `status`/`updatedAt`.
- `pull.ts` пишет доставленные tombstone-строки в store как есть; фильтр
  `deleted` обязан применяться на чтении («Продолжить», история,
  watchlist). `listContinueWatching` уже фильтрует `progress.deleted`.
  TV/desktop и mobile сейчас не читают `progress` в «Продолжить» (см.
  ADR-039 раздел 7.5); при подключении использовать `listContinueWatching`
  или явный фильтр `deleted !== true`.
- Retention/purge tombstones - серверная зона (ADR-039: `deletion_audit`,
  `Service.PurgeRetention`); клиент хранит `deleted`-строки до pull/clear
  и не удаляет их по серверному retention.

## Security

- Секреты не хранятся (ADR-016 п.4); сообщения ошибок не содержат
  пользовательских данных (правило модуля).
- UUIDv7 - только CSPRNG, fail-closed (D4.1/F3); `Math.random` не используется.
- `deleteUserDataDatabase`: blocked (открытое соединение) -> reject; по
  спецификации IndexedDB blocked НЕ отменяет удаление - запрос в очереди,
  завершится при закрытии блокирующих соединений и стёрт БД; same-name open
  ждёт за ним (spec §2.8.2); консервативно: retention НЕ гарантируется,
  экспорт не предлагается, ошибку поднимает вызывающая сторона
  (`{state:'unpushed', exportAvailable:false}`).

## Testing

- vitest 4.1.12; запуск: `pnpm --filter @omp/userdata test`.
- 318 тестов / 20 файлов (на голове среза 2, 2026-12-23).
- Новое в срезе 2: `sync/bigint-guard.test.ts`, `database.test.ts`
  (deleteUserDataDatabase), `decimal.test.ts` (compareDecimalStrings),
  uuid-тесты (createUuid7/defaultUuid7/overflow), `store.test.ts`
  (countOutbox).

## Compatibility and Versioning

- Пакет private, version 0.1.0; exports из `dist` (`tsc` build).
- Chromium 53 - минимальная целевая платформа (см. Platform Support).

## Related ADRs

- ADR-016 - device user data store (п.6 logout-очистка реализована в срезе 2).
- ADR-030 - offline-first identity (app-wiring срез 2: SyncEngine+IndexedDB
  на клиенте, UUIDv7 device id, 409 device_account_conflict).
- ADR-017 - sync protocol; ADR-020 - профили; ADR-023 - mobile.
- ADR-039 (approved 2026-12-30; amend к ADR-017) - поля
  `watchlist`/`history`/`progress`, tombstone истории и прогресса, удаление
  профиля, фильтрация `deleted` на чтении и retention.

## Open Questions

- ~~TV-client-phase: legacy-bundling/полифиллы для built-in gaps~~ -
  решено PR #72 (classic IIFE bundle + polyfills.ts, см. Known Risks).
- ~~Ре-пейринг при device_account_conflict~~ - решено PR #75
  (re-pairing slice): конфликтная карточка запускает ADR-021 pairing
  (QR + userCode + pollLoop с 429-backoff), companion-UI одобрения на
  desktop/mobile (userCode -> preview -> выбор профиля -> approve).
  Известные ограничения: (1) approve для СВЕЖЕГО аккаунта даёт
  422 pairing_profile_invalid - профиль создаётся клиентски, а sync
  заблокирован конфликтом (циклическая зависимость; нужен backend
  approve-изменение или sync-before-pairing - lifecycle-identity
  design decision); (2) привязка A не отзывается (ADR-031 D3.2).
- Платформенная доставка backup (download/share) - зона клиента.
