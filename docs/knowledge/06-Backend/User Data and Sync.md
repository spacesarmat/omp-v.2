---
type: domain
status: approved
date: 2026-12-08
tags: [backend, userdata, sync, pairing]
---

# User Data and Sync

Спецификация домена пользовательских данных и синхронизации. Решения:
ADR-016 (device store), ADR-017 (sync protocol), ADR-019 (torrent dedup),
ADR-020 (profiles), ADR-021 (QR pairing). Интеграция TorrServer:
`07-Integrations/TorrServer Integration.md`.

## Назначение

Пользовательские данные (профили и семейный экран, прогресс, история,
watchlist, избранное, оценки, списки, prefs, библиотека торрентов) живут в
локальной базе устройства (IndexedDB, ADR-016) и синхронизируются между
устройствами одного аккаунта. Backend - Go-домен `userdata` + `pairing` в
монолите (ADR-010). TV и Android TV сопрягаются с телефоном/десктопом по
QR (ADR-021).

## Сущности (логическая модель)

Синхронизируемые (ключ -> поля):

- `profiles`: `profileId` -> name, kind(adult|kids|family), avatar,
  maturityRating, familyVisible, pinHash?, createdAt, deleted, dataEpoch,
  seq. `dataEpoch` - серверный счётчик эпох данных профиля, увеличивается
  при каждом удалении профиля (правило 16).
  `FAMILY_PROFILE_ID = 00000000-0000-0000-0000-000000000001` - виртуальный
  семейный экран, не хранит данных.
- `progress`: `(profileId, mediaType, tmdbId, season, episode)` ->
  positionMs, durationMs, completed, updatedAt.
- `history`: `eventId` -> profileId, mediaType, tmdbId, season, episode,
  positionMs, durationMs, completed, startedAt, endedAt, deviceId.
- `watchlist` / `favorites` / `ratings`: `(profileId, mediaType, tmdbId)`
  -> addedAt / value(1..10), deleted.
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

- Личные профили: до 8 на аккаунт, `kind=adult|kids`, уникальное
  case-insensitive имя (server unique-индекс; конфликт -> `rejected
  PROFILE_NAME_TAKEN`).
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
- Удаление личного профиля: tombstone профиля и всех его данных, retention
  30 дней, затем purge. Legacy-данные мигрируют в первый личный профиль.

## Дубликаты торрентов

- Канонический ключ - `infohash`; одинаковый infohash сливается в одну
  запись (source-ссылки и media links добавляются, дубль не создаётся).
- Разные торренты для одного медиа разрешены с предупреждением; пользователь
  выбирает `preferred` (разрешается по seq).
- Точный дубликат: `xt=urn:btih` + SHA-256 `.torrent` (локально).
- Fuzzy (название + год + размер ±2%) - только предупреждение, без
  автослияния.
- Конфликт метаданных при sync (разные sizeBytes/title) -> `conflict
  TORRENT_METADATA_MISMATCH`, серверное значение сохраняется,
  `metadataConflict=true`, UI подтверждает.
- Удаление из библиотеки не удаляет торрент с TorrServer (отдельное явное
  действие). Tombstone воскрешается повторным добавлением.

## Контракт `/v1/sync/*`

