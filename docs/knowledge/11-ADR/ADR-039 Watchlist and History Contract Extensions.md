---
type: adr
id: ADR-039
status: approved
date: 2026-12-30
approved: 2026-12-30
decision_owner: spacesarmat (repository owner)
tags: [adr, userdata, sync, watchlist, history, progress, mobile, contract]
---

# ADR-039: Расширение контракта `watchlist`, `history` и `progress` (`status`, `updatedAt`, `deleted`, `deviceName`)

## Status

Approved (редакция 3 от 2026-12-30, утверждён владельцем 2026-12-30).
Подготовлен по черновику ТЗ `01-Project/Mobile Watchlist and New Releases
Specification.md`; решения по открытым вопросам зафиксированы в версии 0.2.
Номер 039 - следующий после draft ADR-038. Утверждение включает amend к
ADR-017 (запись от 2026-12-30 в разделе Amendment).

Блокеры ревью закрыты: удаление и revival профиля - раздел 5, retention -
раздел 6, синхронизация удаления `progress` - раздел 7, точный контракт
delete-op - разделы 3 и 7.3. Backend-часть реализована 2026-12-30: миграция
0011, поля watchlist/history/progress и delete-op в `sync.go`, retention purge
job через `deletion_audit` (раздел 6.3). Клиентские типы/UI и перенос
mobile-истории остаются отдельными шагами.

Связан с ADR-016 (stores), ADR-017 (протокол sync), ADR-020 (профили),
ADR-023 (mobile storage), ADR-029 (wipe generation), ADR-030 (offline-first).
Amend'ит правило append-only для `history` и правило tombstone для `progress`
из ADR-017 в части удаления (approved 2026-12-30).

## Context

- Черновик ТЗ вводит список «Моё» со статусами «Добавлено» / «Смотрю» /
  «Просмотрено» и синхронизацию статусов между устройствами аккаунта.
- Сейчас `watchlist` на сервере (`backend/migrations/0002_userdata.sql`)
  хранит только `added_at`, `deleted`, `seq`. В `modules/userdata/src/types.ts`
  запись watchlist содержит `(profileId, mediaType, tmdbId, addedAt, deleted)`.
  Статус и `updatedAt` негде хранить, поэтому «Смотрю» на другом устройстве
  расходится.
- Сейчас `history` на сервере append-only (`appendOK: true` в
  `backend/internal/userdata/sync.go`): вставка по `eventId` идёт только
  INSERT, повторный `eventId` даёт `conflict`; поля `deleted` у таблицы и
  сущности нет. Удаление записи истории и «Очистить историю» на всех
  устройствах без tombstone невозможны: после pull удалённое вернётся.
- При удалении личного профиля действует правило 16 ADR-020 / ADR-017:
  `progress` и `history` физически удаляются, `data_epoch` растёт,
  `progress_history_wiped` становится `true`; каскадные tombstones получают
  только `watchlist/favorites/ratings/prefs/lists/listItems` с маркером
  `cascade_deleted_by`. При revival профиля восстанавливаются только строки с
  этим маркером; `progress` и `history` не восстанавливаются.
- В `history` есть `deviceId`, но нет имени устройства. Показывать «на чем
  смотрели» без имени нельзя: у другого устройства нет гарантированного
  доступа к списку устройств, а переименование устройства не должно менять
  старые записи.
- Обратная совместимость: старые клиенты (TV/desktop, ранние mobile) пишут
  `watchlist` без `status`/`updatedAt` и `history` без `deviceName`. Их
  данные и ops не должны ломать новый контракт.

## Decision Drivers

- Один источник истины по статусам «Моё» на всех устройствах аккаунта.
- Удаление истории и очистка должны синхронизироваться между устройствами.
- Минимум новых полей и additive-миграции без смены модели sync.
- Сохранить LWW по `seq`, идемпотентность `opId`, tombstones и retention.
- Не ломать старых клиентов и уже сохранённые записи.
- Не хранить секреты и лишние персональные данные; имя устройства - снимок
  метки, которую задал пользователь.

## Considered Options

- **A. Расширить существующие сущности `watchlist` и `history` полями из ТЗ
  (выбрано).** Additive-колонки, новые wire-поля, `history` получает
  tombstone удаления при сохранении append-only для обычных записей.
