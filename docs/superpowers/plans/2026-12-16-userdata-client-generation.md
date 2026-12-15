---
type: plan
status: proposed
date: 2026-12-16
tags: [plan, frontend, userdata, phase-4, privacy, sync, follow-up, client]
---

# Client Wipe Generation Support — Implementation Plan (follow-up PR #47)

## Статус выполнения (live-трекер, обновляется агентом на каждом шаге)

| Фаза | Статус | Результат |
|---|---|---|
| Task 1: Store — meta-ключ `syncGeneration` | ✅ сделано | коммит `a49c371`, +2 теста |
| Task 2: Wire — generation в pull query + персист на страницах | ✅ сделано | коммит `55d06d4`, +3 теста |
| Task 3: Bootstrap wipe-aware — cursor reset + clear outbox | ✅ сделано | коммит `5bd5105`, +4 теста |
| Task 4: Push 409 → `resyncRequired` (не network error) | ✅ сделано | коммит `859cab6`, +3 теста |
| Task 5: Спека + ADR-029 | ✅ сделано | спека: контракт `/v1/sync/*`, правила 6, 12, wipe-секция; ADR-029: Decision п.7, Consequences, Implementation |
| Финал: полный прогон, окончания строк, отчёт | ✅ сделано | 173/173 тестов, typecheck/build/lint чистые, окончания строк проверены |
| push/PR | ✅ сделано | PR #48 (OPEN, MERGEABLE); ветка `feat/phase4-followup-client-generation`, head `6b3a434` |
| Ожидание CI + CodeRabbit/Greptile | ✅ сделано | 6/6 CI зелёные; CodeRabbit review neutral; Greptile success; 4 findings (2×Greptile P1, 2×CodeRabbit Major) |
| Фиксинг findings раунд 1 (generation binding + atomic push snapshot) | ✅ сделано | коммит `5c54f6a`; 4/4 findings исправлены, все 4 треда resolved (CodeRabbit ×2 + Greptile ×2 подтвердили); 179/179 |
| Фиксинг findings раунд 2 (restart-pair + dead wipe test) | ✅ сделано | коммит `89a2d3c`; Greptile P1 (restart-пара (cursor, generation) из одной транзакции) + P2 (тест гонки через `readPushSnapshot`, wipe утверждён закоммиченным); TDD RED→GREEN; 180/180; typecheck/build/lint чистые; все 6 тредов resolved; Greptile Review pass; PR #48 готов к merge — ждёт явного разрешения владельца |