- `POST /v1/sync/push`
  body: `{ deviceId, cursor, ops: [{ opId, entity, entityKey, fields, deleted?, intent?, revive?, consentToken?, profileDataEpoch?, clientTime, baseSeq? }] }`
  - `cursor` - последний применённый клиентом seq; push с `cursor <
    retained_seq` не применяется целиком -> `full_resync_required`
    (гейт CodeRabbit PR #8 round 3, симметрично правилу 6 для pull);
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
  response: `{ results: [{ opId, status: applied|conflict|rejected, seq?, server?, code? }], cursor }`
  - `cursor` в ответе push - информационный серверный seq на момент
    коммита, это не безопасный курсор для pull: двигать `syncState.cursor`
    на это значение можно только после того, как pull доставит все изменения
    до него (иначе изменения других устройств между старым курсором и этим
    seq будут пропущены); курсор двигается ответами pull/bootstrap
    (CodeRabbit PR #8 round 11).
- `GET /v1/sync/pull?cursor=<seq>&limit=<n>`
  response: `{ changes: [{ entity, entityKey, fields, deleted, seq }], nextCursor, hasMore }`
- `POST /v1/sync/bootstrap` - полный снапшот (эквивалент cursor=0);
  ответ `{ snapshot, cursor }` из одного транзакционного среза; клиент
  применяет snapshot и cursor атомарно и не берёт cursor отдельно из
  `/v1/sync/state` (иначе concurrent write может быть пропущен).
- `GET /v1/sync/state` - `{ cursor, devices, serverTime }`.
- `WS /v1/events` - только уведомление `userdata.changed { seq }`;
  источник истины - pull, WS данные не доставляет.
- `POST /v1/sync/consent` (авторизованная сессия устройства) - выдача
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
4. `history` append-only, дедупликация по `eventId`.
5. Удаление = tombstone `deleted=true` с новым seq; pull доставляет.
6. `cursor < retained_seq` -> `full_resync_required` -> bootstrap;
    гейт действует и для pull, и для push: push с устаревшим `cursor` не
    применяется целиком (CodeRabbit PR #8 round 3).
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
    `TORRENT_METADATA_MISMATCH`. `torrentMediaLinks`: exact duplicate
    add (все поля связи совпадают) идемпотентен - вторая запись не
    создаётся, conflict не возвращается; add с изменёнными
    синхронизируемыми полями связи (`preferred`, `fileIndex`) обновляет
    существующую связь, но приоритет закреплён: устаревший `baseSeq`
    (текущий seq != `baseSeq`) -> `conflict` (правило 3), а
    неустаревший add (без `baseSeq` или `baseSeq` == текущему seq на
    момент коммита) обновляет связь (LWW по seq; `preferred` между
    торрентами одного медиа разрешается по seq, ADR-019) (CodeRabbit
    PR #8 round 22); tombstone-защита правила 11 сохраняется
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
    `progress` и `history` не имеют tombstone (history append-only, правило
    4): при удалении профиля их записи физически удаляются сервером
    (privacy-зачистка), при восстановлении профиля не восстанавливаются -
    каскад применим только к сущностям с tombstone. Сигнал удаления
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

## Контракт `/v1/pairing/*` (QR)

- `POST /v1/pairing/start` (TV, без сессии, rate limit)
  body: `{ deviceName, platform, appVersion }`
  response: `{ pairingId, userCode, pollSecret, expiresAt, qrPayload }`
- `GET /v1/pairing/{pairingId}` (TV polling; TV предъявляет `pollSecret`
  заголовком `X-Pairing-Secret` - механизм гейта CWE-287)
  response: `{ status: pending|approved|expired|cancelled, deviceToken?, accountId?, profileId?, sourceUrl? }`
- `GET /v1/pairing/preview?userCode=<code>` или `?pairingId=<id>`
  (phone/desktop, авторизован, rate limit) - pre-approval lookup
  (CodeRabbit PR #8 round 2): данные pending-пейринга для показа
  пользователю до подтверждения.
  response: `{ pairingId, deviceName, platform, appVersion?, expiresAt }`
  (без секретов; неверный/истёкший код -> `rejected` с кодом)
- `POST /v1/pairing/approve` (phone/desktop, авторизован)
  body: `{ pairingId, profileId, sourceUrl? }` - `pairingId` берётся из
  preview текущего pending-пейринга; `userCode` используется только для
  preview-lookup, approve по голому коду не принимается (подтверждение и
  одобрение привязаны к одному instance, CodeRabbit PR #8 round 2);
  сервер проверяет pairingId с теми же TTL/rate limit/одноразовостью;
  истёкший или чужой pairingId -> `rejected` с кодом.
  response: `{ status, deviceId }`
- `POST /v1/pairing/{pairingId}/cancel` (TV или телефон)
- `DELETE /v1/devices/{deviceId}` - отзыв устройства.
- `GET /v1/devices` - список устройств аккаунта.

QR payload: `omp://pair?v=1&id=<pairingId>&code=<userCode>&api=<host>`;
секретов в QR нет.

Правила:

1. `pairingId` - uuid, `userCode` - 6-8 цифр, TTL 2-5 минут, одноразовый
   (unique index на code только для pending). Bounded reuse кода (CodeRabbit
   PR #8 rounds 3+5): код освобождается, когда его пейринг вышел из
   pending (истёк/отменён/одобрен), и попадает в quarantine - не
   назначается заново, пока не истечёт cooldown не меньше максимального
   TTL пейринга плюс запас (например, 15 минут); после этого код может
   использоваться новым пейрингом; не более одного pending-пейринга на
   код. Quarantine не даёт коду, который показывал один TV, сразу
   привязаться к другому TV (защита от одобрения unintended устройства,
   когда `deviceName`/`platform` сообщает TV и могут быть подставлены под
   другой TV). Reuse сохраняет preview-to-`pairingId` биндинг:
   `preview(code)` возвращает текущий pending pairingId, `approve` требует
   именно его, а preview показывает `expiresAt`, чтобы пользователь
   подтвердил свежесть пейринга.
2. В QR нет пароля/сессии/URL с credentials; `sourceUrl` передаётся только
   после подтверждения на телефоне и проходит SSRF-валидацию (http/https;
   локальные адреса - только как LAN-кандидат).
3. `deviceToken` - отдельный, ограниченный sync-скоуп, revocable; не равен
   refresh token пользователя.
4. `approve` требует валидную сессию; профиль принадлежит аккаунту.
5. Rate limit на start/approve; после N неудач - блокировка.
6. Аудит привязки/отзыва; `pairingId`/`userCode` не логируются в связке с
   accountId.
7. Security-гейты CodeRabbit PR #5 (блокирующие для Phase 3):
   - CWE-287: poll-ответ (`GET /v1/pairing/{pairingId}`) должен быть
     привязан к TV-only секрету (poll secret, выданный в start и не
     попадающий в QR), иначе любой, узнавший pairingId, подменит результат;
     механизм: `pollSecret` в ответе start, TV предъявляет его заголовком
     `X-Pairing-Secret`; polling без валидного секрета -> `rejected`;
   - CWE-319: deviceToken/credentials - только по TLS; политика пересылки
     credentials на редиректах запрещает HTTPS-to-HTTP downgrade с creds.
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

## Retention и privacy

- Tombstones: профили - 30 дней, прочие сущности - 90 дней; tombstones,
  созданные каскадом при удалении профиля, - 30 дней (правило профиля
  приоритетно над правилом сущности, CodeRabbit PR #8); затем purge
  job; `retained_seq` поднимается purge'ом (см. правило 10 выше).
- Удаление аккаунта каскадно удаляет все сущности, устройства и привязки.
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
`user_prefs`, `torrents`, `torrent_media_links`, `sync_seq`, `sync_ops`,
`devices`, `device_pairings`. `seq` выдаётся в транзакции
(`UPDATE sync_seq SET last_seq = last_seq + 1 RETURNING last_seq`);
индексы `(account_id, seq)` на каждой синхронизируемой таблице;
unique-индекс имён профилей case-insensitive среди неудалённых.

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

- ADR-016, ADR-017, ADR-019, ADR-020, ADR-021
- `07-Integrations/TorrServer Integration.md`
- `15-Research/TorrServer Integration.md`
- `docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md`
  (Data Model, Sync Protocol, Pairing Protocol)