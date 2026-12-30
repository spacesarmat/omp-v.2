---
type: domain
status: approved
date: 2026-12-08
tags: [backend, userdata, sync, pairing]
---

# User Data and Sync

Спецификация домена пользовательских данных и синхронизации. Решения:
ADR-016 (device store), ADR-017 (sync protocol), ADR-019 (torrent dedup),
ADR-020 (profiles), ADR-021 (QR pairing), ADR-030 (offline-first identity),
ADR-039 (watchlist/history/progress fields, deletion and retention, approved
2026-12-30; amend к ADR-017).
Интеграция TorrServer: `07-Integrations/TorrServer Integration.md`.

## Назначение

Пользовательские данные (профили и семейный экран, прогресс, история,
watchlist, избранное, оценки, списки, prefs, библиотека торрентов) живут в
локальной базе устройства (IndexedDB, ADR-016) и синхронизируются между
устройствами одного аккаунта. Backend - Go-домен `userdata` + `pairing` в
монолите (ADR-010). TV и Android TV сопрягаются с телефоном/десктопом по
QR (ADR-021).

## Сущности (логическая модель)

Контракт полей и удаления `watchlist`/`history`/`progress` утверждён ADR-039
(approved 2026-12-30); миграция 0011, поля/delete-op и retention purge job
реализованы в backend (разделы Retention и Backend schema ниже).

Синхронизируемые (ключ -> поля):