- **B. Новые сущности (`watchStatus`, `historyEvents`, `historyDeletes`).**
  Чистая модель, но дублирует ключи и sync-логику, требует новых pull/push
  сущностей и миграции клиентских stores. Отклонено.
- **C. Хранить статус только локально, историю чистить только локально.**
  Противоречит требованию синхронизации и приведёт к расхождению устройств.
  Отклонено.
- **D. Удаление истории через полный wipe или отдельный «prefs»-маркер.**
  Wipe удаляет всё, маркер в `prefs` не покрывает частичное удаление одной
  записи и retention. Отклонено.

## Decision

### 1. `watchlist`: поля, `updatedAt` и совместимость

1.1. **Новые поля:**
- `status` (`text NOT NULL DEFAULT 'added'`, CHECK
  `user_watchlist_status_check`: `added | watching | watched`);
- `updatedAt` (`updated_at timestamptz NOT NULL`; при миграции
  `updated_at = added_at`, в API - целое число epoch ms, как `addedAt`).
Wire-поля `status` и `updatedAt` добавляются в `entitySpec` `watchlist`.
Изменение статуса - update-op с `baseSeq` наблюдавшейся записи; удаление -
существующий tombstone `deleted`.

1.2. **Кто задаёт `updatedAt`.** `updatedAt` задаёт клиент (epoch ms) в момент
пользовательского действия: add, смена статуса, revive. Сервер проверяет
формат и хранит значение как есть. `updatedAt` - информационная метка для
показа и сортировки; конфликты и порядок решает только `seq` (LWW), часы
клиента не участвуют в выборе победителя.

1.3. **Изменение статуса.** `addedAt` не меняется. Новый клиент отправляет
`status`, `updatedAt` и `baseSeq`; допустима как полная запись, так и
частичная (только изменяемые поля и ключ). Если `baseSeq` устарел, сервер
возвращает `conflict` с актуальной записью (включая `status` и `updatedAt`),
клиент применяет серверное значение.

1.4. **Повторное добавление (revive).** Явный `revive: true` с `baseSeq`
tombstone переводит строку в живую и всегда сбрасывает `status` в `added`.
`updatedAt` берётся из op, если поле передано, иначе равен `addedAt` из op.
Без `revive` update в tombstone отклоняется `TOMBSTONED`, как сейчас.

1.5. **Обратная совместимость и отсутствующие поля.** Сервер различает
«поле отсутствует в `fields`» и «поле передано со значением `null`/пусто».
- Add (новая строка): отсутствующие `status` и `updatedAt` получают
  `status='added'`, `updatedAt=addedAt` (для старого клиента).
- Update живой строки: отсутствующее поле сохраняет значение из текущей
  строки. Это касается и старого клиента, который шлёт полную запись без
  новых полей, и частичного op нового клиента. Явный `null`, пустая строка
  или недопустимое значение дают `rejected` для этого op, батч не
  откатывается.
- Revive: отсутствующие поля получают `status='added'`,
  `updatedAt=addedAt` (см. 1.4).
- Delete-op: отсутствующие `status` и `updatedAt` не меняют значения строки.
- Старые строки после миграции уже имеют `status='added'` и
  `updatedAt=addedAt`, поэтому pull/bootstrap отдают их без специальных
  значений по умолчанию.
- `updatedAt` валиден, если это целое число больше 0 (epoch ms) в пределах
  безопасного целого JS; будущее время не запрещается, прошлое не
  ограничивается.
- `status` валиден только из allowlist; регистр учитывается.

### 2. `history`: поля и удаление

2.1. **Новые поля:**
- `deleted` (`boolean NOT NULL DEFAULT false`);
- `deviceName` (`device_name text NULL`, канонический формат - в разделе 4).
Wire-поля `deviceName` и `deleted` добавляются в `entitySpec` `history`;
`history` получает `hasDelete: true` при сохранении `appendOK: true`.

2.2. **Append-only для обычных событий.** Вставка события с новым `eventId`
работает как сейчас. Повторный `eventId` даёт `conflict`; update полей
существующей живой строки (включая `deleted: false` и смену `positionMs`)
по-прежнему отклоняется; revive для `history` не вводится - удалённое
событие не воскресает.

