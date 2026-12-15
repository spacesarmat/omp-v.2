---
type: plan
status: proposed
date: 2026-12-15
tags: [plan, backend, userdata, phase-4, privacy, sync, follow-up]
---

# Wipe Generation Counter — Implementation Plan (follow-up PR #46)

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Закрыть остаточное окно PR #46 (CodeRabbit Major): после privacy wipe пост-wipe push'и могут поднять `last_seq` выше stale-курсора устройства до его следующего pull, и гейт `cursor > last_seq` молча пройдёт — устройство потеряет ревизии и не получит сигнал full-resync. Вводится per-account `wipe_generation`: монотонный счётчик, растущий только на реальный wipe; клиент несёт generation, который видел последним; несовпадение → `FULL_RESYNC_REQUIRED` (409).

**Architecture:** Колонка `wipe_generation` в существующей таблице `sync_seq` (миграция 0004). Wipe инкрементит её только когда реально изменил состояние (идемпотентный повторный wipe — нет). Sync-контракт: push body и pull query получают поле `generation`; все три ответа (push/pull/bootstrap) плюс wipe-ответ его возвращают. Гейт `clientGeneration != serverGeneration` → `ErrFullResyncRequired` в Push и Pull, читается под тем же advisory-lock (push) / RR-snapshot (pull), что и курсорные гейты. Старый клиент, не шлющий generation, трактуется как 0: до первого wipe поведение не меняется, после wipe получает 409 (путь bootstrap уже реализован на клиенте и заменяет локальные данные).

**Tech Stack:** Go (toolchain 1.27.5), pgx v5.13.0, PostgreSQL 17 (testcontainers), существующий тест-скаффолдинг пакета `internal/userdata` (миграции применяются все по порядку — service_test.go). Новых зависимостей нет.