- `profiles`: `profileId` -> name, kind(adult|kids|family), avatar,
  maturityRating, familyVisible, pinHash?, createdAt, deleted, dataEpoch,
  progressHistoryWiped?, seq. `dataEpoch` - серверный счётчик эпох данных
  профиля, увеличивается при каждом удалении профиля (правило 16).
  `progressHistoryWiped=true` - маркер зачистки progress/history при
  удалении профиля: сервер зачищает `progress` и `history` при удалении
  профиля (privacy-зачистка, правило 16) и хранит маркер на записи
  профиля; поскольку маркер хранится на записи постоянно, он доставляется
  через pull/bootstrap и может быть повторно доставлен последующим
  pull/bootstrap, поэтому устройство применяет каждую зачистку
  один раз: запоминает на профиль последнюю применённую эпоху
  удаления (`lastAppliedWipeEpoch`, хранится локально на устройстве)
  и применяет зачистку только если `dataEpoch` доставленного
  профиля новее; зачистка (применяемая после разрешения удерживаемых op'ов,
  правило 16) удаляет только устаревшие локальные записи,
  существовавшие до доставки wipe-маркера: локальные записи
  `progress` и `history` несут epoch профиля, под которым
  записаны (локальная запись - текущий известный epoch; запись,
  доставленная pull/bootstrap, - её write-epoch `dataEpoch`, сохранённый
  сервером при коммите op'а и доставленный в changes/snapshot),
  поэтому зачистка для восстановленного профиля с epoch E удаляет
  записи с epoch < E и сохраняет записи с epoch >= E, включая
  записанные pull'ом в период отсрочки зачистки и доставленные в
  том же bootstrap-снапшоте. Запись, сделанная до подтверждения
  оффлайн-созданного профиля, write-epoch не несёт (epoch ещё
  неизвестен) и при подтверждении создания штампуетсся
  доставленным epoch вместе со своим op'ом; placeholder-записи
  progress/history, созданные до привязки аккаунта, при маппинге на
  существующий профиль штампуются epoch этого профиля вместе со
  своими retained op'ами, причём штамп проставляется до применения
  wipe-маркера профиля - тогда зачистка (< E / >= E) классифицирует
  эти записи (epoch >= E, сохраняются); при явном выборе
  пользователя (правило 16): «отбросить» - удаляется удерживаемый op и его локальная
  запись, но только если запись по entityKey всё ещё содержит
  версию op'а (не перезаписана более свежей серверной версией,
  доставленной pull'ом); если запись перезаписана - удаляется
  только op, а более свежая запись сохраняется; «сохранить» - запись
  штампуетсся epoch E восстановленного профиля и зачисткой для
  E сохраняется. Устройство, применившее зачистку, считает
  удаление профиля обнаруженным (правило 16).
  `FAMILY_PROFILE_ID = 00000000-0000-0000-0000-000000000001` - виртуальный
  семейный экран, не хранит данных.
- `progress`: `(profileId, mediaType, tmdbId, season, episode)` ->
  positionMs, durationMs, completed, updatedAt, dataEpoch(write-epoch),
  deleted (tombstone «Очистить историю»; LWW, новая запись снимает tombstone,
  ADR-039).
- `history`: `eventId` -> profileId, mediaType, tmdbId, season, episode,
  positionMs, durationMs, completed, startedAt, endedAt, deviceId,
  deviceName? (снимок имени устройства, NULL для пустого, ADR-039), deleted
  (tombstone удаления/очистки, ADR-039), dataEpoch(write-epoch).
- `watchlist` / `favorites` / `ratings`: `(profileId, mediaType, tmdbId)`
  -> addedAt (watchlist также status `added|watching|watched`, updatedAt -
  epoch ms, задаёт клиент, ADR-039) / value(1..10), deleted.
- `lists`: `listId` -> profileId, name, createdAt, deleted; `listItems`:
  `(listId, mediaType, tmdbId)` -> addedAt, deleted.
- `prefs`: `(profileId, key)` -> valueJson, deleted.
- `torrents`: `infohash` (канонический lowercase hex btih) -> title,
  sizeBytes, category, addedAt, lastUsedAt, metadataConflict, deleted, seq.
- `torrentMediaLinks`: `(infohash, mediaType, tmdbId, season, episode)` ->
  fileIndex, preferred, addedAt, deleted, seq.

`mediaType` in {movie, tv}; для фильмов season=episode=0; `tmdbId` -
единственный идентификатор медиа. `torrents` - библиотека уровня аккаунта,
общая для профилей.

Не синхронизируются: URL и Basic-креды TorrServer, TLS-fingerprint,
`sourceId`/доступность/fileIndex (`torrentSources`), magnet/трекеры (по
умолчанию), `activeProfileId`, кэши, outbox, курсор.

## Профили и семейный экран

- Личные профили: до 8 живых на аккаунт; лимит покрывает любой op,
  делающий запись живой (create и revive), превышение -> `rejected
  PROFILE_LIMIT`; per-account advisory lock делает проверку race-free.
  `kind=adult|kids`; уникальное case-insensitive имя: app-проверка в той
  же push-транзакции под advisory lock (lower() самого PostgreSQL) ->
  `rejected PROFILE_NAME_TAKEN`; индекс `profiles_name_unique` - финальный
  арбитр уровня БД, его нарушение (возможно только при будущей ошибке,
  ослабляющей app-проверку) проявляется как честная ошибка батча.
- Серверная валидация полей профиля на push (plan task 4.5): `name` -
  строка, 1-40 рун после trim (сервер хранит trim-результат; подсчёт
  в рунах - клиент считает UTF-16 code units и всегда строже, расхождения
  «клиент принял, сервер отверг» нет); `maturityRating` - allowlist
  `0+`/`6+`/`12+`/`16+`/`18+` (NULL/отсутствие = без ограничений; пустая
  строка - reject; решение владельца 2026-12-16); `pinHash` - только
  формат Argon2id PHC (`$argon2id$v=19$m=...,t=...,p=...$salt$hash`),
  открытый текст отклоняется; проверка формата без Argon2-библиотеки
  (сервер не вычисляет хэши). Невалидные значения -> `rejected
  PROFILE_NAME_INVALID` / `PROFILE_KIND_INVALID` /
  `PROFILE_MATURITY_INVALID` / `PROFILE_PIN_HASH_INVALID`.
- Создание требует `name` + `kind` (отсутствующие -> per-op reject,
  никогда не откат батча); `familyVisible` по умолчанию при создании по
  kind (adult true / kids false).
- Семейный экран: виртуальный агрегат `FAMILY_PROFILE_ID`, read-only,
  показывает только профили с `familyVisible=true` (adult true / kids false
  по умолчанию); доступен только взрослым; запись под его profileId ->
  `rejected PROFILE_FAMILY_READONLY`.
- Агрегация: Continue Watching - карточка на медиа с самым поздним
  updatedAt + бейдж профиля; история - объединённая лента с фильтром;
  watchlist - объединение, действия через профиль-владельца; «Продолжить
  как ...» - явное переключение профиля, для kids - PIN.
- PIN kids-профиля опционален: синхронизируется только `pinHash` (Argon2id,
  соль на аккаунт); офлайн-проверка по локальному хешу; смена - через
  backend; PIN никогда не логируется.
- Активный профиль per-device (`meta.activeProfileId`), не синхронизируется.
- Удаление личного профиля: tombstone профиля (retention 30 дней, затем
  purge). Каскад (правило 16): в той же транзакции все живые
  записи профиля в watchlist/favorites/ratings/prefs/lists/listItems
  tombstone-ятся с новыми seq и маркером `cascade_deleted_by=<profileId>`
  (миграция 0005); уже tombstone-нутые строки не трогаются;
  progress/history физически удаляются сразу, без tombstones и без
  восстановления при revival (0 дней, ADR-039; существующее поведение).
  Каскадные tombstones watchlist хранятся 30 дней, обычные - 90 дней;
  watchlist при revival восстанавливается с прежними `status`/`updatedAt`
  (ADR-039).
  Revival-каскад реализован (правило 16, PR #51): в той же транзакции
  воскрешаются ровно те tombstone-записи, что помечены
  `cascade_deleted_by=<profileId>`, с новыми seq и снятым маркером; более
  ранние индивидуальные удаления (без маркера) остаются удалёнными.
  Wire-экспозиция маркера - зарегистрированная follow-up задача.
  Legacy-данные мигрируют в первый личный профиль.
- Bootstrap: аккаунт с нулём живых личных профилей получает пустой snapshot
  (200) - сервер профиль НЕ создаёт (ADR-030 «Offline-First Identity
  Model», фаза 2; D6.2c/Q6). Первый личный профиль создаёт клиент
  push-op'ом (правило 7); «Мой профиль» на сервере не резервируется -
  PROFILE_NAME_TAKEN возникает только при коллизии живых имён аккаунта
  (profiles_name_unique) и требует клиентской реконсиляции (ADR-020 §16).
  Tombstone-only snapshot легален и доставляется как есть; bootstrap не
  публикует `userdata.changed` (создавать серверу нечего).

## Клиентская identity-модель (ADR-030, фаза 1)

Фаза 1 реализована в клиентском модуле `modules/userdata` (offline-first
identity и reconciliation); фаза 2 реализована в backend (серверная
генерация первого профиля удалена - bootstrap отдаёт пустой snapshot,
имя «Мой профиль» не резервируется). Backend-фаза 3 ADR-030 (серверная
регистрация устройств, scope device token) - реализована 2026-12-19
(ветка `feat/adr030-phase3-device-registration`; контракты - ниже).

- UUIDv7 (`src/uuid.ts`): id сущностей (профили, устройства) по RFC 9562 -
  48-бит timestamp + 74-битный счётчик, засеваемый CSPRNG-байтами при каждом
  reseed (новая миллисекунда и переполнение счётчика); внутри миллисекунды
  монотонность даёт инкремент счётчика. Два независимых генератора в одну
  миллисекунду не коллидируют, id не являются функцией только настенных
  часов; состояние генератора фиксируется только после успешного
  randomSource (fail-closed). CSPRNG обязателен: без
  `crypto.getRandomValues` генерация запрещена, `Math.random` не
  используется никогда. `opId` outbox-операций остаются UUIDv4.
- Первый профиль: `ensureFirstProfile` пишет `defaultProfileId` в той же
  записи, что создаёт профиль и его op создания, - очередь создания не
  остаётся без маркера по умолчанию (нет gap между двумя записями).
- Guard перевыпуска дефолтного профиля (adr030-002, ADR-030 D2.3; CodeRabbit
  Minor PR #57 follow-up): если маркер `defaultProfileId` указывает на
  профиль, чья строка исчезла (bootstrap с пустым snapshot - легален с фазы 2
  - очищает syncable-сторы, но оставляет outbox по правилу 12 и device-local
  meta), а ПОСЛЕДНИЙ op этого профиля ещё в очереди и не tombstone,
  `ensureFirstProfile` НЕ создаёт новый UUID: строка восстанавливается из
  последнего op'а (решение владельца 2026-12-19) в той же транзакции, где
  маркер перечитывается, и op остаётся в очереди (ack или reconciliation -
  штатный push-поток; guard ничего не ack'ит и не дропает сам). Строка
  маркера перечитывается ВНУТРИ той же транзакции (Greptile P1 / CodeRabbit
  Major, PR #63): tombstone-строка (серверное удаление, доставленное pull'ом,
  пока offline-rename op ещё в очереди) НЕ восстанавливается - она уходит на
  replacement-путь; живая строка (конкурентный коммит) возвращается без
  изменений; из outbox восстанавливается ТОЛЬКО действительно отсутствующая
  строка. Порядок «последнего op'а» зеркалит push-очередь `byQueueOrder`
  (отсутствующий `queueOrder` считается 0 - т.е. самым старым; `createdAt` -
  только tie-breaker; backward-скачок часов не может выдать старое состояние;
  Greptile P2 / CodeRabbit Minor, PR #63). Висящий `activeProfileId` (пустой
  bootstrap очищает строки, но оставляет device-local meta) чинится на
  восстановленный профиль В той же транзакции; активный выбор, который всё
  ещё резолвится в живую строку, сохраняется (CodeRabbit Minor, PR #63). Если
  последний op - tombstone (единственный профиль удалён) или op'ов нет
  (ack'нут / wiped-аккаунт легально пуст), действует обычная creation-ветка,
  перезаписывающая устаревший маркер. Без guard'а второй sync-консьюмер,
  bootstrapping'ся до ack'а creation-op'а, получал бы НОВУЮ идентичность, а
  op в очереди больше не совпадал бы с маркером в reconciliation-hold
  push-очереди (`entityKey === defaultProfileId`) - идентичность терялась бы.
- Push-очередь (`src/sync/pushQueue.ts`): durable holds - `consent`,
  `staleEpoch`, `revivalConflict`, `deviceUnknown` (ожидает регистрации
  устройства, D5.2/F4), `reconciliation` (ожидает явного map/rename
  решения). Каналы статуса результата push: `held`, `rejected`,
  `awaitingEpoch` (эпоха профиля ещё не известна: op'ы progress/history без
  штампа И profile-dependent op'ы - watchlist/favorites/ratings/lists/prefs
  - под профилем с неподтверждённой эпохой) и `recoveryBlocked`
  (эпоха уже известна, но штампование заблокировано маркером восстановления
  - нужно явное решение keep/discard, а не ожидание эпохи, которая уже
  пришла).
- Profile-dependent gate (CodeRabbit Major, PR #55): rejected создание
  дефолтного профиля отвечает сервер PER-OP, поэтому profile-dependent
  op'ы (watchlist/favorites/ratings/lists/prefs - записи, которые сервер
  принимает без эпохи профиля) НЕ уходят на wire, пока строка профиля
  существует локально, не tombstoned и её `dataEpoch` не подтверждён:
  иначе такой op был бы закоммичен сервером под локальным UUID и
  подтверждён локально - reconciliation (map) больше не смог бы его
  ре-ключить. Op'ы остаются в outbox нетронутыми (без bump attempts) и
  видны через канал `awaitingEpoch`; отсутствующая или tombstoned строка
  профиля НЕ гейтится (op'ы под неизвестным profileId reconciliation
  никогда не ре-ключит, а delete-op'ы удалённого профиля должны дойти до
  сервера).
- Epoch-штампование: progress/history op'ы не уходят на wire без
  `profileDataEpoch` профиля; op'ы с уже установленным hold не
  пересматриваются штампованием - регистрационный гейт переживает
  восстановление эпохи, проверка поколения (`staleEpoch`) выполняется после
  release hold и до отправки. При map переехавшие epoch-less строки
  progress/history штампуются живой эпохой цели в той же транзакции
  (CodeRabbit Major, PR #55): без штампа поздний live-wipe маркер ПРОПУСКАЛ
  бы epoch-less строку (`isStaleRowEpoch` хранит строки без эпохи), пока
  идентичная активность под эпохой цели удалялась бы - выжившая строка
  противоречила бы серверу. Существующие эпохи сохраняются; строки,
  выигранные сервером (branch server-wins), не трогаются.
- Reconciliation (D2.3/D6.2a, ADR-020 §16): `PROFILE_NAME_TAKEN` на op
  создания дефолтного профиля, создание которого не подтверждено сервером
  (нет `dataEpoch`), ставит op в hold `reconciliation` и пишет pending-запись
  ОДНОЙ транзакцией с повторной проверкой op'а (конкурентный ack не
  оставляет висящий hold и фантомный pending). Sibling-исключение (CodeRabbit
  Major, PR #55): queued sibling profile op того же UUID с результатом
  `applied`/`conflict` в том же батче доказывает существование UUID на
  сервере - rejected создание тогда является ПРАВКОЙ подтверждённого
  профиля, а не creation-only коллизией, и идёт обычным путём reject (без
  hold/pending). Решение map/rename
  применяется в одной write-транзакции: pending перечитывается внутри
  транзакции (конкурентное решение -> `RECONCILIATION_STALE`); цель map
  перечитывается в транзакции (tombstone/нет эпохи -> `PROFILE_NOT_FOUND`,
  данные не двигаются); смена `familyVisible` цели после подтверждения ->
  результат `confirmation-required` (нужно свежее подтверждение). Правка
  подтверждённого сервером профиля (например, офлайн-rename на занятое имя)
  идёт обычным путём reject - map не может удалить профиль, который всё ещё
  существует на сервере. Источник (локальный дефолтный профиль)
  перечитывается внутри транзакции map И rename (CodeRabbit Major, PR #55,
  TOCTOU): `deleteProfile` коммитит tombstone + deletion op НЕ очищая
  pending, поэтому удаление может прийти между readonly-чтением и
  транзакцией - tombstoned/отсутствующий источник отклоняет решение
  (`PROFILE_NOT_FOUND`) до любой мутации, его deletion op выживает (rename
  строит строку из ЖИВОЙ строки внутри транзакции, не из pre-tx снимка).
  Источник, ставший серверно-подтверждённым (есть `dataEpoch` - успешная
  sibling-запись создала этот UUID на сервере), отклоняет MAP
  (`RECONCILIATION_SUPERSEDED`): creation-only маппинг больше не применим,
  pending остаётся на месте для исправленного решения; RENAME
  подтверждённого профиля - обычная update-flow (отклонение осиротило бы
  pending).
- Симулятор сервера для тестов (`src/sync/simServer.testutil.ts`) зеркалит
  production-порядок: stale-revision guard ДО name-uniqueness гейта;
  name-uniqueness применяется и к revival (любой op, делающий запись
  живой); update живого профиля сохраняет назначенную сервером `dataEpoch`.

## Дубликаты торрентов

- Канонический ключ - `infohash`; одинаковый infohash сливается в одну
  запись (source-ссылки и media links добавляются, дубль не создаётся).
- Разные торренты для одного медиа разрешены с предупреждением; пользователь
  выбирает `preferred` (разрешается по seq).
- Точный дубликат: `xt=urn:btih` + SHA-256 `.torrent` (локально).
- Fuzzy (название + год + размер ±2%) - только предупреждение, без
  автослияния.
- Конфликт метаданных при sync (расходятся title/sizeBytes, либо category
  задан у обеих сторон и не совпадает) -> `conflict
  TORRENT_METADATA_MISMATCH`, серверное значение сохраняется,
  `metadataConflict=true` (серверная колонка, выставляется один раз на
  свежем seq), UI подтверждает: `keepLocal`/`acceptServer` через ack-op
  `ackMetadataConflict: true` с `baseSeq` (ADR-019 Amendment 2026-12-17;
  детали - «Серверная реализация» ниже).
- Провенанс конфликта метаданных (CodeRabbit Minor, PR #52):
  device-local поле `conflictOrigin` (`server` | `local`)
  сопровождает снимок `conflictingMetadata` и всегда
  устанавливается вместе с маркером `metadataConflict`: `server` -
  флаг поднят сервером (delivered-ревизия или conflict-ответ),
  `local` - расхождение поднято данным устройством. Не серверная
  колонка и не wire-поле (сервер неизвестные поля op'а игнорирует);
  resolve и revive снимают его вместе с маркером и снимком
  (ADR-019 Amendment 2026-12-17).
- Удаление из библиотеки не удаляет торрент с TorrServer (отдельное явное
  действие). Tombstone воскрешается повторным добавлением.

### Серверная реализация (plan task 4.6, ADR-019)

- Infohash (единая точка доверия, ADR-019 decision 1): каноническая форма -
  40 символов lowercase hex SHA-1. Upper-case hex - ТОТ ЖЕ хэш, сервер
  нормализует (приводит к нижнему регистру) и сливает с канонической
  записью (НЕ rejected). Прочие значения (иная длина, не-hex символы,
  base32-форма) - неканонический ключ -> `rejected ENTITY_UNKNOWN`
  (правило 7). Base32 сервером НЕ принимается: клиент конвертирует
  base32 -> hex до push (решение владельца п.9, 2026-12-16; 32-символьный
  base32-ключ отклоняется правилом длины). Legacy-строки, записанные до 4.6
  сервером произвольным регистром (только прямой API; клиент всегда
  нормализует), консолидирует миграция `0006_canonical_infohash.sql`
  (решение владельца, 2026-12-16): lower-case всех хэшей + детерминированный
  merge дублей (survivor - канонический lowercase, иначе минимальный seq;
  media links консолидируются per-identity с сохранением preferred/live;
  связи под tombstone-родителем tombstone-атся, включая одиночные группы -
  шаг 6b; FK drop/re-add). Merge не поднимает seq и не трогает
  wipe_generation/retained_seq: инкрементальный pull не ре-доставляет
  состояние, а штатный pull НЕ запускает reconcile - устройство, уже стоящее
  на last_seq, не сходится автоматически; конвергенция происходит только при
  следующем bootstrap или FULL_RESYNC (который сам возникает лишь при потере
  курсора или несовпадении generation). Принудительный прогон затронутых
  аккаунтов через bootstrap (например, bump wipe_generation) - открытое
  rollout-решение, в 4.6 не реализовано (детали и ограничения - в файле
  миграции).
- Серверная валидация полей на push (все op'и): `title` -
  обязателен, строка без NUL, 1-300 рун после trim -> `rejected
  TORRENT_TITLE_INVALID`; `sizeBytes` - обязателен, целое >= 0 и < 2^63
  (исключающая граница bigint: значение 2^63 отклоняется) ->
  `TORRENT_SIZE_INVALID`; `category` - свободная строка без NUL и без
  серверного allowlist (решение владельца п.4: в клиентской модели нет
  энумерации категорий), если задан и не строка (или содержит NUL) ->
  `TORRENT_CATEGORY_INVALID`; `fileIndex` у links - опционален (колонка
  по умолчанию 0), если задан - целое >= 0 и < 2^31 (исключающая граница
  int4: 2147483647 принимается, 2^31 отклоняется) ->
  `TORRENT_FILE_INDEX_INVALID`; `ackMetadataConflict` - op-level
  инструкция (не колонка; ADR-019 Amendment 2026-12-17): если поле
  присутствует и не null - обязателен JSON boolean, иначе `rejected
  TORRENT_ACK_INVALID` (per-op); на delete-op'ах инертна, но проверяется
  по типу. NUL отклоняется до записи: PostgreSQL
  text не хранит NUL и запись уронила бы весь батч. Валидация смотрит на
  сырые wire-поля (generic-коэрсия типов молча превратила бы невалидный
  op в валидный). Валидация применяется и к delete-op'ам, но только на
  storage-safety: upsert пишет значения полей даже для tombstone-записи,
  поэтому NUL, отрицательные и внедиапазонные значения, а также
  отсутствующий title в delete уронили бы весь батч - такие op'и
  отклоняются per-op (CodeRabbit PR #52, раунд 2); лимит длины title
  1-300 рун - правило создания и к delete не применяется: legacy-торрент
  с длинным title (принят дорелизным сервером, колонка - неограниченный
  text) обязан оставаться удаляемым (Greptile PR #52, раунд 3); клиент
  всегда шлёт полную tombstone-запись, валидный delete не затронут.
- Неизвестные поля (year, magnet, trackers) игнорируются декодером -
  единое поведение с прочими сущностями (статус-кво, зафиксировано).
- Слияние: add существующего infohash - обычный upsert (правило 7): одна
  запись, оба opId получают `applied` со своими seq. Сравниваются только
  title (после trim) / sizeBytes / category (конфликт только если задан у
  обеих сторон); addedAt/lastUsedAt при расхождении перезаписываются LWW
  по seq (задокументированное отступление от sim: его
  SYNCED_TORRENT_FIELDS включает year, но year здесь - не
  синхронизируемая колонка).
- Конфликт метаданных (ADR-019 decision 6, без intent-гейта - update с
  расходящимися метаданными тоже конфликт): серверные поля НЕ
  перезаписываются; `metadata_conflict = true` выставляется ОДНАЖДЫ на
  свежем seq (повторный конфликт seq не поднимает - идемпотентно, одна
  ревизия) и публикует `userdata.changed` (перевод флага - изменение
  данных, даже если op не `applied`); повторный конфликт молчит. Флаг
  server-owned: insert всегда начинает с false (значение клиента
  игнорируется), merge не затирает поднятый сервером флаг копией
  клиента (клиент всегда шлёт свою копию false); исключение - ack (ниже).
  Conflict-op НЕ кэшируется в sync_ops: клиент при conflict применяет
  серверную строку с флагом metadataConflict (+ device-local снимок
  расходящихся метаданных `conflictingMetadata` для keepLocal) и удаляет
  op из outbox (pushQueue.ts) - тот же op повторно не отправляется; в
  outbox остаются только userSaved-op'ы (правило 16, профили). Revive
  проверкой конфликта не покрыт: он перезаписывает поля и сбрасывает
  флаг.
- Подтверждение конфликта (ADR-019 Amendment 2026-12-17, решение
  владельца - вариант 1): op с `ackMetadataConflict: true` на ЖИВОЙ
  строке с поднятым флагом (не delete, не revive) - `ackClears`:
  метаданные op'а - подтверждённая версия, они перезаписывают сохранённые
  сервером, флаг сбрасывается в false на свежем seq (gate конфликта
  пропускается; валидация типа - выше). Ack при флаге=false - обычная
  запись (inert: merge/conflict по правилам выше). Устаревший ack
  отклоняется правилом 3 ещё до ack-блока - conflict с seq победителя.
  Ack на tombstone - `rejected TOMBSTONED` (tombstone-гейт раньше).
- Каскад удаления: tombstone торрента в той же транзакции tombstone-ит
  все его живые media links (каждая строка со своим свежим seq;
  `torrent_media_links` не имеет `cascade_deleted_by` - отдельный
  каскад, в отличие от правила 16 для профилей). Revive торрента links
  НЕ воскрешает (клиент ре-линкует явно с baseSeq). Аудит удаления - одна
  запись на op (торрент), не на каждую каскадную строку.
- Parent-liveness для links: non-delete op связи, у которой родитель-торрент
  tombstone-нут, отклоняется `rejected TOMBSTONED` в той же транзакции -
  поздняя/устаревшая запись не воскрешает связь под мёртвым торрентом и не
  запускает демотion; revive связи под мёртвым родителем отклоняется так
  же (связь не может пережить свой торрент). Отсутствующий родитель
  намеренно НЕ гейтится: FK-обрыв (связь без родителя роняет батч) -
  follow-up вне scope 4.6.
- Демotion preferred (preferred-by-seq): коммит `preferred = true` на
  связи демотит другие живые preferred-связи того же медиа (`mediaType,
  tmdbId, season, episode`) с ДРУГИМ infohash на более поздних seq; связи
  других медиа и не-preferred связи не трогаются.
- Удаление не трогает TorrServer: в backend нет TorrServer-клиента
  (фиксируется grep-гейтом в тестах пакета).

## Контракт `/v1/sync/*`

- `POST /v1/sync/push`
  body: `{ deviceId, cursor, generation, ops: [{ opId, entity, entityKey, fields, deleted?, intent?, revive?, consentToken?, profileDataEpoch?, clientTime, baseSeq? }] }`
  - `cursor` - последний применённый клиентом seq; push с `cursor <
    retained_seq` не применяется целиком -> `full_resync_required`
    (гейт CodeRabbit PR #8 round 3, симметрично правилу 6 для pull); push
    с `cursor > last_seq` также отклоняется целиком (сигнал после privacy
    wipe - Greptile PR #46 P1, см. правило 6);
  - `generation` - последний наблюдавшийся клиентом `wipe_generation`
    аккаунта (ADR-029); push с generation, отличной от серверной, отклоняется
    целиком -> `full_resync_required` (закрывает residual window PR #46:
    пост-wipe push'и поднимают `last_seq` обратно вверх, и курсорный гейт
    мог бы молча пропустить устаревшее устройство); отсутствует == 0
    (backward-compat, правило 6);
  - `intent: 'add' | 'update'` (по умолчанию `'update'`) - намерение op'а:
    `add` намеренно создаёт сущность, не являющуюся tombstone (запись в
    tombstone требует revival - правило 11); на момент коммита add
    срабатывает как атомарный create-if-absent: живой записи с тем же
    ключом нет -> создаётся, есть -> `conflict` - add не перезаписывает
    живую запись; исключение - `torrent` и `torrentMediaLinks` (правило
    7: слияние по `infohash` - на сервере media links, exact duplicate
    media link идемпотентен; source-ссылки device-local; CodeRabbit
    PR #8 rounds 20-21);
    `update` требует существующей сущности и её не создаёт (правила 7, 12);
  - `revive: true` - явное пользовательское повторное добавление
    tombstone-сущности в рамках `intent: 'add'` (правила 11-12);
  - `consentToken` - токен свежего пользовательского согласия на видимые
    данные: выдаётся `POST /v1/sync/consent` после явного подтверждения
    пользователем видимости данных на семейном экране, привязан к аккаунту,
    профилю и устройству сессии, короткий TTL, одноразовый (правило 15;
    CodeRabbit PR #8 round 13); требуется для
    profile data op'а, если у целевого профиля на момент коммита статус
    ожидания согласия видимости (CodeRabbit PR #8 rounds 11-12); любая
    смена видимости профиля аннулирует outstanding токены (правило 15,
    CodeRabbit PR #8 round 14).
  - `profileDataEpoch` - последний известный клиенту `dataEpoch` профиля на
    момент постановки op'а в outbox; несут op'и `progress` и `history`,
    для них поле обязательно: отсутствие или невалидное значение ->
    `rejected PROFILE_DATA_EPOCH_REQUIRED` (правило 16; CodeRabbit PR #8
    rounds 14-15). Op'и, созданные до привязки аккаунта (epoch ещё
    неизвестен), получают epoch при подтверждении маппинга (правило 16).
    Op'и профиля, созданного оффлайн (новый профиль синкается на сервер
    обычным add и не маппится - ADR-020), также несут неизвестный epoch:
    они удерживаются в outbox и не пушатся, пока создание профиля не
    будет подтверждено на сервере и pull/bootstrap не доставит `dataEpoch`
    профиля; после этого op'ы штампуются текущим epoch нового профиля и
    пушатся, если удаление профиля не обнаружено (правило 16; CodeRabbit
    PR #8 round 16).
  - транспортная валидация тела (Greptile PR #43): тело - ровно один
    JSON-объект; хвостовые байты (мусор или второй объект) -> `400
    invalid_body`; тело больше 256 KiB -> `413 body_too_large` (не `400`).
  - заголовок `X-Client-Version` (опциональный; читается ТОЛЬКО на push -
    ADR-030 фаза 3): заявленная клиентом версия приложения, используется
    для version-gated верификации deviceId (D5.2). Верификация АКТИВНА
    только когда на сервере задана минимальная версия И заявленная версия
    клиента >= неё; по умолчанию гейт ВЫКЛЮЧЕН (dark launch - клиенты пока
    не отправляют заголовок, legacy-поведение не меняется); невалидная
    версия (в том числе отсутствующая/пустая) гейт не активирует
    (fail-safe). Под активным гейтом `deviceId` push обязан быть
    зарегистрированным устройством аккаунта актора (id + account_id);
    device-token principal обязан пушить под устройством своего токена
    (решение 3). Неизвестный/malformed/пустой deviceId (или несовпадение
    device-token) -> все op'ы батча получают per-op `rejected
    DEVICE_UNKNOWN` (hold, F4): ничего не коммитится, `cursor`/
    `generation` в ответе - текущие значения аккаунта, op'ы остаются в
    outbox клиента и ретраятся после регистрации устройства (клиентский
    hold реализован в фазе 1). Проверка идентичности выполняется ДО
    гейтов retained/cursor/generation (`FULL_RESYNC_REQUIRED`):
    неизвестное устройство под активным гейтом получает DEVICE_UNKNOWN
    даже со старым курсором (fail-closed; восстановление: register ->
    retry -> resync-сигнал).
  response: `{ results: [{ opId, status: applied|conflict|rejected, seq?, server?, code? }], cursor, generation }`
  - `cursor` в ответе push - информационный серверный seq на момент
    коммита, это не безопасный курсор для pull: двигать `syncState.cursor`
    на это значение можно только после того, как pull доставит все изменения
    до него (иначе изменения других устройств между старым курсором и этим
    seq будут пропущены); курсор двигается ответами pull/bootstrap
    (CodeRabbit PR #8 round 11);
  - `generation` в ответах push, pull и bootstrap - текущий
    `wipe_generation` аккаунта (ADR-029): клиент хранит его рядом с курсором
    и отправляет каждым sync-запросом. Клиентская часть (ADR-029,
    клиентский follow-up): generation живёт в meta-ключе `syncGeneration`
    рядом с `syncCursor` (миграция не нужна - meta открытый KV),
    персистится атомарно с курсором в той же транзакции (каждая
    pull-страница и bootstrap) и шлётся в теле push и query pull; чтение
    ответов терпимое: missing == 0.
- `GET /v1/sync/pull?cursor=<seq>&limit=<n>&generation=<gen>`
  response: `{ changes: [{ entity, entityKey, fields, deleted, seq }], nextCursor, hasMore, generation }`
  - `generation` - последний наблюдавшийся клиентом `wipe_generation`
    (ADR-029); опциональный, отсутствует == 0; garbage или отрицательное
    значение -> `400 invalid_generation` (не молчаливый 0 и не 500);
    значение, отличное от серверного -> `409 FULL_RESYNC_REQUIRED`
    (правило 6).
   progress/history в `changes` и в snapshot несут write-epoch строки
   (`dataEpoch` в `fields`, сохранён сервером при коммите op'а -
   правило 2); клиент классифицирует строки по доставленному write-epoch,
   а не по текущему epoch профиля (зачистка, см. сущности).
- `POST /v1/sync/bootstrap` - полный снапшот (эквивалент cursor=0);
  ответ `{ snapshot, cursor, generation }` из одного транзакционного
  среза; клиент применяет snapshot и cursor атомарно и не берёт cursor
  отдельно из `/v1/sync/state` (иначе concurrent write может быть
  пропущен). Bootstrap не требует `generation` в запросе: recovery-путь
  обязан всегда работать; его ответ только освежает хранящуюся generation
  клиента (ADR-029).
  Rate limit на аккаунт (строже push-бюджета, по умолчанию 10/мин;
  bootstrap - полное сканирование аккаунта, Greptile PR #43): превышение
  -> `429` + `Retry-After`.
- `GET /v1/sync/state` - `{ cursor, devices, serverTime }`:
  информационный статус, не участвует в sync-решениях;
  - `cursor` - текущий `last_seq` аккаунта; клиентский sync-cursor хранится
    отдельно и обновляется только pull/bootstrap (см. bootstrap выше);
  - `devices` - число живых WS-соединений аккаунта (per-process счётчик
    Hub; согласованно с лимитами соединений хаба);
  - `serverTime` - время сервера, RFC3339 UTC.
  Требует bearer-сессию (401 без неё); rate limit не добавлен (дешёвое
  чтение, как pull).
- `WS /v1/events` - только уведомление `userdata.changed { seq }`;
  источник истины - pull, WS данные не доставляет.
  Сессия проверяется на handshake; лимит живых WS-сокетов на аккаунт (8) и
  общий (1024) - превышение до upgrade -> `503` (Greptile PR #43); отзыв
  сессии закрывает и живой сокет (logout/rotation/компрометация обрывают
  канал событий, Greptile PR #43 P1); keepalive-ping (30s) убирает мёртвых
  пиров - нет pong в окне 10s -> сокет закрывается.
- `POST /v1/sync/consent` (авторизованная сессия устройства ИЛИ device
  token - решение владельца 2026-12-18, Greptile PR #60 P2; device token
  строго в рамках своей привязки: свой `profileId` и свой `deviceId`,
  подтверждение видимости - в UI самого устройства) - выдача
  consent token для profile data op'ов (правило 15; CodeRabbit PR #8
  round 12):
  body: `{ profileId }` - выдаётся только после явного подтверждения
  пользователем видимости данных этого профиля на семейном экране
  (подтверждение - действие пользователя в UI, endpoint требует
  авторизованной сессии и профиль принадлежит аккаунту сессии);
  response: `{ consentToken, expiresAt }` - токен привязан к аккаунту,
  `profileId` и устройству сессии (`deviceId`), короткий TTL,
  одноразовый: при коммите profile data op'а с этим токеном статус
  ожидания согласия видимости сбрасывается только для устройства пуша
  (правило 15; CodeRabbit PR #8 round 13). Токен привязан к последней
  смене видимости профиля: любая последующая смена видимости (hide или
  show) аннулирует токен (правило 15; CodeRabbit PR #8 round 14).

Правила:

1. `seq` per account - единственный порядок (транзакционный счётчик
   `sync_seq`); клиентские часы информационны.
2. Один op = одна сущность; `opId` идемпотентен (`sync_ops`); повтор
   возвращает тот же `applied_seq` - исключение: progress/history op с
   устаревшим `profileDataEpoch` отклоняется `PROFILE_DATA_STALE_EPOCH`
   и остаётся в удержании, а не получает сохранённый `applied_seq`
   (правило 16, CodeRabbit PR #8 round 24).
3. LWW по seq; устаревшая правка с `baseSeq` -> `conflict`, клиент
   принимает серверное значение.
4. `history` append-only, дедупликация по `eventId`; единственное
   исключение (ADR-039) - явный delete-op на живую строку: меняет только
   `deleted=true` и `seq`, остальные поля сохраняет; отсутствующая строка -
   `rejected ENTITY_NOT_FOUND`, уже tombstone - `rejected TOMBSTONED`.
   Delete-op несёт `profileDataEpoch`, совпадение `profileId` и `deleted=true`
   на верхнем уровне и в `fields`; `intent: add` и `revive: true` запрещены.
5. Удаление = tombstone `deleted=true` с новым seq; pull доставляет.
   `progress` остаётся LWW (ADR-039): delete-op меняет только `deleted=true`
   и `seq`; обычная запись в tombstone применяется по LWW (без `baseSeq` или
   с `baseSeq == seq` tombstone) и снимает `deleted=false` с новым `seq`;
   устаревший `baseSeq` даёт `conflict` с tombstone-строкой.
6. `cursor < retained_seq` -> `full_resync_required` -> bootstrap;
    гейт действует и для pull, и для push: push с устаревшим `cursor` не
    применяется целиком (CodeRabbit PR #8 round 3). Верхняя граница (сигнал
    после privacy wipe, Greptile PR #46 P1 / CodeRabbit PR #46 Major):
    `cursor > last_seq` -> тот же `full_resync_required` и для pull, и для
    push - серверные курсоры никогда не превышают `last_seq` (seq монотонно
    возрастает на аккаунт и уменьшается только privacy wipe), поэтому
    опережающий курсор означает устройство до wipe или сломанный клиент;
    `cursor == last_seq` проходит гейт (pull получает пустую страницу).
    Третье основание (ADR-029, закрытие residual window PR #46):
    `generation` отличается от серверного `wipe_generation` (устаревший -
    устройство до wipe; будущий - сломанный клиент или восстановленная
    БД) -> тот же `full_resync_required` и для push, и для pull, и push
    не применяется целиком; отсутствует `generation` == 0 (backward-compat:
    до первого wipe серверное значение 0, поведение старых клиентов не
    меняется; после wipe они получают сигнал и bootstrap). Гейт читает
    счётчик в том же транзакционном срезе, что и данные: push - внутри
    advisory-lock аккаунта, pull - внутри REPEATABLE READ snapshot.
    Транспортная форма
    сигнала: HTTP 409 + код `FULL_RESYNC_REQUIRED` (клиентский
    `isFullResyncRequired` принимает любую ошибку с этим кодом);
    `cursor == retained_seq` проходит гейт. Go-сервис (пакет
    `internal/userdata`) возвращает sentinel `ErrFullResyncRequired` как
    есть и не привязывает его к коду ответа: сопоставление с HTTP 409 +
    код `FULL_RESYNC_REQUIRED` - обязанность HTTP-транспорта (handler,
    отдельная задача); клиент проверяет код, а не статус. Клиентская
    обработка 409 (ADR-029): 409 на push - сигнал resync, а не сетевая
    ошибка: op'ы сохраняют состояние attempts/backoff (outcome
    `resyncRequired`), bootstrap выполняется pull-фазой того же раунда,
    следующий раунд пушит с обновлённой generation.
    Клиентская привязка generation (Greptile P1 + CodeRabbit Major,
    PR #48): страница pull или bootstrap-ответ валиден только для той
    generation, которую раунд ОТПРАВИЛ. Если пока запрос был в полёте,
    другой sync-консьюмер на том же устройстве изменил сохранённую
    generation (закоммитил wipe или восстановление из бэкапа), ответ
    SUPERSEDED: apply-транзакция перечитывает сохранённую generation
    ПЕРВОЙ и отклоняет ответ нетронутым (без строк, без записи
    cursor/generation, без очистки outbox); drain перезапускается со
    свежей generation (bootstrap-retry ограничен, 3 попытки). Подлинное
    изменение внутри одного неконкурирующего раунда - wipe И
    server-backup restore (generation НИЖЕ сохранённой) - применяется
    как прежде. Push-раунд читает batch, cursor и generation ОДНОЙ
    store-транзакцией (`readPushSnapshot`), поэтому wipe между чтениями
    не может спарить pre-wipe op'и с post-wipe generation (серверный гейт
    сравнивает только generation и принял бы смешанный batch).
7. Невидомая сущность или неканонический ключ -> `rejected` с кодом.
    Update-op (`intent: 'update'`, в т.ч. по умолчанию и без `baseSeq`) к
    сущности, которой нет на сервере (purged или никогда не было), ->
    `rejected ENTITY_NOT_FOUND`; сервер не создаёт сущность из update-op
    (гейт CodeRabbit PR #8 round 3). Создание - только `intent: 'add'`;
    `add` - атомарный create-if-absent на момент коммита: запись
    создаётся, только если живой записи с таким `entityKey` нет на момент
    коммита, иначе `conflict` - add не перезаписывает живую запись
    (CodeRabbit PR #8 round 19). Исключение - сущности `torrent` и
    `torrentMediaLinks`. `torrent`: add существующего `infohash` не
    конфликт, а детерминированно сливается с существующей записью по
    ADR-019 - на сервере сливаются media links, дубль не создаётся;
    source-ссылки (`torrentSources`) device-local и на сервере не
    меняются (CodeRabbit PR #8 round 21); конфликт метаданных -
    `TORRENT_METADATA_MISMATCH` (расходятся title/sizeBytes/category:
    серверные поля не перезаписываются, `metadata_conflict` выставляется
    один раз на свежем seq, повторный конфликт seq не поднимает,
    conflict-op не кэшируется в sync_ops, revive проверкой не покрыт;
    подтверждение - ack-op `ackMetadataConflict: true`, пропускающий
    gate конфликта при поднятом флаге (ADR-019 Amendment 2026-12-17);
    детали - «Дубликаты торрентов», plan task 4.6). Infohash
    нормализуется до проверки ключа: 40-символьный lowercase hex -
    канон; upper-case hex - тот же хэш (понижается и сливается, НЕ
    rejected); прочие значения (длина, не-hex, base32-форма) ->
    `rejected ENTITY_UNKNOWN`; base32 сервером не принимается (клиент
    конвертирует - решение владельца п.9). Серверная валидация полей
    non-delete op'ов: `title` (1-300 рун после trim) ->
    `TORRENT_TITLE_INVALID`, `sizeBytes` (целое >= 0) ->
    `TORRENT_SIZE_INVALID`, `category` (свободная строка; allowlist
    отсутствует - решение владельца п.4) -> `TORRENT_CATEGORY_INVALID`;
    delete-op'и валидируются только на storage-safety (отсутствующий
    title, NUL, внедиапазонные значения - всё, что уронило бы батч в
    PostgreSQL), без create-лимитов: legacy-торрент с title длиннее
    300 рун обязан оставаться удаляемым (Greptile/CodeRabbit PR #52,
    раунд 3). `torrentMediaLinks`: exact duplicate
    add (все поля связи совпадают) идемпотентен - вторая запись не
    создаётся, conflict не возвращается; add с изменёнными
    синхронизируемыми полями связи (`preferred`, `fileIndex`) обновляет
    существующую связь, но приоритет закреплён: устаревший `baseSeq`
    (текущий seq != `baseSeq`) -> `conflict` (правило 3), а
    неустаревший add (без `baseSeq` или `baseSeq` == текущему seq на
    момент коммита) обновляет связь (LWW по seq; `preferred` между
    торрентами одного медиа разрешается по seq, ADR-019) (CodeRabbit
    PR #8 round 22); `fileIndex`, если задан, - целое >= 0, иначе ->
    `TORRENT_FILE_INDEX_INVALID`; удаление торрента каскадно
    tombstone-ит его media links в той же транзакции (revive их не
    воскрешает); коммит `preferred = true` демотит другие живые
    preferred-связи того же медиа (preferred-by-seq); tombstone-защита правила 11 сохраняется
    (CodeRabbit PR #8 round 21). create-if-absent с кодом
    `conflict` сохраняется для всех прочих сущностей, включая
    progress/history (восстановление профиля) (CodeRabbit PR #8
    rounds 20-21);
    add к tombstone-сущности не создаёт и не перезаписывает - tombstone-
    защита действует для любой записи (правило 11).
8. Клиент перед применением pull отбрасывает записи с невалидным
   `infohash`/`profileId` (логируется код, не данные).
9. Rate limit push/pull per account; защита от лавины ops после resync.
10. `retained_seq` поднимается purge job'ом только после физического
    удаления tombstones за retention (гейт CodeRabbit PR #5: purge и
    поднятие retained_seq в одной транзакции, иначе pull может потерять
    изменения).
11. Tombstone-защита действует для любой write-op (`intent: 'add'`
    и `'update'`): запись в tombstone-сущность -> `rejected
    TOMBSTONED`, если op не является явным повторным добавлением
    (`revive: true`, пользовательское действие); `intent: 'add'` не обходит
    tombstone-защиту - создание/перезапись применяются только к сущностям,
    не являющимся tombstone (CodeRabbit PR #8 round 11). Это отличает намеренное
    добавление от устаревшей оффлайн-правки и не даёт push-before-pull
    воскрешать удалённое; отклонение не требует `baseSeq`. Revival
    привязан к tombstone, который видел пользователь: revive-op несёт seq
    наблюдаемого tombstone в `baseSeq`; сервер применяет revival, только
    если текущий tombstone seq сущности равен `baseSeq`, иначе
    `rejected STALE_REVIVAL` (есть более новое удаление); revive без
    `baseSeq` -> `rejected` (нельзя привязать) (CodeRabbit PR #8
    round 3).
12. После purge tombstone повторное добавление создаёт новую запись
    (обычный add). Bootstrap не подтверждает op'ы: snapshot - это revision
    сущности, а не ack операции (CodeRabbit PR #8 round 2). Outbox после
    bootstrap сохраняет все pending op'ы и отправляет их повторно
    (исключение, CodeRabbit PR #8 round 7: unsent placeholder
    profile-op'ы (creation-op и profile-update op, напр.
    `familyVisible` до привязки) удаляются локально при маппинге и
    не пушатся - placeholder-UUID не пушится; все pending user-data
    op'ы сохраняются; применение profile-правок к серверному профилю
    требует явного подтверждения (ADR-020 item 16)); сервер
    разрешает каждый обычными правилами: `opId` идемпотентен (правило 2),
    устаревший `baseSeq` -> `conflict` (правило 3), update к tombstone ->
    `rejected TOMBSTONED` без `revive: true` (правило 11). Op'ы без
    `baseSeq` сохраняются и пушатся в том же порядке. Op отбрасывается
    только явным результатом сервера (applied/conflict/rejected), но не
    сравнением seq со snapshot. При повторной отправке op'ы несут
    намерение: `intent: 'add'` (и `revive: true` для tombstone) намеренно
    пересоздаёт сущность; `intent: 'update'` к сущности, отсутствующей в
    snapshot (purged), -> `rejected ENTITY_NOT_FOUND` - устаревшая
    оффлайн-правка не воскрешает и не пересоздаёт удалённое после purge
    (CodeRabbit PR #8 round 3). Так reconciliation различает намеренное
    повторное добавление и устаревшую правку.
    Ограничение (CodeRabbit PR #8 round 5): после purge tombstone сервер
    не хранит записи об удалении, поэтому устаревший оффлайн add (поставлен
    в очередь до удаления на другом устройстве) неотличим от намеренного
    повторного добавления: если устройство было оффлайн дольше retention и
    успело поставить add до удаления, сущность может восстать. Это
    принятый trade-off retention vs consistency (хранить deletion-запись
    вечно = нарушение retention/privacy); задокументировано как известное
    ограничение, решение owner подтверждено (вариант A).
     Исключение - wipe-ветка bootstrap (ADR-029): bootstrap с generation,
     ОТЛИЧАЮЩИМСЯ от сохранённой клиентом, очищает pending outbox ЦЕЛИКОМ
     (решение владельца 2026-12-16: stale оффлайн-правки не должны
     воскрешать данные, удалённые пользователем; исключение из правила 12
     только для этой ветки). Обычный bootstrap (generation равен) outbox
     не трогает. К wipe-ветке НЕ применяется stale-snapshot guard:
     post-wipe снапшот легитимно несёт курсор ниже локального (после wipe
     `last_seq` сброшен), поэтому курсор клиента СБРАСЫВАЕТСЯ на
     `response.cursor` (семантика `cursorReset` секции «Контракт
     `DELETE /v1/userdata`»), а не берётся max; generation персистится
     атомарно со снапшотом и курсором в той же транзакции.
     Привязка generation (PR #48): wipe-ветка срабатывает только если
     сохранённая generation РАВНА generation, которую recovery-раунд
     ОТПРАВИЛ (apply-транзакция перечитывает её первой). Запоздавший
     pre-wipe ответ, для которого параллельный wipe уже закоммичен
     (сохранённая generation сместилась), отклоняется нетронутым - без
     замены данных и без очистки outbox (см. правило 6).
13. Последовательные оффлайн-правки одной сущности сохраняются: клиент
    реплеит outbox в порядке создания; после применения правки (сервер
    вернул seq S) последующие pending-правки той же сущности ребейзят свой
    `baseSeq` на S перед повторным push, чтобы последняя правка пользователя
    не терялась как устаревшая; `opId`-идемпотентность сохраняется для op'ов,
    которые могли уже дойти до сервера (CodeRabbit PR #8 round 3).
    Исключение (CodeRabbit PR #8 round 7): revival-op'ы (`revive: true`)
    не ребейзят - сохраняют `baseSeq` наблюдаемого tombstone; иначе
    retry ранее применённой правки (сервер вернул seq, но ответ
    потерян) сдвинул бы revival на устаревший seq -> ложный
    `STALE_REVIVAL` без нового удаления. Ожидание подтверждения своего
    удаления (CodeRabbit PR #8 round 8): если revival-op поставлен для
    сущности, чей delete-op всё ещё pending (не подтверждён сервером) в
    том же outbox, revival не отправляется, пока delete-op не получит
    ответ; получив seq tombstone S, revival привязывается к нему
    (`baseSeq`=S) и отправляется - привязка к подтверждению конкретного
    удаления, а уже наблюдаемый tombstone seq не измени (защита
    последующего удаления сохраняется). Если delete-op вернул
    `conflict` или `rejected` и tombstone seq не присвоен (удаление не
    вступило в силу), такой revival не отбрасывается молча и не привязывается
    автоматически: пользователь уведомляется, что удаление не вступило
    в силу (сервер не присвоил tombstone seq; возможно параллельное
    удаление на другом устройстве), и сам решает, добавлять ли сущность
    заново; revival остаётся pending до явного решения пользователя -
    привязка к tombstone, который пользователь не наблюдал, запрещена
    (правило 11 отклоняет revival без `baseSeq`) (CodeRabbit PR #8
    round 10).
14. Исключение порядка replay для скрытия профиля (CWE-200):
    profile-scoped data op'ы для профиля (progress, watchlist,
    favorites, ratings, prefs, history, lists; у listItems владельца
    нет - его profileId резолвится через родительский список по
    `listId` из ключа, и если владелец не определён (родительский
    список не найден или сам pending), op удерживается до определения
    владельца или явного подтверждения профиля пользователем) не
    отправляются, пока в outbox есть pending
    `familyVisible=false` op для этого профиля, который сервер не
    подтвердил. Replay отправляет такой hide-op раньше profile-scoped
    data op'ов того же профиля (исключение из порядка создания) и
    удерживает data op'ы до получения сервером applied/seq для скрытия;
    затем data op'ы отправляются в порядке создания. Если скрытие не
    дало результата (conflict/rejected, напр. устаревший `baseSeq`):
    data op'ы остаются в outbox (durable hold, не отбрасываются);
    восстановление - повтор скрытия со свежим `baseSeq` после
    повторного подтверждения пользователя либо явное согласие
    пользователя на видимую цель; данные выпускаются только после
    applied скрытия или подтверждённого восстановления. Проверка
    видимости на момент пуша (push-time check): если после ack скрытия
    `familyVisible` профиля изменён на true (другое устройство того же
    аккаунта), data op'ы удерживаются и пользователь повторно
    подтверждает видимость данных на семейном экране уже в момент пуша
    (подтверждение маппинга не заменяет его); без подтверждения данные
    не пушатся. Это гарантирует, что данные профиля не становятся
    видимыми на семейном экране до вступления скрытия в силу и не
    «воскрешаются» после смены видимости (ADR-020 item 16; CodeRabbit
    PR #8 round 9-10).
15. Серверный гейт видимости на коммите (CWE-367, CodeRabbit PR #8
    rounds 11-13): клиентская push-time проверка из правила 14 не является
    гарантией. Гейт действует только для op'ов, которые правило 14
    удерживает (за hide-op'ом либо после смены `familyVisible` на true на
    другом устройстве). Сервер ведёт per-device статус ожидания согласия
    видимости: когда `familyVisible` профиля переключается false -> true
    после ack скрытия, статус ожидания выставляется для каждого
    устройства, у которого есть удерживаемые data op'ы этого профиля;
    устройство узнаёт о статусе при синхронизации состояния профиля, и до
    подтверждения его op'ы не коммитятся. Profile data op'ы такого
    устройства целевого профиля без валидного `consentToken`,
    привязанного к `deviceId` пуша, -> `rejected
    PROFILE_VISIBLE_REQUIRES_CONSENT`; токен, выданный другому устройству,
    не принимается - подтверждение на одном устройстве не выпускает
    удерживаемые данные на другом (CodeRabbit PR #8 round 13, CWE-200);
    проверка и коммит атомарны (без TOCTOU-окна); при коммите op'а с
    валидным токеном статус ожидания сбрасывается только для устройства
    пуша. Consent token выдаётся `POST /v1/sync/consent` только после
    явного подтверждения пользователя видимости данных на семейном экране
    (контракт в разделе `/v1/sync/*`). Если hide применён
    (`familyVisible=false`), статус ожидания сбрасывается, а data op'ы
    выпускаются по правилу 14 без токена (на семейном экране они
    невидимы); последующий show снова выставляет статус ожидания
    (CodeRabbit PR #8 round 13). Любая смена видимости профиля (hide или
    show) аннулирует все outstanding consent tokens этого профиля: гейт
    принимает токен, только если он выдан после последней смены видимости;
    токен, полученный до смены видимости, не может сбросить статус
    ожидания, выставленный этой сменой (CodeRabbit PR #8 round 14).
    Профили без статуса ожидания
    (никогда не скрывавшиеся, либо подтвердившие видимость на данном
    устройстве) не гейтятся: routine-синхронизация не требует повторных
    подтверждений (CodeRabbit PR #8 round 12). Путь восстановления
    клиента: при отклонении op остаётся в удержании (durable hold, не
    отбрасывается), пользователь подтверждается повторно, op пушится
    заново со свежим токеном.
16. Каскад восстановления профиля (CodeRabbit PR #8 rounds 11-12):
    revival tombstone профиля в пределах retention каскаден на сервере: в
    той же транзакции сервер воскрешает только tombstone-записи, созданные
    этим удалением профиля (маркер каскада `cascadeDeletedBy=<profileId>`,
    выставляется сервером при создании tombstone'ов при удалении профиля),
    не вычищенные purge'ом; tombstone'ы более ранних индивидуальных удалений
    (без маркера данного профиля) остаются удалёнными - отдельное удаление
    пользователя не отменяется (CodeRabbit PR #8 round 12); записи,
    вычищенные до восстановления, не восстанавливаются. Исключение:
    при удалении профиля `progress` и `history` физически удаляются сервером
    без tombstone (privacy-зачистка, 0 дней, ADR-039), при восстановлении
    профиля не восстанавливаются - каскад применим только к сущностям с
    tombstone. Отдельные удаление записи истории и «Очистить историю»
    используют tombstone `deleted` (правила 4-5, ADR-039). Сигнал удаления
    доставляется устройствам через tombstone самого профиля (pull):
    устройство, применившее tombstone профиля, физически удаляет
    локальные `progress` и `history` этого профиля. Если профиль
    восстановлен до pull'а на данном устройстве, revival несёт маркер
    `progressHistoryWiped=true` (сервер зачистил эти сущности при
    удалении): устройство удаляет локальные `progress` и `history`
    профиля - это не даёт устаревшему локальному состоянию повторно
    создать зачищенные записи push'ом (ADR-020 item 13; CodeRabbit
    PR #8 round 13). Операции до удаления (CodeRabbit PR #8 rounds 14-15):
    профиль несёт серверный `dataEpoch` (увеличивается при каждом
    удалении профиля, синхронизируется pull/bootstrap); op'и
    `progress`/`history` несут `profileDataEpoch`, известный клиенту на
    момент постановки в outbox - поле обязательно для них: отсутствие
    или невалидное значение -> `rejected PROFILE_DATA_EPOCH_REQUIRED`.
    Сервер на коммите отклоняет progress/history op с epoch меньше
    текущего (`rejected PROFILE_DATA_STALE_EPOCH`) - op создан до
    удаления профиля и не должен воскрешать зачищенные записи (закрывает
    push-before-pull: offline-add истории, созданный до удаления, не
    проходит после восстановления профиля). Приоритет проверок на
    коммите (CodeRabbit PR #8 round 24): для progress/history op
    проверка `profileDataEpoch` (правило 16) выполняется раньше
    идемпотентности `opId` (правило 2) - op, закоммиченный до удаления
    профиля с потерянным ack, при реплее после восстановления
    отклоняется `PROFILE_DATA_STALE_EPOCH` и остаётся в удержании
    (пользователю показывается выбор сохранить/отбросить), а не
    получает сохранённый `applied_seq` и тихое удаление без выбора
    пользователя; закоммиченные до удаления данные остаются
    удалёнными в любом случае (privacy-зачистка), их восстанавливает
    только явное решение пользователя сохранить удерживаемый op.
    При таком отклонении op не удаляется автоматически и не реплится
    автоматически: op остаётся в outbox в удержании, клиент pull'ит
    актуальное состояние профиля:
    - если профиль tombstone (не восстановлен) - op удаляется, локальная
      зачистка progress/history применяется; удаление из outbox и
      зачистка выполняются только после завершения pull'а, установления
      текущего состояния профиля по всем страницам pull и подтверждения
      tombstone подтверждающим pull, достигающим текущего серверного
      курсора (paginated pull может доставить tombstone на одной
      странице, а восстановление - на следующей; CodeRabbit PR #8
      rounds 17-18);
    - если профиль восстановлен - клиент показывает пользователю
      удерживаемые данные, записанные на этом устройстве оффлайн, с
      явным выбором: сохранить (клиент превращает удерживаемый op в
      явное создание записи: переключает intent на `add` - progress и
      history физически зачищены при удалении профиля и tombstone'ов не
      имеют, поэтому add заново создаёт запись (правила 7, 12);
      перештамповывает op текущим `dataEpoch`; очищает старый `baseSeq` -
      seq записи, существовавшей до удаления, больше нет, и устаревшее
      значение дало бы ложный конфликт (правило 3); перед повторным
      push'ем клиент проверяет живую запись с тем же ключом в актуальном
      состоянии профиля (актуальное состояние уже pull'нуто на шаге
      выше): если живая запись существует (например, создана на другом
      устройстве после восстановления), это конфликт - свежая live-запись
      сохраняется по умолчанию (LWW, правило 3), клиент показывает
      пользователю оба значения, перезапись оффлайн-значением разрешена
      только после явного разрешения конфликта пользователем, и до
      разрешения op не пушится (остаётся в outbox) (CodeRabbit PR #8
      round 17). Клиентская проверка состояния профиля не является
      авторитетной: между pull'ом и повторным push'ем другая машина
      могла создать или изменить запись, а правило 3 ловит устаревшую
      правку только при наличии `baseSeq` (CodeRabbit PR #8 round 19).
      Поэтому гарантия закреплена на сервере на момент коммита op'а:
      повторный `add` без `baseSeq` коммитится как атомарный
      create-if-absent (правило 7) - запись создаётся, только если
      живой записи с таким `entityKey` нет на момент коммита, иначе
      `conflict` - op остаётся в outbox, а клиент повторяет поток
      разрешения конфликта на свежем состоянии (молчаливая перезапись
      невозможна); при явном разрешении пользователя на перезапись
      существующей живой записи op больше не остаётся `add` - правило 7
      возвращает `conflict` на add к живой записи - клиент переключает
      intent на `update` (update требует существующей сущности -
      правила 7, 12) и несёт `baseSeq` = seq живой записи,
      наблюдавшейся клиентом при разрешении конфликта; сервер на
      коммите сверяет `baseSeq` с текущим seq записи: seq изменился ->
      `conflict` (правило 3; клиент повторяет проверку на свежем
      состоянии), не изменился -> правка не устарела, и перезапись
      применяется как явное действие пользователя. Конвертированный
      op пушится заново уже под новым `opId` (конвертация меняет
      семантику op'а: intent, `baseSeq`, `dataEpoch`), новый `opId`
      сохраняется между ретраями - повторная отправка идемпотентна по
      правилу 2. `applied_seq` исходного `opId` не подавляет
      конвертированную операцию: op мог быть закоммичен до удаления
      профиля, а ack потерян, и правило 2 вернуло бы старый
      `applied_seq` вместо применения сохранённого значения;
      устаревшая правка ловится правилом 3 по `baseSeq` на момент
      коммита) либо отбросить (op удаляется, зачистка применяется).
      Авто-реплей удерживаемых op'ов на новый epoch без действия
      пользователя запрещён (иначе возможно воскрешение намеренно
      зачищенных данных). Применение tombstone профиля или wipe-маркера
      через pull не выбирает pending progress/history op'и по
      `profileDataEpoch` (CodeRabbit PR #8 round 16): epoch сам по себе
      не различает op'и, созданные до удаления профиля, и op'и, созданные
      после восстановления, но до pull'а нового `dataEpoch` устройством -
      такой выбор удалил бы свежую активность пользователя молча, без
      выбора. Удаление pending op'ов из outbox выполняется только после
      того, как клиент установил текущее состояние профиля по всем
      страницам pull: paginated pull может доставить tombstone на одной
      странице, а восстановление - на следующей, и удаление на странице
      tombstone до страницы восстановления лишило бы пользователя выбора
      сохранить/отбросить для активности, записанной после
      восстановления (CodeRabbit PR #8 round 17). Tombstone должен быть
      дополнительно подтверждён: ответ pull завершается на nextCursor, и
      восстановление профиля, закоммиченное после чтения, имеет более
      высокий seq и в этот ответ не попадает, поэтому перед удалением
      клиент выполняет подтверждающий pull, достигающий текущего
      серверного курсора (pull до hasMore=false), и профиль должен всё
      ещё сообщаться как tombstone (CodeRabbit PR #8 round 18). Если
      подтверждающий pull доставил восстановление или профиль больше не
      tombstone - удаление не происходит, применяется поток
      восстановления (wipe-маркер, выбор сохранить/отбросить). Op'и,
      записанные после начала первого pull (окно, пока устройство всё ещё
      считает профиль активным), очисткой не удаляются: они остаются в
      outbox до явного выбора пользователя сохранить/отбросить. Если
      после подтверждения профиль tombstone (не восстановлен) - pending
      progress/history op'и профиля, записанные до первого pull,
      удаляются (профиль удалён, его несинхронизированные данные не
      восстанавливаются; при последующем восстановлении профиля
      описанный выше поток применяется к op'ам, оставшимся в
      outbox); если профиль восстановлен (wipe-маркер) -
      pending progress/history op'и профиля удерживаются и не удаляются:
      они разрешаются потоком STALE_EPOCH с явным выбором сохранить/
      отбросить (ничего не удаляется без решения пользователя), зачистка
      применяется только после разрешения удерживаемых op'ов. Op'и,
      созданные после pull'а устройством `dataEpoch` восстановленного
      профиля, несут текущий epoch и применяются сразу - свежая история,
      созданная после восстановления, сохраняется. Placeholder op'и (созданы до привязки
      аккаунта, epoch неизвестен): при подтверждении маппинга
      (ADR-020 item 16, явное действие пользователя) retained
      progress/history op'ы штампуются текущим `dataEpoch` серверного
      профиля; op'и уже привязанного профиля не ребейзятся (CodeRabbit
      PR #8 round 15). Op'и профиля, созданного оффлайн (новый профиль
      синкается на сервер обычным add и не маппится - ADR-020): epoch
      неизвестен до подтверждения профиля на сервере; такие op'ы
      удерживаются в outbox и не пушатся (push с неизвестным epoch ->
      `rejected PROFILE_DATA_EPOCH_REQUIRED`); после применения creation-op
      и доставки `dataEpoch` профиля pull/bootstrap клиент штампует
      удерживаемые op'и текущим epoch нового профиля и пушит их, но
      только если удаление профиля не обнаружено: новый профиль мог быть
      удалён и восстановлен другим устройством до pull'а этого
      устройства (CodeRabbit PR #8 round 17). Если удаление обнаружено
      (pull/bootstrap доставил tombstone профиля или wipe-маркер
      (progressHistoryWiped), либо такое удаление уже применено
      клиентом), op'и, созданные до удаления, автоматически не
      штампуются - штамп восстановленного epoch обошёл бы защиту
      STALE_EPOCH и авто-воскресил бы данные до удаления. Дальнейший
      исход зависит от состояния профиля (CodeRabbit PR #8 round 18):
      если профиль восстановлен (wipe-маркер) - удерживаемые op'и
      проходят через явный выбор сохранить/отбросить (поток
      wipe-маркера выше); если профиль остаётся tombstone (не
      восстановлен) - применяется правило tombstone: удерживаемые op'и
      удаляются (после подтверждения правила pull-очистки), без выбора.
      Автоматический штамп текущим epoch сохраняется, если удаление не
      обнаружено (профиль создан и не удалялся) - зачищенных записей
      тогда нет (CodeRabbit PR #8 round 16).
17. Liveness-гейт привязки профиля для device-token (ADR-031 D1): push,
    аутентифицированный device-token с привязкой к профилю, сервер один
    раз на запрос - после lockAccount и generation-гейта (правило 6) -
    вычисляет вердикт живости привязанного профиля: строка профиля
    отсутствует (privacy wipe) ИЛИ tombstone (`deleted=true`) ->
    привязка НЕ жива; устройство теряет write authority для
    profile-scoped op'ов под этим профилем, и такой op отклоняется per-op
    кодом `rejected DEVICE_PROFILE_NOT_LIVE` - hold-код: op НЕ кэшируется
    сервером (не plain-rejection) и остаётся в outbox клиента; обработка
    и эскалация клиентом - отдельная фаза (ADR-031 follow-ups).
    Проверка живости выполняется ДО owner-сравнения (submitted/stored),
    epoch-гейта (правило 16) и идемпотентности `opId` (правило 2):
    мёртвая привязка есть более фундаментальный отказ, чем
    рассогласование скоупа или устаревший epoch. Intra-batch: delete-op
    привязанного профиля, применённый в том же батче, переводит вердикт
    в «мертва» для остатка батча. Границы: session-авторизация и
    непривязанные устройства не затрагиваются; account-scoped сущности
    (`torrents`, `torrentMediaLinks`) - вне гейта; чтение
    (pull/bootstrap/preview/VerifyToken) - без изменений (ADR-031 D4,
    D5).

## Контракт `/v1/pairing/*` (QR)

- `POST /v1/pairing/start` (TV, без сессии, rate limit 5/мин на IP;
  при превышении 429 `rate_limited` + `Retry-After`)
  body: `{ deviceName, platform, appVersion }`
  response: `{ pairingId, userCode, pollSecret, expiresAt, qrPayload }`;
  `userCode` - 8 цифр (CSPRNG); `pollSecret` - 32 CSPRNG-байта (hex в
  ответе, выдаётся один раз; в БД - только SHA-256-хэш); TTL = 300 секунд.
- `GET /v1/pairing/{pairingId}` (TV polling; TV предъявляет `pollSecret`
  заголовком `X-Pairing-Secret` - механизм гейта CWE-287; rate limit
  5/мин на IP; при превышении 429 `rate_limited` + `Retry-After`)
  response: `{ status: pending|approved|expired|cancelled, deviceToken?, deviceId?, accountId?, profileId?, sourceUrl? }`
  (`deviceId` - серверный `devices.id` одобренной пары, CodeRabbit PR #79:
  TV принимает его как identity sync и отзывает при sign-out через
  `DELETE /v1/devices/{deviceId}`; присутствует только при `approved`.
  Клиент (PR #80, CodeRabbit post-merge): approved-ответ БЕЗ `deviceId`
  отклоняется с error-состоянием - сессия без deviceId не способна
  self-revoke (logout отвергает device-токены, у device_tokens нет TTL);
  backend всегда отдаёт `deviceId` при approved, пустой случай =
  нарушение контракта старым/некорректным backend).
  Без секрета / с неверным секретом / после grace - 404 `pairing_not_found`
  БЕЗ раскрытия существования пейринга (CWE-287). Grace после approved =
  60 секунд (секрет ещё валиден для доставки токена); device token
  одноразовая выдача: внутри grace-окна повторный polling возвращает тот
  же токен (идемпотентно), после - 404.
- `GET /v1/pairing/preview?userCode=<code>` или `?pairingId=<id>`
  (phone/desktop, авторизован, rate limit 10/мин на IP;
  при превышении 429 `rate_limited` + `Retry-After`) - pre-approval lookup
  (CodeRabbit PR #8 round 2): данные pending-пейринга для показа
  пользователю до подтверждения. Отсутствующие параметры - 400
  `invalid_request`.
  response: `{ pairingId, deviceName, platform, appVersion?, expiresAt }`
  (без секретов; неверный/истёкший код -> 200 `{"status":"rejected",
  "code":"pairing_code_invalid"|"pairing_not_pending"}` - без раскрытия
  деталей)
- `POST /v1/pairing/approve` (phone/desktop, авторизован, rate limit
  10/мин на аккаунт; при превышении 429 `rate_limited` + `Retry-After`)
  body: `{ pairingId, profileId, sourceUrl? }` - `pairingId` берётся из
  preview текущего pending-пейринга; `userCode` используется только для
  preview-lookup, approve по голому коду не принимается (подтверждение и
  одобрение привязаны к одному instance, CodeRabbit PR #8 round 2);
  сервер проверяет pairingId с теми же TTL/rate limit/одноразовостью;
  истёкший или чужой pairingId -> `rejected` с кодом.
  Коды: 400 `invalid_body` (нет pairingId / null-body),
  404 `pairing_not_found` (неизвестный/malformed pairingId),
  409 `pairing_not_pending` (повторный approve),
  410 `pairing_expired` (истёкший; approve read-only - expired-переход
  принадлежит polling), 422 `pairing_profile_invalid` (профиль не
  принадлежит аккаунту / virtual family sentinel),
  422 `pairing_source_url_invalid` (SSRF-валидация).
  response: `{ status, deviceId }`
- `POST /v1/pairing/{pairingId}/cancel` (TV или телефон; rate limit 5/мин
  на IP; при превышении 429 `rate_limited` + `Retry-After`). Гейт актора:
  TV по валидному `X-Pairing-Secret` проходит всегда; user-сессия
  проходит для pending (capability-модель: у pending нет account-привязки)
  и для approved только при совпадении account сессии с `account_id`;
  остальные акторы - 403 `forbidden`. Отменяется только `pending`
  (иначе 409 `pairing_not_pending`); expired-но-pending отменяется как
  `cancelled` (явное действие пользователя). Неизвестный/malformed
  pairingId - 404 `pairing_not_found`.
- `POST /v1/devices/register` (ADR-030 фаза 3) - идемпотентная регистрация
  устройства (upsert строки `devices`; миграции БД не потребовались).
  SESSION-ONLY: device-token principal отклоняется 403 `forbidden` ДО
  чтения тела (решение 2; регистрация токенов НЕ выдаёт - новый токен
  только через approve пейринга). `account_id` берётся только из
  верифицированной сессии. Body: `{ deviceId, name, platform }` - все три
  поля обязательны. Лимиты полей (решение 4, в РУНАХ, не в байтах): `name`
  1..100, `platform` 1..50. response: 200
  `{ "status": "registered", "deviceId": "<uuid>" }`. Идемпотентность и
  ротация (D3.4): повторная регистрация тем же аккаунтом обновляет
  name/platform/last_seen_at и отзывает (ротирует) ВСЕ активные
  `device_tokens` устройства; watchers ротированных токенов срабатывают
  после коммита - живой WS-сокет на ротированном токене закрывается
  (защита от клонирования); уже отозванные токены остаются отозванными
  (D3.3). UUID чужого аккаунта -> 409 `device_account_conflict`
  (fail-closed, решение 1; перенос между аккаунтами только через
  ре-пейринг, D3.5/F2). Rate limit 10/мин на аккаунт -> 429 `rate_limited`
  + `Retry-After`. Коды: 400 `invalid_body` (пустое/null-поле или
  null-body), 400 `invalid_device_id` (невалидный UUID), 400 `invalid_name`
  / 400 `invalid_platform` (лимит руны), 403 `forbidden` (device token),
  409 `device_account_conflict` (чужой UUID), 413 `body_too_large` (тело >
  4096 байт - санкционированное защитное расширение, прецедент: approve),
  429 `rate_limited`. Конкурентная гонка первичных регистраций одного
  UUID абсорбируется сервером (bounded retry): контракт - success|sentinel,
  ошибки драйвера на wire не утекают.
- `DELETE /v1/devices/{deviceId}` - отзыв устройства (user-сессия - любое
  устройство; device token - только своё, self-revocation/логаут, решение
  владельца п.6).
- `GET /v1/devices` - список устройств аккаунта (user-сессия).

QR payload: `omp://pair?v=1&id=<pairingId>&code=<userCode>&api=<host>`;
секретов в QR нет.

Правила:

1. `pairingId` - uuid, `userCode` - 8 цифр (CSPRNG), TTL 300 секунд,
   одноразовый (unique index на code только для pending). Bounded reuse
   кода (CodeRabbit PR #8 rounds 3+5): код освобождается, когда его
   пейринг вышел из pending (истёк/отменён/одобрен), и попадает в
   quarantine - не назначается заново, пока не истечёт cooldown
   900 секунд (`DefaultPairingQuarantine`: не меньше максимального TTL
   пейринга плюс запас); после этого код может использоваться новым
   пейрингом; не более одного pending-пейринга на код. Quarantine не даёт
   коду, который показывал один TV, сразу привязаться к другому TV
   (защита от одобрения unintended устройства, когда `deviceName`/
   `platform` сообщает TV и могут быть подставлены под другой TV). Reuse
   сохраняет preview-to-`pairingId` биндинг: `preview(code)` возвращает
   текущий pending pairingId, `approve` требует именно его, а preview
   показывает `expiresAt`, чтобы пользователь подтвердил свежесть
   пейринга.
2. В QR нет пароля/сессии/URL с credentials; `sourceUrl` передаётся только
   после подтверждения на телефоне и проходит SSRF-валидацию (http/https;
   локальные адреса - только как LAN-кандидат).
3. `deviceToken` - отдельный, ограниченный sync-скоуп, revocable; не равен
   refresh token пользователя. Scope (решение владельца п.6, 2026-12-18):
   аутентифицирует только sync-подмножество - `POST /v1/sync/push`,
   `GET /v1/sync/pull`, `POST /v1/sync/bootstrap`, `GET /v1/sync/state`,
   `GET /v1/events` (WS; наблюдение за отзывом device token),
   `POST /v1/sync/consent` (строго в рамках привязки токена: свой
   `profileId` и свой `deviceId`; путь восстановления writes на TV после
   семейной видимости профиля - правило 15; решение владельца 2026-12-18,
   Greptile PR #60 P2); profileId-привязка серверно фиксируется при
   approve (клиент не выбирает профиль;
   смена профиля на TV = ре-пейринг); НЕ валиден для `DELETE /v1/userdata`
   (wipe), pairing `preview`/`approve` и управления чужими устройствами;
   логаут TV - self-revocation своего устройства (`DELETE /v1/devices/
   {deviceId}`, где deviceId - своё, или отдельный endpoint - деталь
   реализации).
4. `approve` требует валидную сессию; профиль принадлежит аккаунту.
5. Rate limits (fixed-window, 429 + `Retry-After`): start - 5/мин на IP;
   preview - 10/мин на IP; approve - 10/мин на аккаунт (ключ
   `account:<uuid>`); poll - 5/мин на IP; cancel - 5/мин на IP
   (Greptile PR #61: poll/cancel не имели бюджета, пока start/preview/
   approve имели; неаутентифицированная read/cancel-поверхность бьёт в
   PostgreSQL на каждый запрос, а cancel ещё и реплейится украденным
   секретом - решение владельца H, 2026-12-18). «Блокировка после N
   неудач» = то же фиксированное окно 429 (бюджет восстанавливается по
   истечении окна); персистентный lockout кодов/IP - вне объёма 4.8
   (follow-up task). Ключ IP - RemoteAddr БЕЗ доверия к
   `X-Forwarded-For` (решение владельца 2026-12-18): за reverse proxy все
   IP сливаются в один ключ (строже, known limitation); доверие к XFF -
   отдельная задача после определения deploy-конфига.
6. Аудит привязки/отзыва; `pairingId`/`userCode` не логируются в связке с
   accountId. Отдельной audit-таблицы нет (решение 4.8): источниками
   фактов привязки/отзыва служат сами строки `device_pairings`
   (account_id, profile_id, device_token_id, approved_at, status) и
   `device_tokens` (status, revoked_at, created_at) - каждая привязка и
   отзыв уже записаны как факт в БД; log-hygiene - только через запрет
   лог-пар pairingId/userCode+accountId. Append-only поток событий -
   при необходимости отдельная задача.
7. Security-гейты CodeRabbit PR #5 (блокирующие для Phase 3):
   - CWE-287: poll-ответ (`GET /v1/pairing/{pairingId}`) должен быть
     привязан к TV-only секрету (poll secret, выданный в start и не
     попадающий в QR), иначе любой, узнавший pairingId, подменит результат;
     механизм: `pollSecret` в ответе start, TV предъявляет его заголовком
     `X-Pairing-Secret`; polling без валидного секрета -> 404
     `pairing_not_found`, неразличимый от неизвестного pairingId (без
     раскрытия существования; CodeRabbit PR #61: правило ранее говорило
     `rejected`, но у poll-контракта нет rejected-тела - только статусы
     pending/approved/expired/cancelled и 404);
   - CWE-319: deviceToken/credentials - только по TLS; политика пересылки
     credentials на редиректах запрещает HTTPS-to-HTTP downgrade с creds.
     Развёрнутая заметка (финализация 4.8): backend сам TLS НЕ
     терминирует - TLS завершается на reverse proxy (deploy-конфиг),
     backend работает за прокси. Клиентское правило на редиректах:
     credentials (Bearer-токены, `pollSecret`/`X-Pairing-Secret`) не
     пересылаются при редиректе на другой origin и при downgrade до
     HTTP; `sourceUrl` из approve - не credential, а данные
     media-server-кандидата, под это правило не подпадает.
8. Механизм `pollSecret`/`X-Pairing-Secret` - уточнение спеки поверх плана
   (план поддерживается внешне): при синхронизации плана этот пункт должен
   быть внесён в исходный план до Phase 3.
9. Доверенный backend (гейт CodeRabbit PR #8, CWE-200): все pairing-запросы
   и session credentials отправляются только настроенному доверенному
   backend клиента; `api` из QR - информационное поле и не определяет адрес
   запроса, если не сверено с доверенным backend origin; при несовпадении
   origin клиент отклоняет подтверждение до отправки запроса.
10. Preview-биндинг (CodeRabbit PR #8 round 2): телефон перед approve
    вызывает preview и показывает пользователю `deviceName`/`platform`;
    approve передаёт `pairingId` из этого preview - подтверждение и
    одобрение привязаны к одному pending-пейринг instance.
     Остаточный TV-identity риск (ADR-021, CodeRabbit PR #8 round 8):
     биндинг не гарантирует, что код указывает на тот же TV - после
     quarantine переиспользованный код может разрешиться в новый
     pending-пейринг другого TV, и preview честно отразит данные этого
     пейринга; введённый в заблуждение пользователь может одобрить
     unintended устройство (принятое ограничение с митигациями, owner
     подтвердил).

11. Wire-коды (финализация 4.8; HTTP-уровневые коды в `{"error":...}` -
   lowercase snake, per-op reject-коды push - SCREAMING_SNAKE, конвенция
   sync.go): 401 `unauthorized`; 403 `forbidden` (cancel) /
   `device_forbidden` (revoke чужого устройства device-token'ом);
   404 `pairing_not_found` (неизвестный/malformed pairingId; polling без
   секрета / с неверным секретом / после grace - тоже 404, без раскрытия
   существования, CWE-287); 409 `pairing_not_pending`; 410
   `pairing_expired`; 422 `pairing_profile_invalid` /
   `pairing_source_url_invalid`; 400 `invalid_body` / `invalid_request`;
   429 `rate_limited` + `Retry-After`; preview rejected body - 200
   `{"status":"rejected","code":"pairing_code_invalid"|
   "pairing_not_pending"}`; push per-op - `PROFILE_SCOPE_MISMATCH`
   (device token с привязкой к другому профилю; для lists гейт
   проверяет ОБА владельца - submitted fields.profileId и, если строка
   уже существует, ХРАНЕННЫЙ владелец - и требует совпадения каждого с
   привязкой устройства; listItems своего владельца не имеет -
   область определяет ХРАНЕННЫЙ владелец родительского списка, запись
   без родителя fail-closed (Greptile PR #61 P1);
   unbound device fail-closed). Привязка может быть НЕжива (удаление/wipe
   профиля) - см. `DEVICE_PROFILE_NOT_LIVE` (правило 17 раздела
   «Контракт `/v1/sync/*`») и ADR-031. `POST /v1/sync/consent` входит в scope device token
   (п.6, Greptile PR #60 P2), но эндпоинт не реализован - вне объёма
   4.8 (follow-up: enforcement правила 15).

## Контракт `DELETE /v1/userdata` (privacy wipe, task 4.4)

- Авторизация: Bearer-сессия; account берётся ТОЛЬКО из сессии (ADR-005),
  тела запроса нет - smuggle `accountId` структурно невозможен.
- Ответы: 200 `{"deleted": true, "cursorReset": true, "generation": N}`
  (N - `wipe_generation` аккаунта после вызова, ADR-029); 401 `unauthorized`
  без сессии; 429 `rate_limited` + `Retry-After` при превышении per-account
  лимита wipe (`DefaultWipeLimitPerMin = 3` - строжайший бюджет на
  sync-поверхности): идемпотентность предотвращает урон данным, но НЕ
  исчерпание pgx-пула - каждый запрос держит соединение на всё время
  транзакции (Greptile PR #46 P2);
  500 `internal` при ошибке; 405 для прочих методов.
- Семантика: в ОДНОЙ транзакции (advisory-lock аккаунта, сериализуется с
  push) сервер удаляет все строки аккаунта из 11 data-таблиц схемы
  userdata (`profiles`, `user_progress`, `user_history`, `user_watchlist`,
  `user_favorites`, `user_ratings`, `user_lists`, `user_list_items`,
  `user_prefs`, `torrent_media_links`, `torrents` - дети раньше родителя,
  FK) и из `sync_ops`, сбрасывает `sync_seq` в `(0,0)`, поднимает
  `wipe_generation` на 1 (миграция 0004, ADR-029) и пишет запись в
  `deletion_audit` В ТОЙ ЖЕ транзакции (`entity='userdata'`, `seq` =
  `last_seq` до wipe). Запись аудита ставится последней: её сбой
  откатывает весь wipe - `deletion_audit` не может описать несостоявшийся
  wipe.
- Идемпотентность: повторный вызов -> 200, состояние не меняется
  (строки уже удалены, seq уже 0), вторая запись аудита НЕ создаётся,
  `wipe_generation` НЕ поднимается (счётчик растёт только реальным wipe -
  ADR-029).
- `cursorReset=true` (решение владельца, план 4.4 п.1): клиент после 200
  сбрасывает курсор и выполняет полный bootstrap. После wipe pull с курсором
  0 (= `last_seq`) пуст; pull и push с курсором выше `last_seq` (любой
  до-wipe курсор) отклоняются 409 `FULL_RESYNC_REQUIRED` - верхняя граница
  правила 6, сигнал для остальных устройств.
- Устройства НЕ удаляются (решение владельца, план 4.4 п.8): `devices` /
  `device_tokens` / `device_pairings` переживают wipe - зачистка данных ≠
  отзыв устройств; отзыв живёт в отдельном flow (4.8).
- `deletion_audit` (миграция 0003) - append-only, wipe его не трогает;
  записи несут account/entity/seq/timestamp и НИКОГДА персональные данные
  (privacy rule). Durable-аудит push-пути: `PGDeletionAuditor` пишет
  tombstone-записи в той же транзакции, что и push (закрытие residual gap
  PR #43: сбой sink откатывает push, а не оставляет неполный аудит;
  `PostCommitAuditError` остаётся только для post-commit sink'ов).
  По ADR-039 (approved 2026-12-30) `deletion_audit` - источник срока
  retention purge, без колонки `deleted_at`; audit-запись обязательна для
  каждого tombstone с retention, включая push delete-op `history`/`progress`
  и каскадные tombstones профиля (`cascadeProfileDelete` пишет audit в той же
  транзакции). Purge job реализован: `Service.PurgeRetention` и hourly loop в
  `cmd/omp-server/retention.go`.
- Production: wipe необратим - требование отдельного подтверждения
  (feature flag / dry-run) на уровне deploy вынесено за scope 4.4 и
  фиксируется здесь как обязательство развёртывания.
- Открытый вопрос (владелец): wipe НЕ публикует `userdata.changed` -
  семантика seq события после сброса курсора требует клиентского решения
  (остаётся открытым: generation-счётчик закрывает доставку сигнала
  следующим sync-обменом, но не мгновенный трейсер всем живым устройствам).
- Остальные устройства узнают о wipe при следующем pull/push: курсор выше
  `last_seq` получает 409 `FULL_RESYNC_REQUIRED` и забутстрапится (гейт
  Greptile PR #46 P1 / CodeRabbit PR #46 Major), но до этого держат
  локальные копии удалённых данных. Остаточное окно этого гейта
  (пост-wipe push'и поднимают `last_seq` обратно вверх выше курсора
  устаревшего устройства) закрыто счётчиком `wipe_generation` (ADR-029,
  решение владельца 2026-12-15): push/pull несут `generation`, несовпадение
  с серверным -> 409 `FULL_RESYNC_REQUIRED` независимо от значения
  `last_seq`. Отсутствующий `generation` == 0: старые клиенты получают
  сигнал после wipe через существующий bootstrap-путь. Клиентская часть
  реализована (клиентский follow-up, `modules/userdata`): generation
  хранится в meta-ключе `syncGeneration` рядом с курсором, шлётся в push
  body и pull query, персистится с курсором атомарно; bootstrap с
  generation, отличным от сохранённого, - wipe-ветка: snapshot заменяет
  всё, курсор СБРАСЫВАЕТСЯ на `response.cursor` (cursorReset), pending
  outbox очищается (решение владельца 2026-12-16, исключение правила 12
  для wipe-ветки); push 409 трактуется как resync-сигнал (без
  backoff-инфляции op'ов), bootstrap выполняется pull-фазой того же
  раунда.

## Retention и privacy

- Tombstones: профили - 30 дней, прочие сущности - 90 дней; tombstones,
  созданные каскадом при удалении профиля, - 30 дней (правило профиля
  приоритетно над правилом сущности, CodeRabbit PR #8); по ADR-039:
  `history`/`progress` от удаления/очистки - 90 дней, каскадные `watchlist`
  - 30 дней, обычные `watchlist` - 90 дней; при удалении профиля
  `history`/`progress` удаляются физически сразу (0 дней).
- Механизм retention (ADR-039, approved 2026-12-30): `deletion_audit`
  (`account_id, entity, seq, at`), без `deleted_at`; purge удаляет только
  строки, где `deleted=true` и текущий `seq` совпадает с audit-строкой;
  возрождённый `progress` и живые строки не трогаются. Purge и `retained_seq`
  (до максимального удалённого seq) меняются в одной транзакции под
  `lockAccount`; `retained_seq` поднимается только purge'ом (см. правило 10
  выше). Purge job реализован (`Service.PurgeRetention`, hourly loop в
  `cmd/omp-server/retention.go`); сроки retention применяются автоматически,
  тесты покрывают 90/30 дней, возрождённый `progress`, откат и `retained_seq`.
- Удаление аккаунта каскадно удаляет все сущности, устройства и привязки.
- Privacy wipe `DELETE /v1/userdata` (task 4.4): транзакционное удаление
  всех данных аккаунта с записью в `deletion_audit`; устройства не
  трогаются; контракты и идемпотентность - см. секцию выше.
- Запрет логов с историей, infohash, данными kids-профилей, PIN,
  `userCode`/`pairingId` в связке с accountId.
- Минимизация: magnet/трекеры не синхронизируются по умолчанию; PIN -
  только `pinHash`; avatar - URL/идентификатор, не blob.
- Секреты (Basic-креды TorrServer, токены) - только secure storage
  платформы; в IndexedDB и на сервере в открытом виде не хранятся.

## Device store (кратко)

IndexedDB, база `omp-userdata`, за интерфейсом `UserDataStore` (ADR-016).
Stores: `meta`, `profiles`, `progress`, `history`, `watchlist`,
`favorites`, `ratings`, `lists`, `listItems`, `prefs`, `torrents`,
`torrentMediaLinks`, `outbox`, `syncState`, `torrserverSources`,
`torrentSources`, `imageCache`. Device-local (не синхронизируются): `meta`
(deviceId/activeProfileId), `outbox`, `syncState`, `torrserverSources`,
`torrentSources`, `imageCache`. Миграции additive (`onupgradeneeded`).

## Backend schema (кратко)

Таблицы: `profiles`, `user_progress`, `user_history`, `user_watchlist`,
`user_favorites`, `user_ratings`, `user_lists`, `user_list_items`,
`user_prefs`, `torrents`, `torrent_media_links`, `sync_seq` (включая
`wipe_generation` - 0004, per-account счётчик wipe, ADR-029), `sync_ops`,
`devices`, `device_pairings`, `deletion_audit` (0003, append-only аудит
удалений). `seq` выдаётся в транзакции
(`UPDATE sync_seq SET last_seq = last_seq + 1 RETURNING last_seq`);
индексы `(account_id, seq)` на каждой синхронизируемой таблице;
unique-индекс имён профилей case-insensitive среди неудалённых.
У `user_progress` и `user_history` есть колонка write-epoch `data_epoch`
(сохраняется при коммите op'а из `profileDataEpoch`, правило 2); pull и
bootstrap доставляют её в `fields` каждой строки (включая paginated pull).
По ADR-039 (approved 2026-12-30; миграция 0011 реализована):
`user_watchlist` получает `status` (`added|watching|watched`, default
`added`) и `updated_at` (NOT NULL, при миграции `added_at`),
`user_history` - `deleted` (default false) и `device_name` (NULL или 1-100
рун), `user_progress` - `deleted` (default false); `deleted_at` не
добавляется.

## Приёмка

1. Две симулированные устройства: push на одном -> pull на другом
   (progress, history, watchlist, profiles, torrents).
2. Идемпотентность opId; конфликт baseSeq -> `conflict`; rejected-коды.
3. Tombstone-удаление доставляется; update-op его не воскрешает, но
   устаревший add после purge может восстать - принятое ограничение
   (правило 12); bootstrap после разрыва курсора.
4. Семейный экран read-only; kids-видимость по умолчанию скрыта.
5. Pairing: QR без секретов; poll только с TV-secret; device token
   revocable; SSRF-валидация sourceUrl.
6. Логи не содержат историю/infohash/PIN/userCode+accountId.

## Related Documents

- ADR-016, ADR-017, ADR-019, ADR-020, ADR-021, ADR-029, ADR-030
- ADR-039 (Watchlist and History Contract Extensions, approved 2026-12-30 -
  поля `watchlist`/`history`/`progress`, удаление и retention; amend к ADR-017)
- `07-Integrations/TorrServer Integration.md`
- `15-Research/TorrServer Integration.md`
- `docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md`
  (Data Model, Sync Protocol, Pairing Protocol)