2.3. **Единственное исключение - явный delete-op.** Сервер помечает живую
строку `deleted=true`, выдаёт новый `seq`, не меняет остальные поля строки и
отдаёт изменение в pull/bootstrap с `deleted: true`. Точный формат и правила
- в разделе 3. После tombstone строка не обновляется; повторный delete-op
отклоняется `TOMBSTONED`, клиент убирает op.

2.4. **Очистка истории** - delete-op на каждую живую запись `history`
профиля (клиент создаёт ops в outbox, батчами по существующим правилам).

2.5. **Срок хранения истории в настройках** - клиент удаляет старые записи
локально и ставит delete-op, поэтому очистка одинакова на всех устройствах.
Сервер не хранит пользовательскую настройку срока и не удаляет живые записи
истории по ней.

### 3. Точный формат delete-op для `history`

Канонический op нового клиента:

```json
{
  "opId": "<uuid>",
  "entity": "history",
  "entityKey": "<eventId>",
  "profileDataEpoch": "<epoch>",
  "baseSeq": 42,
  "deleted": true,
  "fields": {
    "profileId": "<profileId>",
    "mediaType": "movie",
    "tmdbId": 550,
    "season": 0,
    "episode": 0,
    "positionMs": 5000,
    "durationMs": 100000,
    "completed": false,
    "startedAt": 1000,
    "endedAt": null,
    "deviceId": "<deviceId>",
    "deviceName": "Phone",
    "deleted": true
  }
}
```

Правила:
- `entity` = `history`, `entityKey` = `eventId` (UUID строки истории).
- `deleted: true` обязателен на верхнем уровне op; `fields.deleted: true`
  дублируется для совместимости с текущим разбором (`isDelete`). Если
  верхний уровень и `fields.deleted` расходятся, op отклоняется.
- `fields.profileId` обязателен: по нему сервер определяет владельца и
  проверяет profile-scope. Он должен совпадать с `profile_id` сохранённой
  строки, иначе `rejected` (scope mismatch/entity unknown по текущим
  правилам).
- `profileDataEpoch` обязателен, как для любого `history` op. Устаревшая эпоха
  даёт `rejected PROFILE_DATA_STALE_EPOCH` (op остаётся на удержании), как
  сейчас.
- `baseSeq` необязателен. Если передан и не равен текущему `seq` живой
  строки - `conflict` с актуальной серверной строкой. Без `baseSeq` delete
  применяется к живой строке по LWW.
- `intent` можно не передавать или передать `"update"`. `intent: "add"`,
  `revive: true` с delete-op запрещены и отклоняются.
- Сервер не берёт из `fields` значения полей события для записи: меняются
  только `deleted=true` и `seq`. Остальные поля в `fields` нужны для
  совместимости и проверки владельца; клиент нового образца присылает полную
  наблюдаемую запись. Минимально допустимый набор для сервера -
  `fields.profileId` и `fields.deleted=true`; расхождение `profileId` со
  строкой отклоняется.
- Удалённая по сроку или отсутствующая строка (`eventId` не найден): delete-op
  отклоняется `rejected ENTITY_NOT_FOUND`, новая tombstone-строка не
  создаётся.
- Уже tombstone-строка: `rejected TOMBSTONED`.
- `deleted: false` в обычном op - это не delete-op: для живой строки он
  попадает под append-only conflict, как обычный update.
- Ошибки валидации - per-op `rejected`, весь батч не откатывается.
- После применения delete-op клиент при pull скрывает строку с
  `deleted=true` из ленты истории; в bootstrap до purge такие строки также
  приходят с `deleted=true`.

### 4. Канонический формат `deviceName`

- `deviceName` - снимок имени устройства на момент создания события истории
  (старт, пауза, конец, handoff). Событие создаётся один раз и не
  переписывается; переименование устройства не меняет старые записи.
- Источник: настройка имени устройства в OMP. Если она не задана, клиент
  использует имя устройства ОС, если платформа его отдаёт, иначе поле не
  передаётся.
- В БД и wire канонично: `NULL` или строка. Пустая строка и строка только из
  пробелов не хранятся - это `NULL` (поле в wire не передаётся или `null`,
  клиент показывает «Это устройство»).
