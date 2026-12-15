---
type: adr
id: ADR-029
status: approved
date: 2026-12-15
decision_owner: spacesarmat (repository owner)
tags: [adr, userdata, sync, privacy, wipe]
---

# ADR-029: Wipe Generation Counter — закрытие residual-окна privacy wipe

## Status

Approved 2026-12-15 (владелец, чат: подтверждён дизайн «колонка в sync_seq +
JSON-поля + гейт `!=` + backend-only первым PR + новый ADR-029»). Amend'ит
ADR-017 §3 (контракт push/pull/bootstrap дополняется полем `generation`);
ADR-017 остаётся без изменений в тексте. Реализовано: backend-домен
`internal/userdata` (миграция 0004, bump в `WipeUserData`, гейты Push/Pull,
query-параметр `generation` в `GET /v1/sync/pull`).

## Context

- Privacy wipe (task 4.4, `DELETE /v1/userdata`) сбрасывает `sync_seq` в
  `(0,0)` и удаляет все data-строки аккаунта. Сигнал для остальных устройств
  — гейт верхней границы правила 6 (Greptile PR #46 P1 / CodeRabbit PR #46
  Major): pull/push с `cursor > last_seq` отклоняются 409
  `FULL_RESYNC_REQUIRED`, устройство забутстрапится.
- CodeRabbit PR #46 (Major) зафиксировал остаточное окно (residual window):
  пост-wipe push'и других устройств поднимают `last_seq` обратно вверх. Если
  пост-wipe push'и поднимут `last_seq` не ниже курсора устаревшего устройства
  до его следующего pull, курсорный гейт молча пройдёт: устройство продолжит
  пагинацию, считая пост-wipe ревизии инкрементальными правками своего
  pre-wipe локального состояния (или получит пустую страницу, сохранив
  удалённые локальные строки). Полный сигнал в этом окне требует отдельного
  маркераwipe-события — generation-счётчика.
- Решение владельца 2026-12-15: Per-account счётчик `wipe_generation`,
  wire-расширение sync-контракта, backend-only первым PR.

## Decision Drivers

- Закрыть residual-окно PR #46 полностью: любой device, чья наблюдаемая
  generation устарела относительно сервера, должен получить
  `FULL_RESYNC_REQUIRED` — даже если его курсор случайно sits ниже `last_seq`.
- Backward-compat: клиенты без поля `generation` не должны ломаться до
  первого wipe; после wipe они получают сигнал через существующий путь
  (missing == 0 != серверная generation -> 409 -> bootstrap).
- Минимум нового состояния: счётчик живёт в уже существующей таблице
  `sync_seq`, без новой таблицы и без персональных данных.

## Considered Options

- **A. Generation-счётчик в `sync_seq`** — выбрана (владелец 2026-12-15):
  колонка `wipe_generation bigint NOT NULL DEFAULT 0`, bump только реальным
  wipe, гейт `clientGen != serverGen` -> `FULL_RESYNC_REQUIRED`.
- **B. WS-сигнал wipe (`userdata.changed`)** — отвергнут как самостоятельное
  решение: WS не доставляет данные и не является гарантированным каналом
  (оффлайн-устройства, разрывы соединения); семантика seq события после
  сброса курсора остаётся открытым вопросом task 4.4 (см. spec). WS-сигнал
  может стать УСИЛЕНИЕМ к generation-гейту, но не его заменой.
- **C. Никогда не сбрасывать `seq` (не обнулять `last_seq` при wipe)** —
  отвергнута: против решения владельца п.1 реестра task 4.4 (wipe сбрасывает
  курсор; `cursorReset=true` — контракт 4.4), и не закрывает окно само по
  себе (устройство всё равно держит pre-wipe локальные данные).

## Decision

1. **Колонка `wipe_generation` в `sync_seq`** (миграция
   `0004_wipe_generation.sql`): `bigint NOT NULL DEFAULT 0`, per-account,
   монотонно неубывающая.
2. **Bump только реальным wipe**: `WipeUserData` инкрементирует
   `wipe_generation` только когда wipe действительно изменил состояние
   (upsert с `wipe_generation = wipe_generation + 1` при наличии строк для
   удаления); идемпотентный повтор wipe (нечего удалять) счётчик НЕ поднимает
   (сохраняет идемпотентность 4.4: повторный вызов -> 200, состояние не
   меняется).
3. **Wire-контракт** (amend ADR-017 §3):
   - `POST /v1/sync/push`: тело дополняется полем `generation` — последней
     наблюдавшейся клиентом wipe_generation аккаунта;
   - `GET /v1/sync/pull`: query-параметр `generation` (опциональный; absent
     == 0; garbage/negative -> `400 invalid_generation`);
   - ответы push/pull/bootstrap и ответ wipe (`DELETE /v1/userdata`) несут
     текущую серверную `generation` — клиент обновляет хранящееся значение
     каждым обменом;
   - bootstrap НЕ требует `generation` в запросе: recovery-путь обязан
     всегда succeeding'иться, его ответ только освежает generation клиента.
