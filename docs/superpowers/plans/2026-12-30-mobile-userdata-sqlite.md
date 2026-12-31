# Mobile User Data на SQLite (ADR-023, Final Amendment 2 ADR-030) Implementation Plan

> План реализации, не выполнение. Финальная редакция Final Amendment 2 ADR-030
> подготовлена к утверждению; после решения владельца статус меняется на
> approved.
>
> **Статус на 2026-12-30:** WP1 (клиентский контракт ADR-039 в `@omp/userdata`)
> выполнен и смержен в PR #101 (merge `099a262`). Остаток WP1: `schema.ts` v3
> и `mediaMeta`. WP0 (решения владельца) открыт. WP2 выполнен и смержен в
> PR #104 (merge `4ea03d7`). WP3 смержен, первый срез WP4 (op-sqlite драйвер
> и `SqliteStorageBackend`) - PR #106. Второй срез WP4 (composition root,
> транспорт, `SyncEngine`, lifecycle login/logout) реализован в рабочей
> ветке с unit-тестами. Исправления по ревью PR #106: сериализация
> восстановления сессии и защита от подмены старой сессией, повтор
> неудачного старта с растущей задержкой, локальный режим после logout без вызова `auth.init()`.
> Проверка на Android S21
> (release APK из HEAD `8db8bd7`, локальный тестовый backend): локальная и
> аккаунтная SQLite открываются; логин (`register` + `pull`) и logout
> проходят без падений, ключ сессии удаляется из Keystore; повторный запуск
> без сети после logout открывает локальную БД и не обращается к backend;
> повторный запуск без сети с сохранённой сессией восстанавливает вход, а
> после возврата сети сам повторяет регистрацию и синхронизацию. Сценарий
> сбоя удаления сессии при logout (временный hook сбоя удаления ключа в
> тестовой сборке, в коммит не входит): logout показывает ошибку,
> durable-маркер сброса удерживает вход при офлайн-перезапуске, после
> повторного logout ключ и маркер очищаются. Исправления CodeRabbit PR #106
> (2026-12-31): сессия привязана к URL выдавшего её backend; постоянный
> `device_account_conflict` не ретраится; локальный повтор после сбоя
> открытия идёт без `auth.init()`; неудачный logout с живой сессией
> восстанавливает аккаунтный userdata; постоянный конфликт устройства
> показывается на экране «Сервер OMP»; результаты sync от заменённого
> движка не перезаписывают ошибку; локальный повтор не отменяет начатый
> аккаунтный старт; уведомление о конфликте устройства приходит и после
> автоматического повтора (подписка на состояние сервиса). Интеграция с реальным backend
> и iOS остаются открытыми. WP5 выполнен в рабочей ветке с unit-тестами и
> проверкой на S21; WP6 выполнен в рабочей ветке с unit-тестами и проверкой на S21; WP7 не начат.
>
> **Проверка на Android S21 (2026-12-31):** release APK из HEAD `5c55f9b`
> (arm64-v8a) на Samsung SM-G998B (Android 15), локальный тестовый backend
> через `adb reverse`; временный hook в тестовой сборке в коммит не входит.
> Смена URL backend: вход на A (`A-token-1`), после `setBaseUrl(B)` сессия
> `null`, транспортный запрос отклонён (`no auth token available`), на сервер
> B не ушло ни одного запроса; старый токен на новый URL не отправляется.
> Неудачный logout с живой сессией: `handleLogout` остановил runtime,
> `auth.logout()` упал на записи reset-маркера, сессия `A-token-2` осталась;
> восстановление перезапустило аккаунтный userdata, устройство снова
> зарегистрировано и `pull` прошёл с `Bearer A-token-2`, `syncError` пуст.
> Синхронизация возвращается. Ограничения: outbox был пуст, поэтому `push`
> с данными на устройстве не проверялся; реальный backend и iOS остаются
> открытыми.
>
> **Проверка на Android S21 (2026-12-31, привязка транспорта движка к сессии и URL, коммит `851c5f6`):** release APK из HEAD `851c5f6`
> (arm64-v8a) на Samsung SM-G998B (Android 15), локальный тестовый backend A и
> B через `adb reverse`; временный hook в тестовой сборке в коммит не входит.
> Вход на A (`A-token-1`, аккаунт `A-account`) с заранее заполненным outbox (одна
> операция `watchlist`): движок A отправил `push` с непустым `ops` на сервер A,
> сервер ответил 503, операция осталась в outbox. После `setBaseUrl(B)` сессия
> `null`; вход на B (`B-token-1`, аккаунт `B-account`): движок B сделал
> `register` и `pull` на сервере B с `Bearer B-token-1`. Старый транспорт
> движка A при живой сессии B отклонил `push` со старыми данными и `pull`
> (`no auth token available`). В логе сервера B только `register` и `pull` с
> токеном B: нет запросов с токеном A, нет `push`, нет старого opId. Старые
> данные на новый backend не ушли; `syncError` у B пуст. Ограничения: запрос в
> полёте старого движка проверен вызовом его привязанного транспорта после
> установления сессии B; реальный backend и iOS остаются открытыми.
>
> **Проверка на Android S21 (2026-12-31, старые данные при смене URL и сессии, коммит `fc77c96`):** release APK из HEAD `fc77c96`
> (arm64-v8a) на Samsung SM-G998B (Android 15), локальный тестовый backend A и
> B через `adb reverse`; временный hook в тестовой сборке в коммит не входит.
> Вход на A (`A-token-1`, аккаунт `A-account`) с непустым outbox контейнера A
> (старая операция `op-old-a`, `watchlist`, `tmdbId:111`, и оставшаяся операция
> `tmdbId:777`): движок A отправил `push` с этими операциями на сервер A,
> сервер ответил 503, операции остались в outbox, `syncError` = sync failed.
> После `setBaseUrl(B)` сессия `null`; вход на B (`B-token-1`, аккаунт
> `B-account`): движок B сделал `register` и `pull` на сервере B с
> `Bearer B-token-1`, `syncError` пуст. Старый транспорт движка A при живой
> сессии B отклонил `push` со старой операцией и `pull` (`no auth token
> available`). В логе сервера B нет `push`, нет `op-old-a`, нет токена A
> (только `register` и `pull` с токеном B). Старые данные на новый backend не
> ушли. Чистый APK из `fc77c96` без hook пересобран и установлен. Ограничения:
> **Проверка на Android S21 (2026-12-31, WP5 импорт `omp.history.v1` в SQLite, рабочая ветка):**
> debug APK из рабочего дерева (arm64-v8a) на Samsung SM-G998B (Android 15), локальный
> mock TorrServer через `adb reverse`; временных hook-ов в коде нет. В `RKStorage`
> (AsyncStorage) подложен `omp.history.v1` из 4 записей (2 валидных, дубль `movie:550`
> и повреждённая запись), локальная БД удалена. После старта: старый ключ удалён из
> AsyncStorage; в `omp-userdata-local` `meta.localHistoryMigrationV1` =
> `{version:1,count:2}`, 2 события `history` (deviceId/deviceName, season/episode 0,
> нулевые position/duration, deleted=false), 2 нулевых `progress`, 2 `watchlist` =
> `watching`, `mediaMeta` с title/poster/year/rating, `outbox` пуст; дубль схлопнут в
> первую запись, повреждённая пропущена. UI «Моё»/«Продолжить» показал 2 карточки;
> после перезапуска и повторного выбора источника - те же 2 карточки без дублей. «×»
> поставил tombstone только на событие `history` (`deleted=true`), `progress` остался
> живым; «Очистить историю» + подтверждение поставили tombstone на все `history` и
> живые `progress`, `watchlist` не изменён, `outbox` пуст, UI «Пока пусто». После
> проверки установлен release APK без hook-ов. Ограничения: локальный движок в
> debug-сборке недоступен, поэтому вход в Home шёл через локальный mock TorrServer;
> реальный backend, аккаунт/перенос (WP6) и iOS не проверялись.