- Перед сохранением строка обрезается по Unicode-пробелам с обоих краёв и
  приводится к Unicode NFC. Длина - от 1 до 100 кодовых точек (рун) после
  обрезки. Строка длиннее 100 рун отклоняется `rejected` для этого op.
- Управляющие символы (U+0000-U+001F, U+007F-U+009F) запрещены; emoji,
  пробелы внутри и любой регистр сохраняются как ввёл пользователь.
- `deviceName` необязателен для старых клиентов и для событий без имени. При
  отсутствии поля новая строка получает `NULL`; на существующую строку
  `history` поле не меняется (обычный update запрещён append-only).
- Pull/bootstrap отдают `deviceName` для непустых значений; при отсутствии
  поля в ответе клиент показывает «Это устройство». Старые записи не
  мигрируются.
- `deviceName` не логируется вместе с историей и `accountId`, как и остальные
  персональные данные истории.

### 5. Удаление и восстановление профиля

- Audit/wipe правило 16 сохраняется без изменений. При удалении личного
  профиля `user_history` и `user_progress` физически удаляются в той же
  транзакции, что и tombstone профиля; удаляются и живые записи, и уже
  удалённые (tombstone) записи истории и прогресса. Tombstone для `history` и
  `progress` создаётся только для отдельных удалений и очистки, не для
  удаления профиля.
- `history` и `progress` не получают `cascade_deleted_by` и не входят в каскад
  `cascadeProfileDelete`; `data_epoch` профиля увеличивается, маркер
  `progress_history_wiped=true` сохраняется, `progress`/`history` чистятся
  физически.
- При revival профиля `history` и `progress` не восстанавливаются. Новые
  события после revival пишутся с новой эпохой `dataEpoch`; старые ops
  истории и прогресса с прежней эпохой отклоняются
  `PROFILE_DATA_STALE_EPOCH`.
- `watchlist` остаётся в каскаде tombstone с `cascade_deleted_by`: при
  удалении профиля живые строки tombstone-ятся с новым `seq`, при revival
  восстанавливаются ровно строки с маркером этого профиля, с теми же
  `status` и `updatedAt`; более ранние индивидуальные tombstones остаются
  удалёнными. `status` и `updatedAt` не меняют каскад и revival.
- Удаление аккаунта и wipe generation (ADR-029) работают по текущим
  правилам: очищаются все данные аккаунта, включая `history`, `progress` и
  `watchlist`; gate по `generation` и `retained_seq` не меняется.

### 6. Retention

6.1. **Механизм: `deletion_audit`, без колонки `deleted_at`.**
- Источник срока хранения tombstone - существующая append-only таблица
  `deletion_audit(id, account_id, entity, seq, at)`
  (`backend/migrations/0003_deletion_audit.sql`). Она уже хранит `entity`,
  `seq` и `at` коммита удаления (только account/entity/seq/at, без
  персональных данных). Push delete-op пишет audit-строку в той же
  транзакции через `PGDeletionAuditor` (`SetDeletionAuditor` в
  `backend/cmd/omp-server/main.go`).
- `deleted_at` не добавляется: он потребовал бы новую колонку и заполнение
  времени во всех tombstone-таблицах, тогда как `deletion_audit` уже даёт
  время и `seq`. Условие корректности: любая ветка, создающая tombstone с
  retention, пишет `deletion_audit` в той же транзакции с тем же `seq`.
- Условие выполнено: push delete-op `history`/`progress` помечает удаление
  как `wasDeletion=true`, а `cascadeProfileDelete` пишет `deletion_audit` на
  каждый каскадный tombstone (`entity`, `seq`, `at` транзакции) в той же
  транзакции. Для `history`/`progress` удаление профиля физически удаляет
  строки и tombstones не создаёт (раздел 5).
- Tombstones без пары в `deletion_audit` (в том числе старые каскадные
  tombstones до этой доработки) purge не удаляет: без audit-времени срок не
  считается. Нужен ли backfill таких строк - открытый вопрос реализации
  (Open Questions).

6.2. **Сроки и условия purge.**
- Tombstones `history` (обычное удаление и очистка по сроку хранения) и
  `progress` (только «Очистить историю»): 90 дней от `deletion_audit.at`.