4. **Гейт `!=`**: push и pull, чей `generation` отличается от серверного
   (устаревший — устройство до wipe; «будущий» — сломанный клиент или
   восстановленная БД), отклоняются ЦЕЛИКОМ `ErrFullResyncRequired` ->
   HTTP 409 + код `FULL_RESYNC_REQUIRED` (транспортная маппинг — обязанность
   handler'а, как и для курсорных гейтов). Push не применяет ни одного op'а.
5. **Backward-compat**: missing `generation` трактуется как 0. До первого
   wipe серверная generation == 0 и поведение старых клиентов не меняется;
   после wipe старый клиент (missing == 0) получает 409 и забирает
   пост-wipe состояние через bootstrap — сигнал доставляется автоматически
   без нового клиентского кода.
6. **Гейты читаются в том же транзакционном снимке**, что и данные: push —
   внутри advisory-lock аккаунта (сериализуется с wipe), pull — внутри
   REPEATABLE READ snapshot страницы; concurrent wipe не может рассинхронить
   гейт и данные.
7. **Клиентская часть** (follow-up, ветка `feat/phase4-followup-
   client-generation`): generation хранится в meta-ключе `syncGeneration`
   рядом с `syncCursor` (миграция не нужна - meta открытый KV), персистится
   атомарно с курсором (каждая pull-страница и bootstrap) и шлётся в push
   body и pull query. Wipe-ветка bootstrap (generation != сохранённой):
   snapshot заменяет всё, курсор СБРАСЫВАЕТСЯ на `response.cursor`
   (post-wipe `last_seq` - единственный truth после wipe; stale-guard
   `response.cursor < cursorBefore` к wipe-ветке НЕ применяется - иначе
   цикл 409 бесконечен, CodeRabbit Major PR #47), pending outbox
   очищается ЦЕЛИКОМ (решение владельца 2026-12-16: stale оффлайн-правки
   не должны воскрешать удалённые пользователем данные - исключение
   правила 12 только для wipe-ветки; обычный bootstrap outbox не трогает).
   Push 409 - resync-сигнал, не сетевая ошибка: op'ы не получают
   attempts/backoff-инфляцию (`resyncRequired` в outcome).
   Привязка generation на клиенте (Greptile P1 + CodeRabbit Major,
   PR #48): apply pull-страницы и bootstrap перечитывает сохранённую
   generation первой и отклоняет ответ нетронутым, если она сместилась,
   пока запрос был в полёте (superseded -> повтор под свежей
   generation); подлинный wipe И server-backup restore внутри одного
   неконкурирующего раунда применяются как прежде. Push читает batch,
   cursor и generation одной store-транзакцией (`readPushSnapshot`).

## Consequences

**Положительно:**
- Residual-окно PR #46 закрыто: любой рассинхрон generation детерминированно
  даёт `FULL_RESYNC_REQUIRED` независимо от значения `last_seq`;
- старые клиенты получают сигнал автоматически (missing == 0), без релиза
  клиентского кода;
- одно лишнее поле в существующей таблице — без новой инфраструктуры.

**Отрицательно / риски:**
- клиентская часть (хранение и отправка `generation` в `modules/userdata`) —
  реализована follow-up'ом (ветка `feat/phase4-followup-client-generation`):
  до его merge клиенты остаются в backward-compat режиме (0 до первого
  wipe, сигнал после);
- восстановление БД из бэкапа со старым `wipe_generation` при более свежих
  клиентах даст «будущую» generation -> 409 -> bootstrap (принято: recovery
  через bootstrap всегда доступен).

## Security and Platform Impact

- Privacy: `wipe_generation` — технический счётчик, НЕ персональные данные;
  в логах и аудите не фигурирует; wipe-аудит (0003) не изменён.
- Платформенного impact нет: изменение только backend-контракта; клиент
  обновляется отдельным follow-up'ом (типы `modules/userdata`).

## Implementation / Migration

- Миграция `backend/migrations/0004_wipe_generation.sql` (additive,
  `ALTER TABLE sync_seq ADD COLUMN ... DEFAULT 0`).
- Backend: bump в `WipeUserData` (privacy.go), хелпер `wipeGenerationFor`
  (sync.go), гейты Push/Pull + поля wire-структур (sync.go), query-параметр
  `generation` в `handlePull` (handler.go); тесты `generation_test.go`
  (bump-семантика, residual-window e2e, stale-generation reject,
  backward-compat, HTTP-параметр).
- Клиент (`modules/userdata`, follow-up): хранение generation (meta-ключ
  `syncGeneration`, `getGeneration`/`setGeneration` + in-tx хелперы),
  отправка в push body и pull query, персист с курсором на каждой
  pull-странице; wipe-ветка bootstrap (cursor reset + clear outbox в одной
  транзакции - решение владельца 2026-12-16); push 409 -> `resyncRequired`
  без backoff-инфляции op'ов.

## Открытые вопросы

- WS `userdata.changed` при wipe (task 4.4): остаётся открытым — generation
  закрывает доставку сигнала на следующем sync-обмене, но мгновенный push-
  трейджер всем живым устройствам требует решения по семантике seq события
  после сброса курсора.

## Related Documents

- ADR-017 (User Data Sync Protocol) — §3 контракт push/pull/bootstrap,
  amend'ится этим ADR.
- ADR-016 (Device User Data Store) — клиентское хранение sync-состояния.
- `06-Backend/User Data and Sync.md` — контракт `/v1/sync/*`, правило 6,
  секция «Контракт `DELETE /v1/userdata`».
- PR #46 (spacesarmat/omp-v.2) — residual window, CodeRabbit Major /
  Greptile P1.
- [[11-ADR/Decision Log|Decision Log]].