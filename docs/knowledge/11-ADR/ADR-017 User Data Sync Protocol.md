---
type: adr
id: ADR-017
status: approved
date: 2026-12-08
decision_owner: spacesarmat (repository owner)
tags: [adr, userdata, sync, privacy]
---

# ADR-017: User Data Sync Protocol

## Status

Approved. Decisions приняты в рамках Phase 0 плана
`docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md`; допущения
владельца приняты как есть 2026-12-08. Amendment 2026-12-30 (ADR-039):
удаление `history`/`progress`, LWW-возрождение `progress`, retention purge
через `deletion_audit` (см. раздел Amendment ниже).

## Context

Пользовательские данные хранятся на устройстве (ADR-016) и должны
синхронизироваться между устройствами одного аккаунта (desktop, mobile, TV
через пейринг). TV-рантаймы не имеют нативных БД-мостов и слабых по памяти
процессов; часть устройств оффлайн. Нужен протокол, детерминированный и
одинаково исполнимый в WebView-рантайме и на backend'е.

## Decision Drivers

- Простота и предсказуемость разрешения конфликтов на TV-классах устройств.
- Оффлайн-работа: локальный outbox + pull по курсору.
- Минимум персональных данных на сервере и в логах.

## Considered Options

- **A. Server-authoritative LWW + outbox + cursor pull** (выбрано): просто,
  детерминированно, переживает оффлайн, одинаково на TV; минус: редкая потеря
  «одновременных» правок, tombstones, полный resync при разрыве курсора.
- **B. Event log / op-based**: аудит и гибкий merge; сложнее компакция и
  реконсиляция.
- **C. CRDT (Automerge/Yjs)**: лучший merge при одновременном редактировании,
  но тяжёлый WASM и память - плохо для Tizen 4.
- **D. P2P (LAN/WebRTC)**: NAT, авторизация, нет эффекта при разных сетях.

## Decision

1. **Server-authoritative LWW + outbox + cursor + tombstones; без CRDT.**
   Сервер - единственный источник истины и единственный выдаёт `seq`.
2. **Протокол покрывает**: профили, прогресс, история, watchlist, библиотека
   торрентов и связи торрент↔медиа; кандидаты в тот же протокол (избранное,
   оценки, списки, prefs) - additive-миграции схемы sync без смены модели.