- Tombstones `watchlist`: 90 дней для обычных удалений; 30 дней для
  каскадных tombstones удаления профиля (`cascade_deleted_by IS NOT NULL`),
  срок считается от `deletion_audit.at` каскада.
- Удаление профиля для `history`/`progress`: 0 дней, физическое удаление
  сразу (раздел 5).
- Целевое правило для purge job: удалять строку только если она всё ещё
  `deleted=true` и её текущий `seq` равен `deletion_audit.seq` для
  `(account_id, entity)`. Если `progress` возрождён новой записью
  (`deleted=false`, новый `seq`) или строка перезаписана, старый audit не
  трогает живую строку. Живые строки purge не удаляет.
- При реализации purge должен идти в одной транзакции на аккаунт под
  `lockAccount`: физически удалять подходящие строки и поднимать
  `retained_seq` до максимального удалённого `seq` (если удалённых нет, не
  менять). При откате транзакции `retained_seq` не меняется. Клиент с
  курсором ниже `retained_seq` получает `full_resync_required` и bootstrap.
- После purge запись истории или прогресса не хранится и не
  восстанавливается; аудиторская копия удалённых записей не создаётся.
  `deletion_audit` остаётся append-only, и purge не должен его чистить.
- Клиентский срок хранения 30/90/365 дней или «бессрочно» - отдельная
  пользовательская настройка: он лишь порождает delete-ops для `history`,
  а 90 дней в этом разделе - срок жизни tombstone на сервере.

6.3. **Статус в коде (2026-12-30): purge job реализован.**
- `backend/internal/userdata/retention.go` реализует `Service.PurgeRetention`:
  удаляет только подходящие tombstones `history`/`progress`/`watchlist` по
  `deletion_audit` и срокам 6.1-6.2, в одной транзакции на аккаунт под
  `lockAccount` поднимает `retained_seq` до максимального удалённого `seq`.
- `backend/cmd/omp-server/retention.go` запускает purge раз в час; ошибки
  пишутся в лог и не завершают сервер. Push delete-op `history`/`progress`
  и каждый каскадный tombstone `cascadeProfileDelete` пишут `deletion_audit`
  с тем же `seq` в той же транзакции. Тесты покрывают сроки 89/90/91 и
  29/30/31 день, возрождённый `progress`, откат и `full_resync_required` при
  курсоре ниже `retained_seq` (`retention_test.go`).

### 7. Удаление `progress` и синхронизация «Очистить историю»

7.1. **Контракт.** `user_progress` получает колонку `deleted boolean NOT NULL
DEFAULT false`; wire-поле `deleted` добавляется в `entitySpec progress`;
сущность получает `hasDelete: true`. `progress` остаётся LWW по `seq`, не
append-only. Строки с `deleted=true` не показываются в «Продолжить» и в
строке «где остановились».

7.2. **Что удаляет клиент.**
- «Очистить историю»: локально очищает историю и прогресс активного профиля
  и ставит delete-op на каждую живую строку `history` и `progress` этого
  профиля (батчами по существующим правилам; порядок не важен).
- «×» на одной записи истории: delete-op только на эту строку `history`;
  `progress` не трогается.
- Удаление старых записей по сроку хранения: delete-ops только на старые
  строки `history`; `progress` не трогается.
- Удаление профиля: физическая очистка `progress` и `history` без
  tombstones и без delete-ops (раздел 5).

7.3. **Формат delete-op для `progress`.** Канонический op нового клиента:

```json
{
  "opId": "<uuid>",
  "entity": "progress",
  "entityKey": "[\"<profileId>\",\"movie\",550,0,0]",
  "profileDataEpoch": "<epoch>",
  "baseSeq": 42,
  "deleted": true,
  "fields": {
    "profileId": "<profileId>",
    "mediaType": "movie",
    "tmdbId": 550,
    "season": 0,
    "episode": 0,
    "positionMs": 5000,
    "durationMs": 100000,
    "completed": false,
    "updatedAt": 1700000000000,
    "deleted": true
  }
}
```

Правила те же, что для `history` (раздел 3), с учётом ключа `progress`:
- `entityKey` - JSON-массив `(profileId, mediaType, tmdbId, season, episode)`
  в формате существующего `entitySpec progress`.