> **Проверка на Android S21 (2026-12-31, WP6 перенос локального контейнера в аккаунт, рабочая ветка):** debug APK с Metro (arm64-v8a) на Samsung SM-G998B (Android 15), временный локальный mock backend через `adb reverse`; временных hook-ов в коде нет. В `omp-userdata-local` импортированы 2 записи `omp.history.v1` (history 2, progress 2, watchlist 2 `watching`, mediaMeta 2). Вход в `acc-1`, bootstrap/pull, в аккаунте нет профиля: UI предложил перенос и создание «Мой профиль»; создание профиля отправило profile-op и получило `dataEpoch` `E-acc-1-1` (на S21 выявлен и исправлен баг: `profileOp` брал `opId` из глобального `crypto`, которого нет в React Native; теперь используется `store.nextOpId()`, добавлен регресс-тест). После явного подтверждения и выбора профиля одна транзакция перенесла 2 history (eventId сохранены), 2 progress, 2 watchlist и 2 mediaMeta в `omp-userdata-acc-1`; создано 6 outbox-ops (history/progress/watchlist, `intent: add`, `opId`, `profileDataEpoch: E-acc-1-1`), все применены mock backend; `meta.localHistoryTransferV1` записан, outbox пуст, `PRAGMA integrity_check` = ok. Локальная БД `omp-userdata-local` удалена, `omp.history.v1` удалён из AsyncStorage. Запрет второго аккаунта: после logout (`omp-userdata-acc-1` удалена, локальная БД не затронута) восстановлена локальная БД с `meta.transferredToAccountId=acc-1`, вход в `acc-2`: prompt не показан, push-ops для `acc-2` нет, в `omp-userdata-acc-2` 0 history/progress/watchlist/outbox, локальная БД с маркером сохранена. Отказ пользователя, отсутствие сети, cleanup failure и повтор очистки проверены unit-тестами; параллельные вызовы `resolveLocalTransfer` защищены in-flight блокировкой (второй вызов получает тот же промис и результат, юнит-тест). После этого release APK пересобран с текущими изменениями WP6 (`:app:createBundleReleaseJsAndAssets --rerun-tasks`, `assembleRelease`, 79 MB, sha256 `cab2ed2f09db213512b5435b2a4ad175a53d4452ea7767cc70c8a079154e765c`) и проверен на том же S21 без Metro с временным mock backend через `adb reverse`; временных hook-ов в коде нет. Отказ на release APK: после «Не сейчас» prompt закрыт, push-ops нет; после «Выйти» и повторного входа в `acc-1` prompt показан снова с теми же счётчиками. Перенос с двойным нажатием «Перенести» на release APK: mock получил одну пачку из 6 ops (2 history, 2 progress, 2 watchlist, `intent: add`, уникальные `opId`, `profileDataEpoch: E-acc-1-1`), дублей нет; в `omp-userdata-acc-1` history 2 (те же eventId), progress 2, watchlist 2 `watching`, mediaMeta 2, outbox 0, `syncCursor=7`, `meta.localHistoryTransferV1` записан, `PRAGMA integrity_check` = ok; `omp-userdata-local` удалена, `omp.history.v1` удалён из AsyncStorage. Запрет второго аккаунта на release APK: logout удалил только `omp-userdata-acc-1`; восстановлена `omp-userdata-local` с `meta.transferredToAccountId=acc-1`, вход в `acc-2`: prompt не показан, push-ops для `acc-2` нет, в `omp-userdata-acc-2` 0 history/progress/watchlist/mediaMeta/outbox, локальная БД с маркером и 2 записями цела. После проверки на устройстве оставлен release APK, данные приложения очищены, временный mock остановлен. Ограничения: проверка на mock backend, не на реальном сервере; seed локальных данных выполнен подменой файла AsyncStorage (release APK не debuggable); реальный backend и iOS не проверялись.