3. **Контракт** (детали в спецификации Task 0.8):
   - `POST /v1/sync/push` - батч ops `{opId, entity, entityKey, fields, deleted?, intent?, revive?, clientTime, baseSeq?}` + клиентский `cursor`;
     ответы по op'ам: `applied | conflict | rejected` + `cursor`; push с
     `cursor < retained_seq` -> `full_resync_required` (не применяется);
   - `GET /v1/sync/pull?cursor&limit` - изменения + `nextCursor`, `hasMore`;
   - `POST /v1/sync/bootstrap` - полный снапшот (эквивалент `cursor=0`);
     ответ `{snapshot, cursor}` из одного транзакционного среза, клиент
     применяет snapshot и cursor атомарно (CodeRabbit PR #8);
   - `GET /v1/sync/state` - `{cursor, devices, serverTime}`;
   - `WS /v1/events` - только уведомление `userdata.changed {seq}`; источник
     истины - pull, WS не доставляет данные.
4. **Правила применения**: `seq` - единственный порядок (часы клиента -
   информационно); один op = одна сущность; `opId` идемпотентен (повтор
   возвращает тот же `applied_seq`; исключение - progress/history op с
   устаревшим `profileDataEpoch` отклоняется `PROFILE_DATA_STALE_EPOCH`
   и остаётся в удержании, правило 16 spec); LWW по `seq`; устаревшая правка с
   `baseSeq` → `conflict`, клиент принимает серверное значение; `history`
   append-only с дедупликацией по `eventId`, кроме явного delete-op на живую
   строку (ADR-039); `progress` - LWW по `seq`, delete-op ставит
   `deleted=true`, новая запись с актуальным `baseSeq` снимает tombstone
   (ADR-039); удаление = tombstone `deleted=true`
   с новым `seq`; `cursor < retained_seq` → `full_resync_required` → bootstrap;
   неизвестная сущность или неканонический ключ → `rejected` с кодом;
   tombstone-защита: update-op к tombstone-сущности → `rejected TOMBSTONED`,
   если op не является явным повторным добавлением (`revive: true`,
   пользовательское действие) - устаревшая оффлайн-правка не воскрешает
   удалённое (CodeRabbit PR #8). No-resurrection после purge: update-op
   (`intent: 'update'`, по умолчанию, независимо от `baseSeq`) к сущности,
   которой нет на сервере (purged) -> `rejected ENTITY_NOT_FOUND`;
   создание только через `intent: 'add'` - add является
   атомарным create-if-absent на момент коммита: живой записи с тем же
   `entityKey` нет -> создаётся; живая запись с тем же ключом есть ->
   `conflict` (перезапись live-записи - только явное действие
   пользователя: op `update` с `baseSeq` наблюдавшейся записи,
   сверяемым сервером на коммите; CodeRabbit PR #8
   rounds 19-22); исключение - `torrent` и `torrentMediaLinks`: add
   существующего `infohash` сливается с существующей записью по
   ADR-019 (на сервере сливаются media links, дубль не создаётся;
   source-ссылки device-local и на сервере не меняются), а не конфликт;
   exact duplicate media link идемпотентен, изменение полей связи
   (preferred/fileIndex) обновляет связь, устаревший `baseSeq` ->
   `conflict` (правило 3) (CodeRabbit PR #8 rounds 21-22); однако
   устаревший оффлайн add
   после purge создаёт новую запись и может воскресить удалённую
   сущность (принятое ограничение retention vs consistency, spec
   правило 12); push гейтится по `retained_seq`
   (CodeRabbit PR #8 round 3). Revival привязан к tombstone, который видел
   пользователь: revive-op несёт seq tombstone в `baseSeq`; сервер
   применяет revival только при равенстве текущего tombstone seq,
   иначе `rejected STALE_REVIVAL` (CodeRabbit PR #8 round 3).
5. **Device outbox**: ops с `opId` (uuid), ретраи с backoff, `nextAttemptAt`;
   push батчами; локальный `syncState.cursor` двигается только по ответам
   сервера (cursor в ответе push - информационный: двигать курсор дальше
   изменений, не доставленных pull'ом, запрещено - сначала pull
   промежуточных изменений, CodeRabbit PR #8 round 11). Реплей сохраняет последовательные правки одной сущности: после
   применения правки (seq S) последующие правки той же сущности ребейзят
   `baseSeq` на S (CodeRabbit PR #8 round 3). Исключение (CodeRabbit
   PR #8 round 7): revival-op'ы (`revive: true`) не ребейзят - сохраняют
   `baseSeq` наблюдаемого tombstone (иначе retry ранее применённой
   правки дал бы ложный `STALE_REVIVAL`).
6. **Слияние торрентов по `infohash`** и отдельные правила для профилей -
   ADR-019 и ADR-020.

## Consequences

- Простота и TV-совместимость ценой редких потерь «одновременных» правок
  (LWW): пользователь видит серверное значение; для критичных полей (профиль,
  preferred-торрент) подтверждение через UI-конфликт-флоу.
- Полный resync при разрыве курсора (bootstrap) - дорогая операция, редкая.
- Сервер: `seq` per account (транзакционный счётчик), пагинация pull,
  tombstone-retention и purge job.
- Клиентские часы не участвуют в разрешении конфликтов - упрощает отладку.

## Privacy

- История просмотров и библиотека торрентов - персональные данные:
  - retention tombstones: профили 30 дней, прочие сущности 90 дней;
    tombstones, созданные каскадом при удалении профиля, - 30 дней (правило
    профиля приоритетно, CodeRabbit PR #8); `history`/`progress` при удалении
    профиля - 0 дней (физическое удаление, ADR-039); срок и purge - через
    `deletion_audit` (ADR-039), purge job реализован (`Service.PurgeRetention`);
    `retained_seq` поднимается purge'ом в той же транзакции (см. findings
    CodeRabbit PR #5 - фикс в исходном плане до Phase 3);
  - удаление аккаунта каскадно удаляет все сущности и device-привязки;
  - запрет логов с историей/infohash/данными kids-профилей; `userCode`/
    `pairingId` не логируются в связке с accountId;
  - минимизация: magnet/трекеры не синхронизируются по умолчанию; PIN -
    только `pinHash`.
- PIN хешируется Argon2id с солью на аккаунт; сам PIN никогда не синхронизируется
  и не логируется.

## Security and Platform Impact

- Push/pull/bootstrap - только аутентифицированные сессии аккаунта; device
  tokens (ADR-021) с ограниченным скоупом sync-эндпоинтов.
- Rate limit на push/pull per account; защита от лавины ops после resync.
- Сервер валидирует канонические ключи и схемы entity (JSON Schema-контракты
  Phase 1 переиспользуются на backend'е).
- WebView-рантаймы: outbox и курсор в IndexedDB (ADR-016); WS - нативный или
  polyfill-транспорт app-слоя, не ядра sync.

## Implementation / Migration

- Backend-домен `userdata` (План 4): таблицы и `sync_seq`/`sync_ops` по Data
  Model плана; push/pull/bootstrap/WS.
- Клиент: `modules/userdata` sync-engine (План 3): outbox-дрейн, pull-применение,
  две симуляции устройств в тестах (План 3.3).
- Legacy-данные мигрируются в первый личный профиль (ADR-020) и пушатся при
  первом sync.

## Amendment 2026-12-30 (ADR-039, approved)

ADR-039 (Watchlist and History Contract Extensions, редакция 3, approved
2026-12-30) меняет правила удаления для `history`, `progress` и `watchlist`:

- **`history`**: остаётся append-only для обычных событий (повторный `eventId`
  и update живой строки - как раньше). Единственное исключение - явный
  delete-op на живую строку: меняет только `deleted=true` и `seq`, остальные
  поля сохраняет; отсутствующая строка - `rejected ENTITY_NOT_FOUND`, уже
  tombstone - `rejected TOMBSTONED`; revive не вводится.
- **`progress`**: остаётся LWW по `seq`; delete-op меняет только
  `deleted=true` и `seq`; обычная запись в tombstone применяется по LWW
  (без `baseSeq` или с `baseSeq == seq` tombstone) и снимает `deleted=false`
  с новым `seq`; устаревший `baseSeq` даёт `conflict` с tombstone-строкой.
- **`watchlist`**: поля `status` (`added|watching|watched`) и `updatedAt`
  (epoch ms, задаёт клиент, LWW только по `seq`); при update отсутствующие
  поля сохраняют значения строки, add/revive получают defaults; каскадный
  revival восстанавливает прежние `status`/`updatedAt`.
- **Удаление профиля**: `history` и `progress` физически удаляются без
  tombstones и не восстанавливаются при revival (правило 16); `watchlist`
  остаётся в каскаде с `cascade_deleted_by`.
- **Retention**: tombstones `history`/`progress` от очистки - 90 дней,
  обычные `watchlist` - 90 дней, каскадные `watchlist` - 30 дней; при удалении
  профиля `history`/`progress` - 0 дней. Механизм - `deletion_audit`
  (`account_id, entity, seq, at`), без колонки `deleted_at`; purge job
  реализован 2026-12-30, `retained_seq` поднимается им в одной транзакции
  под `lockAccount`. Audit-запись обязательна для каждого tombstone с
  retention, включая push delete-op `history`/`progress` и каскадные
  tombstones профиля.

## Related Documents

- ADR-016 (Device User Data Store), ADR-019 (Torrent Library Sync),
  ADR-020 (User Profiles and Family Screen), ADR-021 (QR Pairing),
  ADR-039 (Watchlist and History Contract Extensions, approved 2026-12-30;
  уточняет правила append-only `history`, tombstone `progress` и retention)
- `docs/superpowers/plans/2026-12-08-torrserver-userdata-sync.md` (Sync
  Protocol, Data Model, План 3-4)
- `06-Backend/User Data and Sync.md` (спецификация, Task 0.8)