Прогон после Task 4: 173/173 тестов зелёные, typecheck/build/lint чистые.
Прогон после фиксинга findings раунд 1: 179/179 (173 baseline + 6 race-тестов), typecheck/build/lint чистые.
Прогон после фиксинга findings раунд 2: 180/180 (179 + 1 restart-pair тест; dead wipe-тест починен через `readPushSnapshot`), typecheck/build/lint чистые.
Чекбоксы шагов ниже — внутренняя разметка плана; авторитетный статус — эта таблица.

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Закрыть клиентскую часть ADR-029 (CodeRabbit Major PR #47): клиент хранит `wipe_generation` рядом с курсором и несёт его в каждом sync-запросе, чтобы после privacy wipe устройство не зацикливалось на 409 `FULL_RESYNC_REQUIRED` и корректно применяло post-wipe bootstrap. Ключевой баг, который закрывает PR: stale-guard `applyBootstrap` (`response.cursor < cursorBefore` → reject) отклоняет легитимный post-wipe bootstrap (cursor 0 < локальный курсор) — wipe никогда не применяется, цикл 409 бесконечен.

**Architecture:** Generation хранится в meta-ключе `syncGeneration` IndexedDB (миграция не нужна — meta открытый KV), персистится атомарно с курсором в той же транзакции (pull page / bootstrap). Wire: `generation` в теле push, query-параметр pull, опциональное поле во всех трёх ответах (терпимое чтение, missing == 0 — конвенция backend). Bootstrap с generation, ОТЛИЧАЮЩИМСЯ от сохранённого (wipe или расходжение локального состояния) → snapshot заменяет всё, курсор СБРАСЫВАЕТСЯ на `response.cursor` (семантика `cursorReset`, не `max`), pending outbox ОЧИЩАЕТСЯ (решение владельца 2026-12-16: wipe не должен воскрешать удалённые данные через stale outbox — исключение из правила 12, только для wipe-ветки). Push 409 больше не путается с сетевой ошибкой: op'ы не получают attempts/backoff, outcome поднимает `resyncRequired`, bootstrap в раунде делает pull-фаза.

**Tech Stack:** TypeScript (модуль `@omp/userdata` v0.1.0, приватный — ноль внешних потребителей, изменение `SyncApi.pull` безопасно), vitest + fake-indexeddb (реальный `UserDataStore` в тестах, инъекция `SyncApi`-фейков — существующий паттерн). Новых зависимостей нет.

**Spec:** `docs/knowledge/06-Backend/User Data and Sync.md` (контракт `/v1/sync/*`, правило 6, правило 12, секция «Контракт DELETE /v1/userdata»); ADR-029 (клиентская часть — отдельный follow-up, реализация здесь); решение владельца 2026-12-16 (очистка outbox при wipe). Backend-контракт уже в main (PR #47, merge `d75b78a`): `PushRequest.Generation`, `generation` во всех ответах, query-параметр pull, гейты `!=` → 409.

## Global Constraints

- TDD в каждой задаче: сначала падающий тест → реализация → зелёный прогон. Прогон задачи: `npm test` в `modules/userdata` (vitest run) → PASS; весь пакет после каждой задачи.
- Без новых зависимостей; без CI-ослаблений; симуляцию (`simServer.testutil.ts`) НЕ расширять generation-гейтингом (вне scope — e2e-цикл wipe покрыт FakeSyncApi с 409-инъекцией, существующий паттерн `pull.test.ts`); только механическое обновление сигнатуры `SyncApi.pull`.
- Текстовые файлы: UTF-8, без BOM; правки существующих файлов с сохранением окончаний строк (спека — CRLF; модуль — LF).
- Изменение контракта сопровождается обновлением `docs/knowledge/06-Backend/User Data and Sync.md` и ADR-029 в том же PR (правило репозитория).
- Локальные коммиты по шагам задачи — в рамках порученной работы; push/PR/merge — только после явного разрешения владельца. Каждую state-changing git/GitHub-операцию верифицировать через shell.
- Не выдумывать результаты тестов/CI; числа в отчёте — из реальных прогонов.
- Generation НЕ персистить из push-ответа: гейт гарантирует равенство запрос/ответ, а « knowing generation без применённого snapshot» маскировало бы wipe-сигнал (cursor-гейт следующего pull надёжнее).

## Review Focus

- Wipe-bootstrap применяется при ЛЮБОМ курсоре (cursor reset, не max) — ключевой тест: stored gen=0/cursor=7, response {cursor:0, generation:1} → applied, cursor=0, generation=1, данные очищены, outbox очищен.
- Тот же generation + устаревший курсор → stale-guard НЕ сломан (существующие тесты PR #41 — регрессия запрещена).
- Outbox очищается ТОЛЬКО в wipe-ветке (generation != stored); обычный bootstrap (purge-resync, generation равен) outbox не трогает (правило 12).
- Generation персистится атомарно с курсором (одна транзакция) — прерванный bootstrap не оставляет generation от snapshot, не применённого к данным.
- Push 409: attempts/nextAttemptAt не тронуты, op'ы остались pending, `resyncRequired=true`, `networkError=false`; сетевая ошибка по-прежнему инкрементит attempts (без регрессий).
- Терпимое чтение: ответ без `generation` (старый backend) → 0, поведение существующих тестов не меняется.
- `enqueue`, идущий во время wipe-bootstrap, не гонится с clear outbox (transact scope bootstrap содержит 'outbox'; enqueue уже сериализован через 'meta').

---

### Task 1: Store — хранение generation (meta-ключ `syncGeneration`)

**Files:**
- Modify: `modules/userdata/src/store.ts`
- Test: `modules/userdata/src/store.test.ts`

**Interfaces:**
- Consumes: существующий meta-store (`keyPath: 'key'`), паттерн `CURSOR_META_KEY`/`SYNC_STATE_META_KEY`, in-tx хелперы `setCursorInTx`/`readCursorInTx` (store.ts:381-403) — зеркалятся.
- Produces: `const GENERATION_META_KEY = 'syncGeneration'`; `UserDataStore.getGeneration(): Promise<number>` (default 0); `UserDataStore.setGeneration(gen: number): Promise<void>`; `setGenerationInTx(tx, gen)`; `readGenerationInTx(tx, onValue)` (терпимое чтение: не-число → 0). Публичный API через существующий `export *` в index.ts.

- [ ] **Step 1: Write the failing tests** в `store.test.ts` (реальный стор на fake-indexeddb, паттерн существующих cursor-тестов):

```ts
// getGeneration default 0 (ничего не сохранено)
// setGeneration(5) -> getGeneration() === 5; переживает reopen базы
// setGenerationInTx/readGenerationInTx: запись внутри транзакции видна
//   после commit; read внутри той же транзакции возвращает committed value
// (зеркаль existing-тестов setCursorInTx/readCursorInTx, если есть)
```

- [ ] **Step 2: Run tests, verify they fail** (методов нет — compile/TypeError):
  Run: `npm test -- store.test` в `modules/userdata`. Expected: FAIL.

- [ ] **Step 3: Реализация** в `store.ts` рядом с cursor-хелперами (~строка 403): константа + 4 метода/хелпера по образцу cursor (doc-комментарии: generation — server-state рядом с курсором, ADR-029; атомарность с курсором в pull/bootstrap-транзакциях).

- [ ] **Step 4: Run весь пакет:** `npm test` → PASS (существующие тесты не затронуты).

- [ ] **Step 5: Commit** (локальный):

```bash
git add modules/userdata/src/store.ts modules/userdata/src/store.test.ts
git commit -m "feat(userdata): persist wipe generation next to the sync cursor (ADR-029)"
```

---

### Task 2: Wire-контракт — типы + pull шлёт и персистит generation

**Files:**
- Modify: `modules/userdata/src/types.ts` (PushRequest + `generation: number`; PushResponse/PullResponse/BootstrapResponse + `generation?: number`; `SyncApi.pull(cursor, limit, generation)`)
- Modify: `modules/userdata/src/sync/pull.ts` (`pullPending` читает generation и передаёт в `api.pull`; `applyPullPage` персистит `response.generation ?? 0` рядом с `setCursorInTx`)
- Modify (механическое, сигнатура): `src/sync/simServer.testutil.ts`, FakeSyncApi в `src/sync/pull.test.ts`, `src/sync/pushQueue.test.ts`, `src/sync/engine.test.ts`, deviceSync-тестах (если реализуют SyncApi)
- Test: `modules/userdata/src/sync/pull.test.ts`

**Interfaces:**
- Consumes: `store.getGeneration()` (Task 1); backend-контракт (generation в pull-ответе).
- Produces: `SyncApi.pull(cursor: number, limit: number, generation: number)`; generation персистится на каждой pull-странице атомарно с курсором.

- [ ] **Step 1: Write the failing tests** в `pull.test.ts` (FakeSyncApi записывает аргументы вызовов):

```ts
// pullPending передаёт сохранённый generation в api.pull:
//   store.setGeneration(3) до раунда -> api.pull вызван с (cursor, limit, 3)
// applyPullPage персистит response.generation: fake отдаёт generation=7 ->
//   store.getGeneration() === 7 после раунда
// ответ БЕЗ generation (старый backend) -> сохранённый generation не меняется
//   (терпимое чтение: ?? 0)
```

- [ ] **Step 2: Run tests, verify they fail** (сигнатура 2-аргументная / generation не персистится):
  Run: `npm test -- pull.test` → FAIL.

- [ ] **Step 3: Реализация:** типы в `types.ts` (PushRequest.generation обязателен — клиент всегда шлёт; в ответах опционален — терпимое чтение, missing == 0, конвенция backend/спеки); `pullPending`: `const generation = await store.getGeneration()` рядом с чтением курсора (строка ~828), передача в `api.pull` (строка ~836); `applyPullPage`: параметр generation + `setGenerationInTx(tx, generation)` рядом со `setCursorInTx` (строка ~558). Механически обновить все реализации SyncApi (симуляция и фейки — сигнатура +3 аргумент; поведение симуляции НЕ менять: generation игнорируется, ответ без generation → клиент нормализует в 0).

- [ ] **Step 4: Run весь пакет:** `npm test` → PASS (механические обновления не ломают существующие тесты; ответ симуляции без generation → 0 → поведение как раньше).

- [ ] **Step 5: Commit:**

```bash
git add modules/userdata/src/types.ts modules/userdata/src/sync/pull.ts modules/userdata/src/sync/simServer.testutil.ts modules/userdata/src/sync/pull.test.ts modules/userdata/src/sync/pushQueue.test.ts modules/userdata/src/sync/engine.test.ts
git commit -m "feat(userdata): send and persist wipe generation on the pull path (ADR-029)"
```

---

### Task 3: Bootstrap — wipe-aware generation (cursor reset + очистка outbox)

**Files:**
- Modify: `modules/userdata/src/sync/pull.ts` (`applyBootstrap`: чтение generation в транзакции, ветка wipe)
- Modify: `modules/userdata/src/store.ts` (scope транзакции applyBootstrap + 'outbox'; очистка outbox в wipe-ветке)
- Test: `modules/userdata/src/sync/pull.test.ts`

**Interfaces:**
- Consumes: `readGenerationInTx`/`setGenerationInTx` (Task 1); `BootstrapResponse.generation` (Task 2).
- Produces: applyBootstrap: generation != сохранённого → wipe-ветка (snapshot заменяет всё, cursor = response.cursor — СБРАСЫВАНИЕ, не max; outbox.clear(); generation персистится); generation равен → существующая логика (stale-guard + max), outbox не трогается.

- [ ] **Step 1: Write the failing tests** в `pull.test.ts` (сценарий wipe через FakeSyncApi: pullError = UserDataError('FULL_RESYNC_REQUIRED'), bootstrapResponse = {snapshot:{}, cursor:0, generation:1}):

```ts
// КЛЮЧЕВОЙ (закрывает цикл 409, CodeRabbit Major PR #47): stored gen=0,
//   курсор=7 (push-путь или seed), pull -> 409, bootstrap {cursor:0, gen:1}
//   -> applied=true, outcome.cursor === 0 (СБРОС, не max!), store.getGeneration() === 1,
//   syncable-сторы очищены
// wipe-ветка чистит outbox: enqueue op ДО bootstrap -> после раунда outbox пуст
//   (решение владельца 2026-12-16: wipe не воскрешает удалённые данные)
// post-wipe snapshot с данными других устройств применяется: {snapshot:{watchlist:[...]},
//   cursor:5, gen:1}, stored cursor=7 -> применено, cursor === 5 (response.cursor)
// generation РАВЕН + устаревший курсор -> stale-guard по-прежнему отклоняет
//   (регрессия PR #41; ответ без generation при stored 0 -> equal -> guard работает)
// обычный bootstrap (generation равен, курсор не устарел) -> outbox НЕ тронут
//   (правило 12; существующие тесты — регрессия запрещена)
```

- [ ] **Step 2: Run tests, verify they fail** (wipe-bootstrap отклоняется stale-guard'ом — applied=false, cursor не сброшен):
  Run: `npm test -- pull.test` → FAIL (ключевой тест: applied=false вместо true).

- [ ] **Step 3: Реализация** в `applyBootstrap` (pull.ts:678-752):
  1. Scope транзакции: `[...EXPORT_STORES, 'meta', 'outbox']` (enqueue уже сериализован через 'meta'; clear outbox детерминирован: всё, что было в outbox на старте транзакции, очищено; enqueue после commit wipe — выживает).
  2. `readCursorInTx(tx, cursorBefore => readGenerationInTx(tx, generationBefore => { ... }))` — chained-чтение внутри транзакции (паттерн PR #41).
  3. `const responseGeneration = response.generation ?? 0; const wipe = responseGeneration !== generationBefore;`
  4. Stale-guard только при `!wipe`: `if (!wipe && response.cursor < cursorBefore) { appliedCursor = cursorBefore; return; }`.
  5. В wipe-ветке (после clear/записи snapshot): `tx.objectStore('outbox').clear()`; `const cursor = wipe ? response.cursor : Math.max(cursorBefore, response.cursor)`; `setGenerationInTx(tx, responseGeneration)` рядом с `setCursorInTx`.
  6. Doc-комментарий applyBootstrap: wipe-ветка (ADR-029 + решение владельца 2026-12-16: outbox cleared — исключение правила 12 для wipe; cursor reset — семантика cursorReset из секции «Контракт DELETE /v1/userdata»).
  7. `pullPending`: после bootstrap-возврата outcome.cursor = bootstrap.cursor (уже так) — без изменений.

- [ ] **Step 4: Run весь пакет:** `npm test` → PASS (существующие stale-guard тесты не сломаны: ответы без generation → 0 == stored 0 → equal-ветка).

- [ ] **Step 5: Commit:**

```bash
git add modules/userdata/src/sync/pull.ts modules/userdata/src/store.ts modules/userdata/src/sync/pull.test.ts
git commit -m "feat(userdata): apply wipe bootstrap with cursor reset and outbox clear (ADR-029)"
```

---

### Task 4: Push — generation в теле + 409 как resync (не network error)

**Files:**
- Modify: `modules/userdata/src/sync/pushQueue.ts` (generation в push body; catch: `isFullResyncRequired` → resyncRequired, без attempts/backoff; `PushOutcome.resyncRequired`)
- Modify: `modules/userdata/src/sync/engine.ts` (`ok` учитывает `push.resyncRequired`)
- Test: `modules/userdata/src/sync/pushQueue.test.ts`, `modules/userdata/src/sync/engine.test.ts`

**Interfaces:**
- Consumes: `store.getGeneration()` (Task 1); `isFullResyncRequired` (pull.ts, export); backend push-гейт (409 при generation != server).
- Produces: push body `{ deviceId, cursor, generation, ops }`; `PushOutcome.resyncRequired: boolean`; engine `ok=false` при resyncRequired (retry в ближайшем раунде — после bootstrap того же раунда push пройдёт с новым generation).

- [ ] **Step 1: Write the failing tests:**

```ts
// pushQueue.test.ts:
// pushPending шлёт сохранённый generation: store.setGeneration(2) ->
//   fake записал request -> request.generation === 2
// api.push throws UserDataError('FULL_RESYNC_REQUIRED') ->
//   outcome.resyncRequired === true, networkError === false,
//   op'ы НЕ изменились (attempts тот же, nextAttemptAt тот же, все ещё pending)
// сетевая ошибка (обычный Error) -> attempts инкрементится (без регрессии)
// engine.test.ts:
// push resyncRequired -> SyncResult.ok === false; pull при этом ВЫПОЛНЕН
//   (bootstrap в том же раунде — существующий порядок push->pull)
```

- [ ] **Step 2: Run tests, verify they fail** (generation не в body / 409 уходит в network-error ветку):
  Run: `npm test -- pushQueue.test engine.test` → FAIL.

- [ ] **Step 3: Реализация:** `pushQueue.ts`: `const generation = await store.getGeneration()` рядом с чтением курсора (строка ~268); body + `generation` (строка ~273); catch(err): `if (isFullResyncRequired(err))` → outcome с `pushed=ops.length`, `resyncRequired=true`, held из stampHolds, БЕЗ обхода op'ов (attempts не трогаем); иначе — существующая network-ветка. `PushOutcome` + `resyncRequired: boolean` (default false в emptyOutcome). `engine.ts`: `const ok = error === null && push !== null && !push.networkError && !push.resyncRequired`.

- [ ] **Step 4: Run весь пакет:** `npm test` → PASS.

- [ ] **Step 5: Commit:**

```bash
git add modules/userdata/src/sync/pushQueue.ts modules/userdata/src/sync/engine.ts modules/userdata/src/sync/pushQueue.test.ts modules/userdata/src/sync/engine.test.ts
git commit -m "feat(userdata): send generation on push and treat 409 as resync signal (ADR-029)"
```

---

### Task 5: Документация — spec + ADR-029

**Files:**
- Modify: `docs/knowledge/06-Backend/User Data and Sync.md` (CRLF — сохранить окончания строк)
- Modify: `docs/knowledge/11-ADR/ADR-029 Wipe Generation Counter.md`

- [ ] **Step 1: Spec-правка** (`User Data and Sync.md`):
  - секция контракта `/v1/sync/*`: клиент хранит generation рядом с курсором (meta-ключ `syncGeneration`), шлёт в push body и pull query; missing == 0 (терпимое чтение ответов);
  - правило 6 / секция wipe: bootstrap с generation != сохранённого → wipe-ветка: snapshot заменяет всё, курсор СБРАСЫВАЕТСЯ (cursorReset), pending outbox ОЧИЩАЕТСЯ (решение владельца 2026-12-16 — исключение правила 12 только для wipe-ветки; обычный bootstrap outbox не трогает);
  - правило 12: дополнить исключением wipe-ветки bootstrap;
  - push 409 → resyncRequired (не network error; attempts не инкрементится; bootstrap в pull-фазе того же раунда).
- [ ] **Step 2: ADR-029** — Consequences: клиентская часть реализована (follow-up PR, ветка `feat/phase4-followup-client-generation`); решение владельца 2026-12-16 об очистке outbox при wipe зафиксировано в Decision.
- [ ] **Step 3: Commit:**

```bash
git add "docs/knowledge/06-Backend/User Data and Sync.md" "docs/knowledge/11-ADR/ADR-029 Wipe Generation Counter.md"
git commit -m "docs(userdata): client generation support and wipe outbox clear (ADR-029)"
```

---

## Финал

- [ ] Полный прогон: `npm test` в `modules/userdata` → PASS; `npm run typecheck` и `npm run build` → clean.
- [ ] Проверка окончаний строк/кодировки изменённых файлов (спека — CRLF preservation; модуль — LF).
- [ ] Отчёт владельцу (по-русски): результат, файлы, проверки, follow-ups (`/v1/sync/state` п.7; 4.7 legacy-схема; WS `userdata.changed`).
- [ ] Push/PR — только после явного разрешения владельца (после разрешения: пуш, верификация remote-рефа, создание PR по конвенции репозитория, ожидание CodeRabbit/Greptile).