- `deleted: true` обязателен на верхнем уровне op и в `fields.deleted`;
  расхождение отклоняется.
- `fields.profileId` обязателен и должен совпадать с профилем из ключа и
  сохранённой строки; `profileDataEpoch` обязателен, старая эпоха даёт
  `PROFILE_DATA_STALE_EPOCH` (op остаётся на удержании).
- `baseSeq` необязателен; если передан и не равен текущему `seq` живой
  строки - `conflict` с актуальной серверной строкой. Без `baseSeq` delete
  применяется к живой строке по LWW.
- `intent` можно не передавать или передать `"update"`; `intent: "add"` и
  `revive: true` с delete-op запрещены.
- Сервер меняет только `deleted=true` и `seq`; `positionMs`, `durationMs`,
  `completed`, `updatedAt` и остальные поля строки сохраняются. Клиент
  нового образца присылает полную наблюдаемую запись; сервер принимает и
  минимальный набор: ключевые поля, `profileId`, `dataEpoch` и
  `deleted=true`.
- Отсутствующая строка (включая уже очищенную) - `rejected
  ENTITY_NOT_FOUND`, новая tombstone-строка не создаётся. Уже tombstone -
  `rejected TOMBSTONED`.
- Ошибки валидации - per-op `rejected`, весь батч не откатывается.

7.4. **LWW и новое появление прогресса.** После tombstone обычная запись
`progress` (старт, пауза, позиция) работает по LWW, а не по `TOMBSTONED`:
- если `baseSeq` не передан или равен `seq` tombstone, запись применяется,
  ставит `deleted=false` и новый `seq` (неявное возрождение прогресса);
- если `baseSeq` устарел, сервер возвращает `conflict` с tombstone-строкой,
  клиент применяет её и повторяет запись с новым `baseSeq`.
Это явное исключение из общего правила tombstone для `progress`: новый
просмотр после очистки должен снова создать прогресс, а старые клиенты не
должны «застревать» на отклонённых ops.

7.5. **Проверка TV/desktop и mobile по коду (2026-12-30) и pull/bootstrap.**
`progress` может приходить в pull и bootstrap с `deleted: true` и
`deleted: false`.
- Общий слой `modules/userdata`: тип `Progress` уже имеет `deleted?: boolean`
  (`src/types.ts`), `listContinueWatching` фильтрует `p.deleted !== true`
  (`src/store.ts:1623`), `listHistory` и `family.ts` также пропускают
  `deleted === true`. Фильтр готов и покрыт тестами (`store.test.ts`,
  `profiles.test.ts`). `pull.ts` пишет tombstone-строку в store как есть,
  поэтому фильтр нужен на чтении.
- TV/desktop (`apps/client`): `services/userDataSync.ts` поднимает
  `SyncEngine` и store, но блока «Продолжить» и вызова
  `listContinueWatching` в клиенте сейчас нет; чтения `progress` в UI нет.
  Tombstone-строки могут лежать в IndexedDB, но сейчас нигде не
  показываются. При добавлении «Продолжить» на TV/desktop использовать
  `listContinueWatching` (он уже фильтрует `deleted`).
- Mobile (`apps/mobile`): «Продолжить» в `ui/HomeScreen.tsx` (MineTab) читает
  локальный `services/history.ts` (AsyncStorage `omp.history.v1`,
  `HistoryRecord` без поля `deleted`), а не `progress` и не
  `listContinueWatching`. Локальная история не имеет tombstone-поля; mobile
  пока не читает `progress` из userdata. При подключении mobile к `progress`
  и userdata «Продолжить» должно читать через `listContinueWatching` или
  проверять `deleted !== true` явно; тест на tombstone обязателен.
- Вывод: сейчас ни TV/desktop, ни mobile не показывают `progress` в
  «Продолжить», поэтому риск показа `deleted=true` в текущем UI отсутствует;
  фильтр есть только в общем `modules/userdata` и пока не подключён к
  экранам. После подключения к `progress` оба клиента обязаны использовать
  этот фильтр. Старый клиент может продолжить писать прогресс: по правилу
  7.4 запись с актуальным `baseSeq` снова станет живой.

## Consequences