> **Follow-up WP6 (2026-12-31):** после переноса UI-фасад истории переключается на аккаунтный контейнер: `getHistory`, «Продолжить» и «Моё» читают `omp-userdata-acc-1`, `recordWatched`/`removeHistory`/`clearHistory` пишут в него и в outbox, локальная БД не создаётся заново. Проверка на S21 (debug APK с Metro, mock backend): перенос 2 записей, затем «Моё» показало Film и Show; после перезапуска выявлен баг: приложение снова открывало пустой `omp-userdata-local`, и «Моё» было пустым; исправлено (`inspectLocalTransfer` считает пустой локальный контейнер при маркере аккаунта `already`, `refreshTransferPrompt` переключает фасад и удаляет локальный контейнер), добавлен регресс-тест `reports a fresh empty local container as already transferred`. После повторного перезапуска на S21: `omp-userdata-local` удалена, «Моё» показывает 2 записи из аккаунта; «×» поставил tombstone в `omp-userdata-acc-1` и delete-op в outbox, «Очистить» поставило tombstone на обе history и обе progress, watchlist не изменён, UI «Пока пусто», локальная БД не создана. Проверки: mobile 457 тестов, core build, typecheck, targeted eslint. release APK с follow-up собран (`assembleRelease`, sha256 `17ddf1d494b2239084a159f819479074225c8731bce3d3d221a61735c49e1d9f`) и установлен на S21, данные приложения очищены; полный сценарий на устройстве проверен на debug APK с Metro. Ограничения: mock backend; release APK с follow-up не прогонялся по полному сценарию.

> **Свежий проход по follow-up WP6 (2026-12-31):** переключение фасада упрощено: вместо набора `hasHistoryStore`/`isHistoryAccountMode`/`replaceHistoryStore` используются один `getHistoryMode`/`getHistoryBinding` и явные `bindHistoryToLocal`/`bindHistoryToAccount`; `cleanupLocalContainer` и `runLocalTransfer` всегда привязывают фасад к целевому аккаунтному профилю, а не только при локальном режиме. Фасад может быть привязан к аккаунту до `initHistory`, и `initHistory` сохраняет эту привязку; `getLocalHistoryStore` возвращает уже привязанный аккаунтный store и не открывает локальную БД заново. Закрыты граничные случаи: холодный перезапуск после переноса в обоих порядках (инициализация истории до синка и очистка до инициализации), ошибка удаления локальной БД с последующим повтором очистки, возврат фасада на локальный контейнер после logout. Добавлены регресс-тесты в `localTransfer.service.test.ts`. Проверки: mobile 46 файлов / 461 тест, `@omp/mobile` typecheck, targeted eslint по изменённым файлам; на устройстве повторно не запускалось.

**Goal:** Подключить mobile userdata на SQLite за существующей интерфейсной
моделью `UserDataStore` (ADR-016/ADR-023), добавить локальный контейнер
`omp-userdata-local`, перенести `omp.history.v1` в `history` и `progress` по
ADR-039 и обеспечить перенос локальных данных в аккаунт `omp-userdata-<accountId>`
по Final Amendment 2 ADR-030 (proposed, awaiting approval).

**Scope:**
- mobile backing `@omp/userdata`: SQLite-драйвер, схема, миграции, транзакции,
  export/import, удаление БД;
- локальный режим без аккаунта и перенос в аккаунт;
- клиентский контракт ADR-039 (`watchlist.status`/`updatedAt`,
  `history.deleted`/`deviceName`, `progress.deleted`, delete-op, LWW);
- импорт `omp.history.v1` в `history`, `progress`, `watchlist`, `mediaMeta`;
- app-wiring mobile: auth/sync/device id/deviceName и переключение экранов
  «Продолжить»/«Моё» на новое хранилище;
- тесты и проверки на Android/iOS.

**Out of scope:**
- перенос `omp.favorites.v1` (отдельный пункт плана по ТЗ);
- серверная часть ADR-039 (backend уже реализован, миграция 0011 и retention
  purge готовы);
- полноценный Player API, если ADR-038 ещё не утверждён и плеер не реализован:
  события Player API подключаются отдельным срезом после Player API;
- изменения TV/desktop IndexedDB, кроме общих типов/контрактов ADR-039.

**Authority:** ADR-016, ADR-017, ADR-020 §16, ADR-022, ADR-023, ADR-029,
ADR-030 и Final Amendment 2 (proposed, awaiting approval), ADR-039
(approved 2026-12-30),
`01-Project/Mobile Watchlist and New Releases Specification.md`,
`06-Backend/User Data and Sync.md`, `04-Modules/User Data.md`.