**Spec:** `docs/knowledge/06-Backend/User Data and Sync.md` (контракт `/v1/sync/*`, правило 6, секция «Контракт DELETE /v1/userdata»); ADR-017 §3 (контракт sync-протокола, amend'ится новым ADR-029); решение владельца 2026-12-15 (дизайн подтверждён: колонка в sync_seq + JSON-поля + гейт `!=` + backend-only первым PR + новый ADR-029).

## Global Constraints

- TDD в каждой задаче: сначала падающий тест → реализация → зелёный прогон. Прогон задачи: `cd backend && go test ./internal/userdata -count=1 -timeout 300s` → PASS.
- Без новых зависимостей; без CI-ослаблений.
- Текстовые файлы: UTF-8, без BOM; существующие файлы (CRLF) — правки с сохранением окончаний строк; gofmt проверять через LF-копию (паттерн PR #46).
- Изменение контракта сопровождается обновлением `docs/knowledge/06-Backend/User Data and Sync.md` и ADR в том же PR (правило репозитория).
- Локальные коммиты по шагам задачи — в рамках порученной работы; push/PR/merge — только после явного разрешения владельца. Каждую state-changing git/GitHub-операцию верифицировать через shell.
- Не выдумывать результаты тестов/CI; числа в отчёте — из реальных прогонов.
- WS-событие `userdata.changed` при wipe остаётся отдельным открытым вопросом (вне scope этой задачи).

## Review Focus

- Wipe пустого аккаунта (нет `sync_seq`-строки, нет данных) НЕ создаёт строку и НЕ bump'ит generation — идемпотентность 4.4 сохраняется (тест 1.2 покрывает заодно повторный wipe).
- Второй реальный wipe (после пост-wipe push'ей) bump'ит generation снова (1 → 2) — каждый реальный wipe是新 событие (тест 1.3).
- Старый клиент (без `generation`) на аккаунте без wipe'ей ведёт себя ровно как до изменения — ноль регрессий существующих тестов (тест 2.4 + весь существующий пакет).
- Push с устаревшим generation не применяет НИ ОДНОГО op'а (whole-batch rejection, как курсорные гейты) (тест 2.2).
- Generation читается в том же lock/snapshot, что и курсорные гейты: конкурентный wipe не может вклиниться между чтением generation и commit (тест 2.1 — e2e residual window; placement-гейтов фиксирует review).
- Мусорный/отрицательный `generation` query-параметр → 400 `invalid_generation`, не 500 (тест 3.1).

---

### Task 1: Миграция 0004 + wipe bump'ит generation

**Files:**
- Create: `backend/migrations/0004_wipe_generation.sql`
- Modify: `backend/internal/userdata/privacy.go` (WipeResult + WipeUserData)
- Modify: `backend/internal/userdata/sync.go` (добавить хелпер `wipeGenerationFor` — используется Task 2)
- Test: `backend/internal/userdata/generation_test.go` (create)

**Interfaces:**
- Consumes: `lockAccount`, `insertDeletionAudit`, `wipeTables`, `changed`-логика 4.4 (privacy.go); `seedWipeTables`, `countRows`, `newSvc`, `newUUID`, `mustExec` (существующие тест-хелперы).
- Produces: колонка `sync_seq.wipe_generation bigint NOT NULL DEFAULT 0`; `WipeResult{Deleted bool, CursorReset bool, Generation int64}` (поле `generation` в JSON); `WipeUserData` возвращает актуальный generation аккаунта после вызова; `func wipeGenerationFor(ctx context.Context, tx pgx.Tx, accountID uuid.UUID) (int64, error)` — как `lastSeqFor` (ErrNoRows → 0), определяется в sync.go рядом с `lastSeqFor`.

- [ ] **Step 1: Write the failing tests** в `generation_test.go`:

```go
// TestWipeBumpsGenerationExactlyOnce: seedWipeTables (sync_seq 7,3 + данные)
// -> WipeUserData -> SELECT wipe_generation из sync_seq == 1, last_seq == 0,
// retained_seq == 0; повторный WipeUserData -> wipe_generation всё ещё 1
// (идемпотентность: ни второго bump, ни второй audit-строки - проверяется
// countRows deletion_audit entity='userdata').
// TestWipeEmptyAccountNoBump: свежий аккаунт (нет sync_seq-строки) ->
// WipeUserData -> SELECT count(*) FROM sync_seq WHERE account_id == 0
// (строка НЕ создаётся), WipeResult.Generation == 0.
// TestWipeAfterPostWipePushBumpsAgain: push (last_seq=2) -> wipe (gen=1) ->
// push с Generation=1 (last_seq=3) -> wipe -> wipe_generation == 2.
```

- [ ] **Step 2: Run tests, verify they fail** (колонки нет / поля нет):

Run: `cd backend && go test ./internal/userdata -run TestWipe -count=1`
Expected: FAIL (compile error: unknown field Generation / column wipe_generation).

- [ ] **Step 3: Миграция** `backend/migrations/0004_wipe_generation.sql` — стиль комментария как в 0003 (источники, семантика):

```sql
ALTER TABLE sync_seq ADD COLUMN wipe_generation bigint NOT NULL DEFAULT 0;
```

плюс заголовок: per-account счётчик, монотонный, raised ONLY реальным wipe (идемпотентный повтор — нет); клиент несёт last-seen generation; несовпадение → FULL_RESYNC_REQUIRED (ADR-029, закрывает residual window CodeRabbit PR #46 Major).

- [ ] **Step 4: Реализация в privacy.go:**

`WipeResult` += `Generation int64 \`json:"generation"\``. В `WipeUserData` блок `if hasSeqRow { UPDATE sync_seq SET last_seq=0, retained_seq=0 ... }` заменить на upsert, выполняемый ТОЛЬКО при `changed` (сохраняет идемпотентность и отсутствие строки у пустого аккаунта):

```sql
INSERT INTO sync_seq (account_id, last_seq, retained_seq, wipe_generation)
VALUES ($1, 0, 0, 1)
ON CONFLICT (account_id)
DO UPDATE SET last_seq = 0, retained_seq = 0,
              wipe_generation = sync_seq.wipe_generation + 1
RETURNING wipe_generation
```

Сканировать `RETURNING wipe_generation` в результат. Когда `changed == false` — generation результата читать через хелпер `wipeGenerationFor` (он же определяется в этом Task 1 — см. Files/Interfaces выше), чтобы повторный wipe возвращал актуальный generation (1), а не 0. Обновить doc-комментарии WipeUserData и шапки privacy.go (owner decisions + generation).

- [ ] **Step 5: Run tests + весь пакет:**

Run: `cd backend && go test ./internal/userdata -count=1 -timeout 300s`
Expected: PASS (существующие wipe-тесты не должны сломаться: пустой аккаунт — TestWipeRateLimitReturns429 делает 2 wipe'а без данных → 200, строка не создаётся).

- [ ] **Step 6: Commit** (только локальный):

```bash
git add backend/migrations/0004_wipe_generation.sql backend/internal/userdata/privacy.go backend/internal/userdata/generation_test.go
git commit -m "feat(userdata): bump wipe_generation on privacy wipe (ADR-029)"
```

---

### Task 2: Generation-гейты в sync-сервисе + wire-структуры

**Files:**
- Modify: `backend/internal/userdata/sync.go` (wire-структуры, хелпер, гейты, doc-комментарии ErrFullResyncRequired)
- Modify: все тесты, вызывающие `svc.Pull(` (~20 мест: handler_test.go, privacy_test.go, pushpull_test.go) — добавить аргумент generation
- Modify: `backend/internal/userdata/privacy_test.go` (TestStaleCursorAfterWipeRequiresFullResync — boundary-секция)
- Test: `backend/internal/userdata/generation_test.go` (дополнить)

**Interfaces:**
- Consumes: `wipe_generation` колонка (Task 1); `WipeUserData`; существующие `retainedSeqFor`/`lastSeqFor`/`lockAccount`.
- Produces:
  - `func wipeGenerationFor(ctx context.Context, tx pgx.Tx, accountID uuid.UUID) (int64, error)` — как `lastSeqFor` (ErrNoRows → 0);
  - `PushRequest.Generation int64 \`json:"generation"\``;
  - `PushResponse.Generation int64 \`json:"generation"\``;
  - `PullResponse.Generation int64 \`json:"generation"\``;
  - `BootstrapResponse.Generation int64 \`json:"generation"\``;
  - `func (s *Service) Pull(ctx context.Context, accountID uuid.UUID, cursor int64, limit int, generation int64) (PullResponse, error)` — новая сигнатура (generation последний параметр).

- [ ] **Step 1: Write the failing tests** в `generation_test.go`:

```go
// TestResidualWindowClosedByGeneration (КЛЮЧЕВОЙ e2e, residual window PR #46):
// 1. seedWipeTables-like push-путь: аккаунт с last_seq=3 (push'ами или seed);
// 2. WipeUserData (gen -> 1, last_seq -> 0);
// 3. push с Generation=1, Cursor=0, 4 distinct ops -> last_seq=4 (пост-wipe push,
//    имитация устройства C);
// 4. Pull(ctx, account, 3, 10, 0) -> ErrFullResyncRequired  <- старый курсор
//    3 <= last_seq 4, курсорный гейт молча прошёл бы; ловит generation;
// 5. Pull(ctx, account, 3, 10, 1) -> err == nil (осведомлённое устройство
//    получает пост-wipe ревизию seq=4).
// TestPushStaleGenerationRejected: после wipe push {Cursor:0, Generation:0,
// 1 op} -> ErrFullResyncRequired И countRows(user_watchlist)==0 (whole-batch);
// push {Generation:1} -> applied.
// TestGenerationZeroBackwardCompat: свежий аккаунт - push без Generation
// (0) -> applied; Pull(...,0) -> ok. После wipe: Pull(ctx, account, 0, 10, 0)
// -> ErrFullResyncRequired (старый клиент получает сигнал).
// TestSyncResponsesCarryGeneration: push resp.Generation==0 (до wipe);
// после wipe: bootstrap resp.Generation==1; pull(gen=1).Generation==1;
// push(gen=1).Generation==1.
```

- [ ] **Step 2: Run tests, verify they fail** (сигнатура Pull ещё 4-аргументная / полей нет):

Run: `cd backend && go test ./internal/userdata -run 'Generation|Residual' -count=1`
Expected: FAIL (compile).

- [ ] **Step 3: Реализация в sync.go:**

1. Хелпер `wipeGenerationFor` уже существует (создан в Task 1 рядом с `lastSeqFor`) — использовать как есть.
2. Wire-структуры: добавить `Generation int64 \`json:"generation"\`` в PushRequest, PushResponse, PullResponse, BootstrapResponse (по одному полю в каждую; JSON-ключ `generation`).
3. `Push`: после гейта `req.Cursor > last` (внутри advisory-lock) — `gen, err := wipeGenerationFor(...)`; `if req.Generation != gen { return PushResponse{}, ErrFullResyncRequired }`. Чтение `last_seq` перед commit расширить до `SELECT last_seq, wipe_generation FROM sync_seq WHERE account_id = $1` и заполнить `PushResponse.Generation` (тот же паттерн игнора ErrNoRows, строка гарантированно есть после commit'а ops).
4. `Pull`: новая сигнатура `(..., cursor int64, limit int, generation int64)`; после гейта `cursor > last` (внутри RR-snapshot) — гейт `generation != serverGen` → `ErrFullResyncRequired`; `PullResponse.Generation = serverGen`.
5. `Bootstrap`: в том же RR-transaction `gen, err := wipeGenerationFor(...)`; `BootstrapResponse.Generation = gen`.
6. Doc-комментарии: `ErrFullResyncRequired` дополнить третьим основанием (generation mismatch, ADR-029); комментарии Push/Pull про гейты — дополнить generation-гейтом.

- [ ] **Step 4: Обновить все вызовы `svc.Pull(`** — добавить `, 0` последним аргументом (~20 мест, grep: `svc\.Pull\(`). Отдельно `TestStaleCursorAfterWipeRequiresFullResync` (privacy_test.go:588): boundary-секция (строки ~614-632) теперь моделирует устройство, ОСВЕДОМЛЁННОЕ о wipe: pull `svc.Pull(ctx, account, 0, 100, 1)` и push `Generation: 1`; обновить комментарий (семантика: курсор 0 И актуальный generation проходят). Первая секция (stale cursor 7) — оставить как есть, но pull теперь `svc.Pull(ctx, account, 7, 10, 0)` (409 по-прежнему, теперь и по generation тоже).

- [ ] **Step 5: Run весь пакет:**

Run: `cd backend && go test ./internal/userdata -count=1 -timeout 300s`
Expected: PASS.

- [ ] **Step 6: Commit** (локальный):

```bash
git add backend/internal/userdata/sync.go backend/internal/userdata/generation_test.go backend/internal/userdata/handler_test.go backend/internal/userdata/privacy_test.go backend/internal/userdata/pushpull_test.go
git commit -m "feat(userdata): reject sync ops with stale wipe generation (ADR-029)"
```

---

### Task 3: HTTP-параметр generation + ADR-029 + spec

**Files:**
- Modify: `backend/internal/userdata/handler.go` (handlePull: query-параметр `generation`)
- Test: `backend/internal/userdata/generation_test.go` (HTTP-тесты через testServer)
- Create: `docs/knowledge/11-ADR/ADR-029 Wipe Generation Counter.md`
- Modify: `docs/knowledge/06-Backend/User Data and Sync.md`

**Interfaces:**
- Consumes: `Service.Pull(..., generation)` (Task 2); `PushRequest.Generation` (Task 2); testServer-скаффолдинг (`newTestServerLimits`, `ts.handler`, `ts.token`).
- Produces: `GET /v1/sync/pull?generation=N` (опциональный; absent/negative/garbage → 400 `invalid_generation`); ADR-029; обновлённый spec.

- [ ] **Step 1: Write the failing HTTP tests** в `generation_test.go`:

```go
// TestPullGenerationQueryParam: через ts.handler:
// - push (gen0) -> DELETE /v1/userdata (200) ->
//   GET /v1/sync/pull?cursor=0&generation=0     -> 409 FULL_RESYNC_REQUIRED;
//   GET /v1/sync/pull?cursor=0&generation=1     -> 200;
//   GET /v1/sync/pull?cursor=0                  -> 409 (absent == 0);
//   GET /v1/sync/pull?generation=abc            -> 400 invalid_generation;
//   GET /v1/sync/pull?generation=-1             -> 400 invalid_generation;
//   GET /v1/sync/pull?cursor=0&generation=1     -> 200, тело содержит
//   "generation":1.
```

- [ ] **Step 2: Run, verify fail** (параметр ещё не парсится → generation=0 всегда → case `generation=1` даёт 409).

Run: `cd backend && go test ./internal/userdata -run TestPullGenerationQueryParam -count=1`

- [ ] **Step 3: Реализация в handlePull** (зеркально парсингу cursor):

```go
generation := int64(0)
if raw := q.Get("generation"); raw != "" {
    n, err := strconv.ParseInt(raw, 10, 64)
    if err != nil || n < 0 {
        writeError(w, http.StatusBadRequest, "invalid_generation")
        return
    }
    generation = n
}
```

и передать в `h.svc.Pull(r.Context(), accountID, cursor, limit, generation)`.

- [ ] **Step 4: Run весь пакет + gofmt** (через LF-копии, паттерн PR #46).

Run: `cd backend && go test ./internal/userdata -count=1 -timeout 300s` → PASS; gofmt clean.

- [ ] **Step 5: ADR-029** `docs/knowledge/11-ADR/ADR-029 Wipe Generation Counter.md` — формат ADR-028 (frontmatter: type: adr, id: ADR-029, status: approved, date: 2026-12-15, decision_owner: spacesarmat, tags). Содержание: Context (остаточное окно PR #46, CodeRabbit Major, решение владельца 2026-12-15); Considered Options (A: generation-счётчик — выбран; B: WS-сигнал wipe — отвергнут, открытым вопросом 4.4; C: никогда не сбрасывать seq — отвергнут, против решения п.1 реестра 4.4); Decision (колонка wipe_generation; bump только на реальный wipe; wire: generation в push/pull-запросах и во всех ответах + wipe-ответ; гейт `!=` → 409 FULL_RESYNC_REQUIRED; missing == 0; bootstrap не требует generation в запросе); amend'ит ADR-017 §3 (контракт push/pull/bootstrap дополняется полем generation); Consequences (старые клиенты получают сигнал автоматически через существующий bootstrap-путь; клиентская часть — хранение/отправка generation — отдельный follow-up в modules/userdata); Privacy (generation — не персональные данные); Related (ADR-017, spec, PR #46).

- [ ] **Step 6: Spec `docs/knowledge/06-Backend/User Data and Sync.md`** (правка существующего CRLF-файла — байтовый протокол, preserve CRLF/BOM):
  - секция контракта `/v1/sync/*`: push body + `generation`; pull query + `generation` (400 invalid_generation); ответы push/pull/bootstrap + `generation`;
  - правило 6 (~строка 230): дополнить generation-гейтом (третье основание FULL_RESYNC_REQUIRED);
  - секция «Контракт DELETE /v1/userdata» (~668): wipe bump'ит `wipe_generation` только на реальный change; ответ `{"deleted":true,"cursorReset":true,"generation":N}`; гейт несовпадения generation → 409; backward-compat (missing == 0, старый клиент получает сигнал); миграция 0004;
  - открытый вопрос про остаточное окно (~708-717): ЗАКРЫТ — реализован generation-счётчик (ADR-029); вопрос про WS `userdata.changed` остаётся открытым;
  - Follow-up: клиентская часть (modules/userdata: хранение и отправка generation) — отдельная задача.

- [ ] **Step 7: Commit** (локальный):

```bash
git add backend/internal/userdata/handler.go backend/internal/userdata/generation_test.go "docs/knowledge/11-ADR/ADR-029 Wipe Generation Counter.md" "docs/knowledge/06-Backend/User Data and Sync.md"
git commit -m "docs(adr): ADR-029 wipe generation counter + sync contract update"
```

---

## Финал

- [ ] Полный прогон: `cd backend && go test ./internal/userdata -count=1 -timeout 300s` → PASS; `go build ./...` и `go vet ./...` → clean.
- [ ] Отчёт владельцу (по-русски): результат, файлы, проверки, follow-ups (клиентская часть generation; WS userdata.changed; `/v1/sync/state` п.7; 4.7 legacy-схема).
- [ ] Push/PR — только после явного разрешения владельца (после разрешения: пуш, верификация remote-рефа, создание PR по конвенции репозитория, ожидание CodeRabbit/Greptile).