- `watchlist` и `history` остаются в одном протоколе sync; новых сущностей
  и новых pull/push-механизмов нет.
- Появляется явное исключение из append-only для `history` (только delete-op
  по правилам раздела 3). Правило 3/4 ADR-017 обновлено Amendment 2026-12-30,
  `06-Backend/User Data and Sync.md` обновлён под ADR-039.
- Клиентские типы `WatchlistItem`/`HistoryItem` в `modules/userdata`
  получают новые поля; IndexedDB-значения расширяются без смены ключей и
  индексов; mobile SQLite-схема создаётся сразу с новыми колонками.
- «Очистить историю» больше не удаляет только локально: изменение приходит
  на другие устройства после pull.
- ADR теперь покрывает и удаление `progress`: «Очистить историю» удаляет
  `history` и `progress` профиля на всех устройствах, а новый просмотр снова
  создаёт прогресс по LWW (раздел 7).
- Фактическая проверка (7.5): общий `modules/userdata` фильтрует
  `progress.deleted` в `listContinueWatching`, но TV/desktop и mobile
  «Продолжить» сейчас его не вызывают (TV/desktop не показывает progress;
  mobile читает локальную историю без `deleted`). Риск появится при
  подключении экранов к `progress`; использовать фильтр обязательно.
- Миграция
  `backend/migrations/0011_watchlist_history_progress_fields.sql` добавлена
  (additive, порядок после `0010_auth.sql`); колонка `deleted_at` не
  добавляется (раздел 6.1).
- Retention purge job по `deletion_audit` реализован (раздел 6.3); сроки
  90/30 дней, `retained_seq` и откат покрыты `retention_test.go`.
- Тесты: миграция и defaults, push/pull полей, delete-op истории и progress
  (включая отсутствующую строку, повторный delete, `baseSeq`, старую эпоху),
  LWW-возрождение progress, conflicts, обратная совместимость старых ops,
  удаление и revival профиля (история и прогресс не восстанавливаются),
  канонический формат `deviceName` - в
  `backend/internal/userdata/adr039_backend_test.go`; retention 90/30 дней,
  `retained_seq` и откат - в `backend/internal/userdata/retention_test.go`.

## Security and Platform Impact

- `deviceName` - пользовательская метка устройства; не логировать вместе с
  историей и `accountId` (правило privacy ADR-017), ограничить длину и
  запретить управляющие символы.
- Секреты не затрагиваются; в БД и на сервере их по-прежнему нет.
- Платформенного impact нет: изменение контракта и миграции backend;
  клиентские адаптеры (IndexedDB/SQLite) получают только новые поля.

## Implementation / Migration

1. Backend: миграция
   `0011_watchlist_history_progress_fields.sql`:
   - `ALTER TABLE user_watchlist ADD COLUMN status text NOT NULL DEFAULT
     'added' CONSTRAINT user_watchlist_status_check CHECK (status IN
     ('added','watching','watched'))`;
   - `ALTER TABLE user_watchlist ADD COLUMN updated_at timestamptz`;
   - `UPDATE user_watchlist SET updated_at = added_at WHERE updated_at IS
     NULL`; затем `SET NOT NULL`;
   - `ALTER TABLE user_history ADD COLUMN deleted boolean NOT NULL DEFAULT
     false`;
   - `ALTER TABLE user_history ADD COLUMN device_name text`;
   - `ALTER TABLE user_history ADD CONSTRAINT user_history_device_name_check
     CHECK (device_name IS NULL OR char_length(device_name) BETWEEN 1 AND
     100)`;
   - `ALTER TABLE user_progress ADD COLUMN deleted boolean NOT NULL DEFAULT
     false`.
2. Backend `sync.go`:
   - поля в `entitySpec`; `history` и `progress` получают `hasDelete: true`;
   - для `watchlist` update/delete отсутствующие `status`/`updatedAt`
     сохраняют значения строки, add/revive получают defaults (1.5);
   - для `history` отдельная ветка apply: delete-op только на живую строку,
     меняет лишь `deleted` и `seq`; отсутствующая строка -
     `ENTITY_NOT_FOUND`; обычные update остаются под append-only;
   - для `progress` delete-op меняет только `deleted=true` и `seq`, а
     обычная запись в tombstone применяется по LWW и снимает `deleted`
     (7.4);
   - валидация `status`, `updatedAt`, канонического `deviceName`;
   - `readRow`/`reconstructFields` отдают новые поля (для `history` -
     `deviceName`, если не NULL, и `deleted`; для `progress` - `deleted`).