**Текущие факты (проверены по коду):**
- `modules/userdata` сейчас тесно связан с IndexedDB: `UserDataStore`,
  `profiles.ts`, `pull.ts`, `family.ts`, `torrents.ts`, `mediaLinks.ts`,
  `sources.ts`, `reconcile.ts`, `export.ts` используют `IDBTransaction` и
  `IDBObjectStore` напрямую. Простой замены `openUserDataDatabase` недостаточно:
  нужен backend-порт и перевод persistence-модулей на него.
- Клиентский контракт ADR-039 в `modules/userdata` реализован и смержен
  (PR #101, merge `099a262`): типы, правила `watchlist`/`history`/`progress`,
  delete-op, канонический `deviceName`, фильтрация tombstone и тесты.
- В `schema.ts` версия 3, store `mediaMeta` добавлен (коммит `2487d02`);
  `releaseState` из ТЗ mobile в общей схеме отсутствует (отложен до
  уведомлений, решение владельца 2026-12-31).
- `apps/mobile/src/services/history.ts` хранит `HistoryRecord[]` в AsyncStorage
  под `omp.history.v1`: `key`, `kind`, `id`, `title`, `poster`, `year`,
  `rating`, `watchedAt`; лимит 30, новых сверху; `HistoryRecord` не содержит
  `profileId`, серии, позиции, длительности, `deviceId` и `deviceName`.
- В `apps/mobile/package.json` нет SQLite-зависимости. `@op-engineering/op-sqlite`
  зафиксирован в ТЗ как кандидат `19.1.1`; Android spike пройден, iOS spike на
  macOS ещё не выполнен. Новые зависимости, кроме exact `19.1.1` после
  одобрения, не добавлять.
- В `apps/mobile` ещё нет подключения `@omp/userdata`, SQLite, SyncEngine и
  контейнера `omp-userdata-local`; есть отдельные `backendAuth`, secure storage
  и platform uuid.

## Архитектура реализации

1. **Backend-порт и две реализации.** В `modules/userdata/src/storage/`
   вводится внутренний порт хранилища с транзакциями, чтением/записью по
   ключу, индексными выборками, `meta`, удалением и миграциями. Реализации:
   `idbBackend.ts` (текущее поведение) и `sqliteBackend.ts` (SQLite через
   инжектируемый драйвер). Публичный API `UserDataStore` и sync-модулей
   сохраняется для потребителей; меняется внутренний слой persistence.
2. **Единая схема и миграции.** Логические stores и ключи остаются как в
   ADR-016/ADR-023. SQLite хранит одну таблицу на store, составные ключи как
   PRIMARY KEY, вложенные структуры как JSON, булевы значения как 0/1,
   миллисекунды как INTEGER. Версия схемы - `PRAGMA user_version`; миграции
   только additive. IDB и SQLite проходят один общий набор контрактных тестов.
3. **Два контейнера.** `omp-userdata-local` - device-local база без аккаунта,
   один локальный личный профиль (UUID создаёт клиент), outbox не отправляется,
   logout её не удаляет. Аккаунтный контейнер - `omp-userdata-<accountId>` с
   обычным `SyncEngine` и outbox.
4. **SQLite-драйвер.** `@op-engineering/op-sqlite` exact `19.1.1`
   подключается только в `apps/mobile` через адаптер `SqliteDriver`; модуль
   `@omp/userdata` не импортирует нативный пакет напрямую. Юнит-тесты
   используют fake-драйвер, интеграционные - реальный SQLite на устройстве.
5. **ADR-039 на клиенте.** До SQLite-миграции `history`/`progress` shared-код
   получает новые поля и delete-op, иначе mobile не сможет корректно писать
   новые контракты и очищать историю.

## WP0 - Предусловия и решения владельца

**Статус: частично закрыт (решения владельца 2026-12-31).** Утверждены:
Final Amendment 2 ADR-030 как есть; `mediaMeta` в общей схеме `@omp/userdata`,
schema v3; Android-first с отдельным iOS gate. Осталось: проверить Android
build spike и размер APK, утвердить/отклонить контракт событий ADR-038.

- [x] Утвердить Final Amendment 2 ADR-030: вопросы 1-4 закрыты в финальной
      редакции; решение владельца 2026-12-31 - утвердить как есть (статус
      approved в ADR-030 дописать отдельно, файл имеет незакоммиченные правки
      другой задачи).
- [x] Закрыть iOS build spike `@op-engineering/op-sqlite@19.1.1` на macOS или
      явно принять Android-first с отдельным iOS gate. Решение владельца
      2026-12-31: Android-first, отдельный iOS gate (сборка, транзакции,
      `PRAGMA user_version`, `executeBatch`, `integrity_check`, удаление БД,
      New Architecture/Hermes) - после появления macOS.
- [ ] Проверить в реальном `apps/mobile` Android build spike и размер APK;
      зафиксировать exact-версию `19.1.1` без `^` и не обновлять другие
      зависимости.
- [ ] Утвердить или отклонить минимальный контракт событий ADR-038 для записи
      `progress`/`history`; если он не утверждён, Player API вынести в
      отдельный срез, а в этом плане ограничиться store/импортом/переносом.
- [x] Зафиксировать решение по `mediaMeta` и `releaseState`: решение владельца
      2026-12-31 - `mediaMeta` в общей схеме `@omp/userdata`, schema v3;
      `releaseState` отложен до появления уведомлений.

## WP1 - Клиентский контракт ADR-039 в `@omp/userdata`

**Статус: выполнен и смержен: контракт ADR-039 в PR #101 (merge `099a262`),
`schema.ts` v3 и `mediaMeta` в `2487d02`.**

**Файлы:**
- `modules/userdata/src/types.ts`
- `modules/userdata/src/store.ts`, `profiles.ts`, `family.ts`, `export.ts`
- `modules/userdata/src/sync/pushQueue.ts`, `pull.ts`, `conflicts.ts`
- `modules/userdata/src/schema.ts`, `migrations.ts`
- тесты `store.test.ts`, `pull.test.ts`, `pushQueue.test.ts`,
  `profiles.test.ts`, `export.test.ts`, `migrations.test.ts`

**Задачи:**
- [x] Добавить в типы:
  - `WatchlistItem.status: 'added' | 'watching' | 'watched'`, `updatedAt: number`;
  - `HistoryEvent.deleted?: boolean`, `HistoryEvent.deviceName?: string | null`;
  - `Progress.deleted?: boolean` закрепить как обязательную семантику LWW;
  - поля новых сущностей в `OutboxOp.fields` без изменения wire-формата.
- [x] Реализовать локальные правила ADR-039:
  - `watchlist`: значения по умолчанию `status='added'`, `updatedAt=addedAt`;
    частичный update сохраняет `addedAt`/`status`/`updatedAt`; revive сбрасывает
    `status` в `added`;
  - `history`: append-only записи; delete-op `deleted: true` меняет только
    `deleted` и `seq`; локальный tombstone не удаляет строку физически;
  - `progress`: delete-op ставит `deleted: true`; новая запись по LWW снимает
    tombstone;
  - `deviceName`: trim Unicode пробелов, NFC, 1-100 рун, запрет control
    characters; пустое/`null` -> отсутствие поля;
  - коды ошибок и правила `DELETE_OP_INVALID`, `WATCHLIST_*`,
    `DEVICE_NAME_INVALID` согласованы с backend.
- [x] Добавить в store операции-обёртки для delete-op `history`/`progress` и
      очистки истории профиля, чтобы UI не собирал поля вручную.
- [x] Обновить `schema.ts` до версии 3: добавить `mediaMeta` (device-local,
      key `[mediaType, tmdbId]` или `key` по решению дизайна) и индексы,
      нужные для выборок истории/прогресса/`watchlist`; новые поля
      `watchlist`/`history`/`progress` не требуют переписывания IDB-записей,
      но SQLite-схема создаёт их сразу. **Схема v3 и `mediaMeta` сделаны в
      `2487d02`.** Поля и индексы SQLite-схемы заданы отдельно в
      `modules/userdata/src/storage/sqliteSchema.ts`.
- [x] Проверить `listContinueWatching`, `listHistory`, `family.ts`: строки с
      `deleted=true` не показываются; нулевые `progress`-маркеры не попадают в
      «Продолжить» (см. Final Amendment 2 ADR-030).
- [x] Тесты: push/pull полей, delete-op, LWW-возрождение, сохранение полей,
      канонический `deviceName`, фильтрация tombstone, обратная совместимость
      старых записей и ops.

**Выход WP1:** `@omp/userdata` поддерживает контракт ADR-039 на типах,
store и sync-логике; TV/desktop и mobile используют один контракт.

## WP2 - Backend-порт `UserDataStore` и IDB-реализация

**Статус: выполнен и смержен в PR #104 (merge `4ea03d7`).** Порт транзакций
описан, IDB-логика перенесена в `IdbBackend`, доменные модули работают через
backend-порт, атомарность и общий контрактный набор для `IdbBackend`
сохранены. `mediaMeta` и `schema.ts` v3 остаются в WP1.

**Файлы:**
- новые `modules/userdata/src/storage/types.ts`, `storage/idbBackend.ts`,
  `storage/contract.ts` (тестовый набор);
- рефакторинг `store.ts`, `database.ts`, `profiles.ts`, `family.ts`,
  `torrents.ts`, `mediaLinks.ts`, `sources.ts`, `reconcile.ts`, `export.ts`,
  `sync/conflicts.ts`, `sync/pull.ts`, `sync/pushQueue.ts`.

**Задачи:**
- [x] Описать порт транзакций: области `readonly|readwrite`, набор stores,
      `get`/`getAll`/`put`/`delete`/`clear`, курсоры по индексам, `meta`,
      commit/abort, ошибки `UserDataError`.
- [x] Перенести текущую IDB-логику в `IdbBackend`; `UserDataStore` становится
      фасадом доменных методов поверх backend-порта. Публичные сигнатуры
      `UserDataStore` и sync-модулей сохранить.
- [x] Убрать прямые `IDBTransaction`/`store.database.db` из доменных модулей;
      оставить их только в `IdbBackend` и тестовых helper'ах.
- [x] Сохранить атомарность: запись данных и outbox-op в одной транзакции;
      `ackOps`, cursor/generation, profile recovery, wipe и snapshot применяются
      атомарно.
- [x] Расширить `export.ts`/`import.ts` на backend-порт и device-local список;
      `mediaMeta` не синхронизируется и не экспортируется в account sync.
- [x] Прогнать все существующие тесты `@omp/userdata` без ослабления
      поведения; добавить общий контрактный набор, который запускается и на
      `IdbBackend` (`fake-indexeddb`), и позже на `SqliteBackend`.

**Выход WP2:** TV/desktop не сломаны, persistence-модули не зависят от IDB.

## WP3 - SQLite backend и схема

**Файлы:**
- новые `modules/userdata/src/storage/sqliteBackend.ts`,
  `storage/sqliteSchema.ts`, `storage/sqliteMigrations.ts`;
- тесты `storage/sqliteBackend.test.ts`, `storage/contract.test.ts`.

**Задачи:**
- [ ] Определить таблицы SQLite для всех stores: `progress`, `history`,
      `watchlist`, `favorites`, `ratings`, `lists`, `listItems`, `prefs`,
      `profiles`, `torrents`, `torrentMediaLinks`, `torrserverSources`,
      `torrentSources`, `meta`, `outbox`, `mediaMeta` (и `releaseState` при
      утверждении).
- [ ] Ключи:
  - `progress`: PK `(profile_id, media_type, tmdb_id, season, episode)`;
  - `history`: PK `event_id`, индекс `(profile_id, started_at)`;
  - `watchlist`: PK `(profile_id, media_type, tmdb_id)`, индекс `(profile_id, updated_at)`;
  - `lists`: PK `list_id`; `listItems`: PK `(list_id, media_type, tmdb_id)`;
  - `profiles`: PK `profile_id`; `meta`: PK `key`; `outbox`: PK `op_id`,
    индексы `created_at`, `entity`;
  - `mediaMeta`: PK `(media_type, tmdb_id)` или `key` по решению WP0.
- [ ] Поля ADR-039 в таблицах: `watchlist.status`, `watchlist.updated_at`,
      `history.deleted`, `history.device_name`, `progress.deleted`.
- [ ] Миграции через `PRAGMA user_version`: шаг 1 -> текущая схема, шаги
      только additive; отказ при downgrade и неизвестной версии в стиле
      `SCHEMA_DOWNGRADE`/`SCHEMA_VERSION_UNKNOWN`.
- [ ] Реализовать `open`, `close`, `deleteDatabase`, `transaction`
      (commit/rollback), `get`, `getAll`, `put`, `delete`, `clear`,
      индексные выборки и `meta`; ошибки маппить в `UserDataError`.
- [ ] Учесть особенности SQLite: одиночное соединение или очередь записей,
      явный `BEGIN IMMEDIATE` для write-транзакций, `busy_timeout`, откат при
      любой ошибке, отсутствие секретов в БД, безопасное логирование без
      персональных данных.
- [ ] Прогнать общий контрактный набор на `SqliteBackend` с fake-драйвером;
      проверить, что IDB-тесты и SQLite-тесты проверяют одинаковые правила.

**Выход WP3:** SQLite-хранилище проходит те же контрактные тесты, что IDB.

## WP4 - Mobile driver и app-wiring

**Файлы:**
- `apps/mobile/package.json` (только exact `@op-engineering/op-sqlite@19.1.1`),
  `pnpm-lock.yaml` (точечно);
- новые `apps/mobile/src/platform/sqlite/` (адаптер `SqliteDriver` и
  production-реализация поверх op-sqlite);
- новые `apps/mobile/src/services/userData/` (composition root: открытие
  `omp-userdata-local` или `omp-userdata-<accountId>`, `SyncEngine`,
  lifecycle login/logout, deviceId/deviceName);
- `apps/mobile/src/app/App.tsx`, `backendAuth.ts` при необходимости,
  `platform/uuid.ts`, secure storage.

**Задачи:**
- [ ] Добавить exact-зависимость и адаптер с минимальным API:
      `openDatabase`, `execute`, `query`, `transaction`, `executeBatch`,
      `close`, `deleteDatabase`, `userVersion`.
- [ ] В composition root выбрать базу:
  - нет аккаунта -> `omp-userdata-local`, без сети и без outbox-отправки;
  - есть аккаунт -> `omp-userdata-<accountId>`, обычный `SyncEngine`;
  - при logout аккаунта - drain/stop как в `apps/client`, удаление только
    аккаунтной БД, `omp-userdata-local` не трогать.
- [ ] Device id: использовать существующий генератор UUIDv7 (CSPRNG fail-closed)
      и хранить device-local запись `deviceId` в `meta`/secure storage по
      ADR-030; deviceName брать из настроек/ОС или не передавать, если пусто.
- [ ] Подключить `SyncApi` транспорт (`@omp/userdata-transport` или mobile
      адаптер), registration gate, `start` при входе/старте, `online` и
      интервал; ретраи и hold-коды не ослаблять.
- [ ] Проверить жизненный цикл Android/iOS: фоновый режим не должен ломать
      транзакции; БД не открывать дважды на один контейнер; закрытие при
      logout; ошибки открытия показывать тегом, без payload.
- [ ] Тесты: fake-драйвер для логики composition root, unit-тесты адаптера;
      интеграция на реальном Android-устройстве (S21): open/close/migrate,
      CRUD, rollback, delete, sync с тестовым backend; iOS - после WP0.

**Выход WP4:** mobile использует SQLite в локальном и аккаунтном режимах.

## WP5 - Импорт `omp.history.v1` в локальный контейнер

**Файлы:**
- новый `apps/mobile/src/services/historyMigration.ts` и тесты;
- `apps/mobile/src/services/history.ts` (читать из SQLite или стать фасадом
  совместимости);
- `apps/mobile/src/ui/HomeScreen.tsx`/`CatalogDetailScreen.tsx`/`WatchSheet.tsx`
  в части «Продолжить», «Моё», «×» и «Очистить историю»;
- `apps/mobile/src/data/app-storage.ts` только для trusted preload старого
  ключа.

**Задачи:**
- [x] Сохранить текущий разбор `omp.history.v1`: trusted preload/retryRead,
      повреждённые записи пропускаются, лимит 30, дубли по `key` схлопываются
      как сейчас.
- [x] При первом старте после подключения userdata выполнить импорт одной
      транзакцией SQLite в `omp-userdata-local`:
  - `profiles`: найти/создать один локальный личный профиль (UUID клиента);
  - `history`: по событию на запись, новый `eventId` сохраняется в строке,
    `profileId` локального профиля, `mediaType=kind`, `tmdbId=id`,
    `season=0`, `episode=0`, `positionMs=0`, `durationMs=0`,
    `completed=false`, `startedAt=watchedAt`, `endedAt=watchedAt`,
    `deviceId` устройства, `deviceName` при наличии, `deleted=false`;
  - `progress`: ключ `(profileId, mediaType, tmdbId, 0, 0)`, `positionMs=0`,
    `durationMs=0`, `completed=false`, `updatedAt=watchedAt`,
    `deleted=false`; это маркер, не реальный прогресс;
  - `watchlist`: только если по ключу нет ни живой строки, ни tombstone -
    создать `status='watching'`, `addedAt=watchedAt`, `updatedAt=watchedAt`,
    `deleted=false`; живую строку и tombstone не менять;
  - `mediaMeta`: `title`, `poster`, `year`, `rating` для офлайн-показа;
  - `meta.localHistoryMigrationV1`: `{version: 1, migratedAt, count}`.
- [x] Импорт не создаёт outbox и не отправляет данные в сеть. Локальный
      контейнер не синхронизируется.
- [x] При ошибке транзакция откатывается, маркера нет, повтор безопасен.
      Пока импорт не завершён, старый ключ только читается; двойной записи в
      старый и новый store нет.
- [x] Переключить чтение «Продолжить»/«Моё» на SQLite-фасад. Для совместимости
      с текущим UI: история одного материала может иметь несколько событий;
      фасад истории выбирает последнее событие на материал (сортировка по
      `startedAt`/`endedAt`) и ограничивает 30, либо UI явно переводится на
      список событий. Нулевые `progress`-маркеры не показывать в «Продолжить».
- [x] Кнопки «×» и «Очистить историю» перевести на delete-op ADR-039:
      удаление события `history` ставит tombstone; очистка истории ставит
      tombstone на `history` и живой `progress` профиля; локально строки
      остаются tombstone до pull/clear.
- [x] Удалить старый ключ `omp.history.v1` только после успешного коммита
      локального импорта и переключения чтения на новый store; без read-only
      backup. При прямом переносе в аккаунт - после коммита и подтверждения
      пользователем. До успешного коммита ключ не удалять.
- [x] Тесты: 0/1/N записей, лимит 30, дубли, повреждённые записи, trusted
      preload failure и повтор, откат транзакции, повтор без дублей, поля
      `history`/`progress`/`watchlist`, `mediaMeta` без сети, фильтр tombstone,
      «×» и «Очистить историю».

**Выход WP5:** локальная история и прогресс живут в SQLite; старый AsyncStorage
не является источником истины после импорта.

## WP6 - Перенос локального контейнера в аккаунт

**Файлы:**
- новый `apps/mobile/src/services/localTransfer.ts` и тесты;
- UI подтверждения/выбора профиля (экран или модальное окно в `apps/mobile`);
- composition root `services/userData/`.

**Задачи:**
- [x] Запускать перенос только после: явного согласия пользователя,
      успешного bootstrap/pull аккаунтной БД и выбора целевого личного
      профиля (ADR-020 §16: map/rename или явный выбор). До этого локальная
      база цела, placeholder-UUID не пушится.
- [x] Выполнить перенос одной транзакцией SQLite в `omp-userdata-<accountId>`:
  - скопировать строки с целевым `profileId`;
  - `history`: `eventId` сохраняется; если eventId уже есть - пропустить;
    разные события одного материала разрешены;
  - `progress`: если ключ уже есть (живая или tombstone строка) - сохранить
    существующую, нулевой маркер её не перезаписывает; иначе создать маркер;
  - `watchlist`: если живая строка уже есть - не менять; если есть tombstone -
    новую строку не создавать; если по ключу нет ни живой строки, ни tombstone -
    создать `watching`; конфликт `baseSeq`/`TOMBSTONED` решают обычные правила
    ADR-017/ADR-039, сервер побеждает;
  - `mediaMeta` копировать в device-local кеш целевого контейнера;
  - создать outbox-ops `history`/`progress`/`watchlist` с `intent: add`,
    `opId` и `profileDataEpoch` целевого профиля (до подтверждения профиля
    ops не уходят на wire);
  - записать `meta.localHistoryTransferV1` с идентификатором локального
    контейнера.
- [x] После коммита пометить локальную базу
      `meta.transferredToAccountId=<accountId>` и удалить её. При сбое
      удаления повтор для того же аккаунта видит маркер и не дублирует данные.
- [x] Запретить перенос во второй аккаунт после пометки; logout аккаунта
      удаляет только `omp-userdata-<accountId>`; `omp-userdata-local` не
      затрагивается.
- [x] После успешного коммита и подтверждения пользователем удалить
      `omp.history.v1` без read-only backup.
- [x] Обработать отказ пользователя, отсутствие сети, незавершённый
      bootstrap/pull: перенос отложен, локальные данные целы, повторное
      предложение при следующем входе. В логах только счётчики и тег ошибки.
- [x] Тесты: успешный перенос, map/rename профиля, bootstrap gate, защита
      существующего `progress`/`watchlist`, skip дублей `history`,
      `profileDataEpoch`, повтор после сбоя, удаление локальной БД, запрет
      второго аккаунта, отказ/нет сети/logout, два аккаунта на устройстве.

**Выход WP6:** локальные данные переезжают в аккаунт без потери и без
перезаписи серверного прогресса.

## WP7 - Player API и экраны (после утверждения ADR-038)

**Файлы:**
- `apps/mobile/src/platform/player/` и `services/watching.ts` (или аналог);
- `apps/mobile/src/ui/` экраны «Продолжить»/истории/`watchlist`.

**Задачи:**
- [ ] Реализовать минимальный контракт событий ADR-038: `ready`, `started`,
      `paused`, `position`, `ended`, `stopped`, `getSnapshot()`.
- [ ] Слой интеграции добавляет `profileId`, `mediaType`, `tmdbId`, `season`,
      `episode`, `deviceId`, `deviceName`, `dataEpoch`; `eventId` генерирует
      слой интеграции.
- [ ] `progress`: обновлять на `started`, `position`, `paused`, `ended`,
      `stopped` по LWW; `completed=true` только на `ended`; при `stopped`
      `completed=false`; `ended` требует `durationMs > 0`.
- [ ] `history`: append-only один раз на сеанс на `ended`/`stopped`;
      `paused`/`position` историю не создают.
- [ ] После реального просмотра нормальный `progress` заменяет нулевой
      маркер импорта; экран «Продолжить» читает только живые строки с
      `deleted !== true`.
- [ ] Если ADR-038 ещё draft: этот WP не входит в первый релиз mobile userdata;
      импорт и перенос работают без него.

## WP8 - Проверка, документация, релиз

- [ ] Обязательные команды:
  - `pnpm --filter @omp/userdata test` и `typecheck`;
  - `pnpm --filter @omp/mobile test` и `typecheck`;
  - `pnpm --filter @omp/userdata build` и сборка mobile Android;
  - при наличии macOS - iOS build и тесты на устройстве;
  - backend-тесты не менять, если серверный контракт не меняется.
- [ ] Обязательные сценарии на реальном Android-устройстве: миграция
      `omp.history.v1`, повторный запуск без дублей, offline-показ «Моё»,
      «×»/«Очистить историю», login/bootstrap/push/pull, logout, перенос
      в аккаунт, второй аккаунт, удаление БД, `PRAGMA integrity_check`.
- [ ] iOS: повторить те же сценарии после появления macOS/устройства; иначе
      явно указать ограничение приёмки.
- [ ] Проверить логи на отсутствие персональных данных (названия, tmdbId,
      история, deviceName, токены).
- [ ] Обновить документацию после реализации: ADR-023 (статус), ADR-030
      Final Amendment 2 -> approved/статус, `04-Modules/User Data.md`,
      `06-Backend/User Data and Sync.md` при изменении клиентских правил,
      ТЗ mobile, `12-Development/Code Map.md`.
- [ ] Не коммитить и не пушить без разрешения владельца; не включать чужие
      изменения из рабочего дерева.

## Порядок выполнения и зависимости

1. WP0 решения + WP1 контракт ADR-039.
2. WP2 backend-порт + IDB без регрессий.
3. WP3 SQLite backend + контрактные тесты.
4. WP4 mobile driver + local container + app-wiring.
5. WP5 импорт `omp.history.v1` + переключение экранов.
6. WP6 перенос в аккаунт.
7. WP7 Player API (отдельный срез после ADR-038).
8. WP8 полная проверка и документация.

WP2 и WP3 можно вести параллельно только после фиксации порта; WP5 и WP6
не начинать до утверждения Final Amendment 2 ADR-030.

## Открытые вопросы реализации

Вопросы 1-4 исходного черновика закрыты в Final Amendment 2 ADR-030:
нулевые `progress` не показываются в «Продолжить»; `watching` создаётся только
без живой строки и tombstone; `omp.history.v1` удаляется после успешного
коммита без read-only backup; `omp.favorites.v1` не переносится.

Вопрос про `mediaMeta` закрыт в WP0 (решение владельца 2026-12-31): store
входит в общую схему `@omp/userdata`, schema v3.

1. Кто и когда показывает UI подтверждения переноса: onboarding после входа,
   экран «Моё» или настройки? Нужен минимальный экран с выбором профиля и
   отказом.
2. Какой лимит/представление истории после перехода на append-only: фасад
   показывает последнее событие на материал (30 записей) или UI показывает
   все события? Предложение: сначала фасад последнего события на материал,
   затем отдельный UX multi-event истории.

## Риски

- **Большой рефакторинг WP2:** текущие модули глубоко используют IDB; без
  общего контрактного набора можно сломать TV/desktop. Митигация: сохранить
  публичный API, сначала перевести все вызовы на backend-порт, прогонять
  полный набор `@omp/userdata` после каждого шага.
- **Размер op-sqlite:** tarball 111 МБ, распаковано около 352 МБ, APK +5.9
  МиБ; это влияет на CI/установку и размер приложения. Митигация: exact
  `19.1.1`, отдельный build gate, не обновлять другие зависимости.
- **iOS не проверен:** нужен macOS/Xcode; без него iOS-часть не считать
  принятой.
- **Двойной источник истории:** до переключения UI старый `omp.history.v1`
  и SQLite могут разойтись. Митигация: импорт одной транзакцией, маркер,
  старый ключ только читается до успешного коммита, затем удаляется; штатный
  backup-экспорт доступен отдельно.
- **Нулевой progress и серверный прогресс:** перенос не должен перезаписывать
  реальный прогресс. Митигация: bootstrap/pull gate, сохранение существующей
  строки при любом совпадении ключа, LWW-правила сервера.
- **Утечка персональных данных в логи:** митигация: только счётчики и теги
  ошибок, проверка тестами/ревью.