3. `modules/userdata`: типы `WatchlistItem`, `HistoryItem`, `Progress`;
   enqueue ops (watchlist: `status` + `updatedAt`, delete истории и progress
   с полной строкой и `deleted: true`); применение pull/bootstrap и
   фильтрация tombstone в «Продолжить»; нормализация `deviceName` на
   клиенте; тесты двух устройств и обратной совместимости.
4. Клиенты: mobile (`services/watching.ts`, история/прогресс), TV/desktop -
   обновление типов и парсеров (неизвестные поля игнорируются, `deleted=true`
   в `progress` фильтруется, проверить); `watchlist` в `favorites` не
   переименовывать в этом ADR.
5. Документация (обновлена 2026-12-30): `06-Backend/User Data and Sync.md`
   (сущности, правила удаления истории и прогресса, retention),
   `04-Modules/User Data.md`, черновик ТЗ, Wiki Clients и Backend.
6. Retention purge job (реализован 2026-12-30):
   - `Service.PurgeRetention` выбирает tombstone-строки
     `history`/`progress`/`watchlist` по `deletion_audit` и срокам 6.2;
   - push delete-op `history`/`progress` (`wasDeletion=true`) и каждый
     каскадный tombstone `cascadeProfileDelete` пишут `deletion_audit` в той
     же транзакции с тем же `seq`;
   - строки удаляются, `retained_seq` поднимается до максимального
     удалённого `seq` в одной транзакции под `lockAccount`; повторный запуск
     идемпотентен;
   - `backend/cmd/omp-server/retention.go` запускает purge раз в час;
   - тесты (`retention_test.go`): 89/90/91 день для `history`/`progress`/
     обычного `watchlist`, 29/30/31 день для каскадного `watchlist`,
     возрождённый `progress` и tombstone без audit не удаляются, старый audit
     не трогает строку с новым `seq`, откат не поднимает `retained_seq`,
     курсор ниже `retained_seq` получает `full_resync_required`.

## Open Questions

Блокеров ревью не осталось; открытых вопросов по контракту нет. Открытые
вопросы реализации (не блокируют утверждение контракта, но блокируют
обещание работающего retention):

1. Старые tombstones без пары в `deletion_audit`: сделать одноразовый
   backfill с `at` = момент миграции или оставить без purge. До решения они
   не удаляются по сроку.

Проверка TV/desktop и mobile выполнена (раздел 7.5): общий слой фильтрует
`progress.deleted`, но экраны «Продолжить» пока читают не `progress`. Условие
реализации - при подключении экранов использовать `listContinueWatching` или
явный фильтр `deleted !== true`.

## Related Documents

- [[01-Project/Mobile Watchlist and New Releases Specification|Черновик ТЗ:
  «Моё», история, «Новинки»]]
- [[11-ADR/ADR-016 Device User Data Store|ADR-016]] - stores и device-local.
- [[11-ADR/ADR-017 User Data Sync Protocol|ADR-017]] - LWW, outbox, pull,
  tombstones (правило append-only для history уточняется этим ADR).
- [[11-ADR/ADR-020 User Profiles and Family Screen|ADR-020]] - профили.
- [[11-ADR/ADR-023 Mobile User Data Storage|ADR-023]] - SQLite на mobile.
- [[11-ADR/ADR-029 Wipe Generation Counter|ADR-029]] - wipe generation.
- [[11-ADR/ADR-030 Offline-First Identity Model|ADR-030]] - offline-first,
  app-wiring sync.
- [[11-ADR/ADR-038 Player Engine and Player API|ADR-038]] (draft) - Player API
  и события плеера для истории и прогресса.
- [[06-Backend/User Data and Sync|User Data and Sync]] - контракт
  `/v1/sync/*`.
- [[04-Modules/User Data|User Data]] - stores и SyncEngine.
- [[11-ADR/Decision Log|Decision Log]] - запись об утверждении 2026-12-30.
