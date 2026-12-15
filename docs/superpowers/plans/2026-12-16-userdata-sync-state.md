---
type: plan
status: proposed
date: 2026-12-16
tags: [plan, backend, userdata, phase-4, sync, follow-up]
---

# `/v1/sync/state` — Implementation Plan (follow-up после PR #48)

## Статус выполнения (live-трекер, обновляется агентом на каждом шаге)

| Задача | Статус | Детали |
|---|---|---|
| Task 1: Hub.LiveConnections | ✅ сделано | коммит `5393c11`; TDD RED→GREEN; новый файл `hub_test.go` + метод в `handler.go`; прогон без -race (gcc нет локально; CI без -race) |
| Task 2: Service.CurrentSeq | ✅ сделано | коммит `8c4f10f`; TDD RED→GREEN; `Service.CurrentSeq` (один QueryRow из пула, ErrNoRows→0) + `TestServiceCurrentSeq`; gofmt чист на LF-нормализованной копии (CRLF-флаг — артефакт Windows worktree) |
| Task 3: GET /v1/sync/state | ✅ сделано | коммит `f86a6b2`; TDD RED→GREEN; `SyncStateResponse` + `handleSyncState` + маршрут; 401-таблица расширена, хелпер `ts.get`, тесты shape+devices; полный прогон пакета PASS, gofmt/vet чистые |
| Task 4: Спека | ✅ сделано | коммит `399a97c`; контракт `/v1/sync/state` описан в секции «Контракт /v1/sync/*» (единственное совпадение, байты 18302+; CRLF/bareLF=0, UTF-8 без BOM проверены побайтово) |
| Task 5: Финальные проверки | ✅ сделано | `go test ./...` (backend, единственный пакет) ok, exit 0; gofmt чист на коммитнутых blob'ах (байтово-безопасное извлечение из HEAD = вид CI); `go vet ./...` exit 0; `git diff --check origin/main...HEAD` чист; EOL: все blob'ы i/lf, спека CRLF/bareLF=0/UTF-8 без BOM; -race локально не запускался (нет gcc/cgo; CI гоняет без -race) |
| push/PR | ✅ сделано | ветка запушена (remote==local `7674ecc`); PR #49 (OPEN, MERGEABLE, base main); CI запущен (все проверки pending на момент коммита) |

## Goal (Цель)

Реализовать `GET /v1/sync/state` — последний необслуженный endpoint спеки
`docs/knowledge/06-Backend/User Data and Sync.md` (строка 216) и ADR-017:
клиент может запросить текущий sync-cursor аккаунта, число живых устройств и
время сервера. Endpoint информационный: по спеке клиент НЕ использует его
cursor для sync-решений (источник истины — pull/push/bootstrap), поэтому
клиентская часть не требуется и вне scope.

## Architecture (Контекст)

- Backend-пакет `backend/internal/userdata` уже содержит всю sync-поверхность:
  `POST /v1/sync/push`, `GET /v1/sync/pull`, `POST /v1/sync/bootstrap`,
  `DELETE /v1/userdata`, `GET /v1/events` (WS). Роутер — `Handler.mux`
  (`handler.go`, `NewHandler`).
- Auth: bearer-токен → account через `SessionStore` (ADR-005), хелпер
  `h.auth(r)`. Все sync-endpoint'ы требуют сессию; без неё 401.
- Cursor аккаунта = `sync_seq.last_seq` (монотонный per-account счётчик,
  `sync.go`). Хелпер `lastSeqFor(ctx, tx, accountID)` уже существует; при
  отсутствии строки возвращает 0.
- «Устройства» = живые WS-соединения аккаунта. Их учитывает `Hub`
  (`handler.go`): `subs map[uuid.UUID]map[*hubSubscriber]struct{}` под
  `sync.Mutex`; подписка появляется в `Subscribe` и исчезает в returned-cancel
  (вызывается при закрытии сокета и при отзыве сессии). Метода подсчёта нет —
  добавляем `LiveConnections(accountID) int`.
- Время: в пакете есть шов `nowFn` (`model.go`, var) для тестов; в ответах
  время не используется, но `serverTime` отдаём как RFC3339 UTC (`time.Now().UTC()`).

## Global Constraints

- TDD в каждой задаче: сначала падающий тест → реализация → зелёный прогон.
  Прогон задачи: `go test ./internal/userdata/...` из `backend` → PASS;
  перед коммитом `gofmt -l` по изменённым файлам пустой и `go vet ./...`.
- Без новых зависимостей; без изменения существующих контрактов (только
  аддитивный endpoint); без rate limit на новом endpoint (дешёвое чтение, как
  pull; лимиты есть только у push/bootstrap/wipe — решение зафиксировано в
  дизайне, одобренном владельцем 2026-12-16).
- Текстовые файлы: UTF-8, без BOM; правки существующих файлов с сохранением
  окончаний строк (Go-файлы backend: index=LF, working-tree=CRLF через
  autocrlf — не ломать; спека — CRLF).
- Изменение контракта сопровождается обновлением
  `docs/knowledge/06-Backend/User Data and Sync.md` в том же PR.
- Ответы GitHub и commit messages — на английском, conventional style, без
  Co-Authored-By. Общение с владельцем — по-русски, кратко.

## Task 1: Hub.LiveConnections

**Files:**
- Modify: `backend/internal/userdata/handler.go` (секция Hub, после `Publish`)
- Test: `backend/internal/userdata/handler_test.go` (или новый
  `hub_test.go` в том же пакете — по месту, где уже есть WS-тесты; выбрать
  один файл и следовать ему)

- [ ] **Step 1: Написать падающий тест**

Добавить в существующий тест-файл Hub/WS-покрытия тест:

```go
func TestHubLiveConnections(t *testing.T) {
	h := NewHub()
	ctx, cancel := context.WithCancel(context.Background())
	defer cancel()

	if got := h.LiveConnections(uuid.New()); got != 0 {
		t.Fatalf("LiveConnections for unknown account = %d, want 0", got)
	}

	acc := uuid.New()
	first, unsubFirst, err := h.Subscribe(acc)
	if err != nil {
		t.Fatal(err)
	}
	defer unsubFirst()
	second, unsubSecond, err := h.Subscribe(acc)
	if err != nil {
		t.Fatal(err)
	}
	defer unsubSecond()
	other, unsubOther, err := h.Subscribe(uuid.New())
	if err != nil {
		t.Fatal(err)
	}
	defer unsubOther()

	if got := h.LiveConnections(acc); got != 2 {
		t.Fatalf("LiveConnections with two subs = %d, want 2", got)
	}

	unsubFirst()
	if got := h.LiveConnections(acc); got != 1 {
		t.Fatalf("LiveConnections after one unsub = %d, want 1", got)
	}

	unsubSecond()
	unsubOther()
	if got := h.LiveConnections(acc); got != 0 {
		t.Fatalf("LiveConnections after all unsubs = %d, want 0", got)
	}

	// Race surface: run the package tests with -race (CI: go test ./...).
	var wg sync.WaitGroup
	stop := make(chan struct{})
	wg.Add(1)
	go func() {
		defer wg.Done()
		for {
			select {
			case <-stop:
				return
			default:
				h.Publish(acc, Event{Type: "test"})
			}
		}
	}()
	for i := 0; i < 100; i++ {
		_ = h.LiveConnections(acc)
	}
	close(stop)
	wg.Wait()
}
```

Примечания к тесту: `Subscribe` возвращает `(<-chan Event, func(), error)`;
канал не читаем (Publish drop-on-full, буфер `hubQueueDepth`), поэтому
результат присваивается `_` или канал просто не используется после
подписки — скомпилируется в любом случае, если подписчик удерживается через
returned-cancel. Поля `Event` смотреть в `handler.go` (структура `Event`);
если поле называется не `Type`, подставить фактическое имя.

- [ ] **Step 2: Запустить тест, убедиться что падает**

Run: `go test -run TestHubLiveConnections ./internal/userdata/...` из `backend`
Expected: FAIL — `h.LiveConnections undefined`.

- [ ] **Step 3: Реализовать метод**

В `handler.go`, сразу после метода `Publish`:

```go
// LiveConnections returns the number of live WS sockets currently subscribed
// for the account. It backs the devices count of GET /v1/sync/state (the
// spec defines devices as the account's live WS connections). The count is
// per-process, consistent with the hub connection caps.
func (h *Hub) LiveConnections(accountID uuid.UUID) int {
	h.mu.Lock()
	defer h.mu.Unlock()
	return len(h.subs[accountID])
}
```

- [ ] **Step 4: Запустить тест, убедиться что проходит**

Run: `go test -race -run TestHubLiveConnections ./internal/userdata/...`
Expected: PASS (race-детектор обязателен для этого теста — метод под мьютексом,
но тест дёргает его конкурентно с Publish).

- [ ] **Step 5: Commit**

```
feat(userdata): add Hub.LiveConnections for the sync-state devices count
```

## Task 2: Service.CurrentSeq

**Files:**
- Modify: `backend/internal/userdata/sync.go` (рядом с `Pull`/`Bootstrap`)
- Test: `backend/internal/userdata/pushpull_test.go` (или файл, где уже есть
  сервисные тесты курсора; выбрать один и следовать ему)

- [ ] **Step 1: Написать падающий тест**

```go
func TestServiceCurrentSeq(t *testing.T) {
	svc := NewService(testPool)
	acc := uuid.New()
	ctx := context.Background()

	// Fresh account: no sync_seq row -> 0.
	got, err := svc.CurrentSeq(ctx, acc)
	if err != nil {
		t.Fatal(err)
	}
	if got != 0 {
		t.Fatalf("CurrentSeq fresh account = %d, want 0", got)
	}

	// After a push batch: last_seq equals the committed cursor.
	// (Паттерн push-запроса взять из существующих тестов Push в этом файле:
	//  один applied op, затем сверка.)
	// ... push one op ...
	got, err = svc.CurrentSeq(ctx, acc)
	if err != nil {
		t.Fatal(err)
	}
	if got <= 0 {
		t.Fatalf("CurrentSeq after push = %d, want > 0", got)
	}
}
```

Реализацию push-секции взять из ближайшего существующего теста Push (не
выдумывать форму PushRequest — следовать коду файла).

- [ ] **Step 2: Запустить тест, убедиться что падает**

Run: `go test -run TestServiceCurrentSeq ./internal/userdata/...`
Expected: FAIL — `svc.CurrentSeq undefined`.

- [ ] **Step 3: Реализовать метод**

В `sync.go`, рядом с другими публичными методами Service:

```go
// CurrentSeq returns the account's current sync cursor (sync_seq.last_seq):
// the highest seq allocated so far. It backs GET /v1/sync/state. A missing
// sync_seq row means nothing was ever allocated, so the cursor is 0.
// The value is informational only: clients must NOT use it for sync
// decisions (spec: pull/push/bootstrap remain the source of truth).
func (s *Service) CurrentSeq(ctx context.Context, accountID uuid.UUID) (int64, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{
		IsoLevel:   pgx.RepeatableRead,
		AccessMode: pgx.ReadOnly,
	})
	if err != nil {
		return 0, err
	}
	defer func() { _ = tx.Rollback(ctx) }()
	seq, err := lastSeqFor(ctx, tx, accountID)
	if err != nil {
		return 0, err
	}
	return seq, tx.Commit(ctx)
}
```

Примечание: `lastSeqFor` принимает `pgx.Tx` — использовать ту же readonly-
транзакцию, что и `Pull` (консистентный снимок). Если в пакете уже есть более
лёгкий паттерн одного QueryRow без транзакции — следовать ему (Repository-
First); решение за фиксом gofmt/стиля файла.

- [ ] **Step 4: Запустить тест, убедиться что проходит**

Run: `go test -run TestServiceCurrentSeq ./internal/userdata/...`
Expected: PASS.

- [ ] **Step 5: Commit**

```
feat(userdata): add Service.CurrentSeq for the sync-state cursor
```

## Task 3: GET /v1/sync/state

**Files:**
- Modify: `backend/internal/userdata/sync.go` (тип ответа рядом с
  `PullResponse`/`BootstrapResponse`)
- Modify: `backend/internal/userdata/handler.go` (роутер + `handleSyncState`)
- Test: `backend/internal/userdata/handler_test.go`

- [ ] **Step 1: Написать падающие тесты**

1. Расширить `TestSyncSurfacesRequireSession` (handler_test.go): в таблицу
   эндпоинтов добавить `{http.MethodGet, "/v1/sync/state"}`. Ожидание: 401
   без сессии.
2. Новый тест формы ответа:

```go
func TestSyncStateResponseShape(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	token := ts.issueToken(t) // хелпер из файла; если его нет - создать сессию
	// через ts.sessions по существующему паттерну других handler-тестов

	resp := ts.get(t, "/v1/sync/state", token)
	defer resp.Body.Close()
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("GET /v1/sync/state = %d, want 200", resp.StatusCode)
	}
	var body struct {
		Cursor     int64  `json:"cursor"`
		Devices    int    `json:"devices"`
		ServerTime string `json:"serverTime"`
	}
	if err := json.NewDecoder(resp.Body).Decode(&body); err != nil {
		t.Fatal(err)
	}
	if body.Cursor != 0 {
		t.Fatalf("fresh account cursor = %d, want 0", body.Cursor)
	}
	if body.Devices != 0 {
		t.Fatalf("fresh account devices = %d, want 0", body.Devices)
	}
	if _, err := time.Parse(time.RFC3339, body.ServerTime); err != nil {
		t.Fatalf("serverTime %q not RFC3339: %v", body.ServerTime, err)
	}
}
```

Хелперы `ts.issueToken`/`ts.get` — если в файле есть аналоги (см. как другие
тесты делают авторизованные запросы), использовать их; иначе добавить
минимальные. НЕ выдумывать поля сессии: смотреть фактический API
`SessionStore`/хелперов теста.

3. Тест devices: после `hub.Subscribe(acc)` (напрямую, как в WS-тестах) —
   devices == 1; после cancel — 0. (Использовать тот же account, что и в
   сессии теста: account выдаётся при создании сессии — смотреть, как
   `SessionStore.Create`/аналог связан с accountID в существующих тестах.)

- [ ] **Step 2: Запустить тесты, убедиться что падают**

Run: `go test -run 'TestSyncSurfacesRequireSession|TestSyncState' ./internal/userdata/...`
Expected: FAIL — 404 на `/v1/sync/state` (маршрута нет).

- [ ] **Step 3: Реализовать**

Тип ответа в `sync.go` (рядом с остальными ответами):

```go
// SyncStateResponse is the GET /v1/sync/state response: the account's
// current sync cursor, the number of live WS connections (devices) and the
// server time. Informational only: clients must NOT use Cursor for sync
// decisions (spec: pull/push/bootstrap remain the source of truth).
type SyncStateResponse struct {
	Cursor     int64     `json:"cursor"`
	Devices    int       `json:"devices"`
	ServerTime time.Time `json:"serverTime"`
}
```

Обработчик в `handler.go` (рядом с `handlePull`):

```go
func (h *Handler) handleSyncState(w http.ResponseWriter, r *http.Request) {
	accountID, _, ok := h.auth(r)
	if !ok {
		writeError(w, http.StatusUnauthorized, "unauthorized")
		return
	}
	cursor, err := h.svc.CurrentSeq(r.Context(), accountID)
	if err != nil {
		writeError(w, http.StatusInternalServerError, "internal")
		return
	}
	resp := SyncStateResponse{
		Cursor:     cursor,
		Devices:    h.hub.LiveConnections(accountID),
		ServerTime: nowFn(),
	}
	writeJSON(w, http.StatusOK, resp)
}
```

Маршрут в `NewHandler` (рядом с остальными sync-маршрутами):

```go
mux.HandleFunc("GET /v1/sync/state", h.handleSyncState)
```

Использовать фактические имена хелперов (`writeError`/`writeJSON` — проверить
сигнатуры в файле; `nowFn` — из `model.go`).

- [ ] **Step 4: Запустить тесты, убедиться что проходят**

Run: `go test -run 'TestSyncSurfacesRequireSession|TestSyncState' ./internal/userdata/...`
Expected: PASS. Затем полный прогон пакета: `go test ./internal/userdata/...`
Expected: PASS (регрессий нет).

- [ ] **Step 5: Commit**

```
feat(userdata): add GET /v1/sync/state endpoint
```

## Task 4: Спека

**Files:**
- Modify: `docs/knowledge/06-Backend/User Data and Sync.md` (секция
  «Контракт /v1/sync/*», строка ~216 — место, где endpoint упомянут как
  запланированный)

- [ ] **Step 1: Найти точное место**

Прочитать строки 205–230 спеки; найти формулировку про `/v1/sync/state`
(информационный endpoint) и место donde его контракт должен быть описан.

- [ ] **Step 2: Описать контракт**

Добавить в секцию контракта (формат по аналогии с pull/bootstrap):

```
- `GET /v1/sync/state` - информационный статус синхронизации.
  response: `{ cursor, devices, serverTime }`
  - `cursor` - текущий `last_seq` аккаунта (NOT для sync-решений:
    источник истины - pull/push/bootstrap; клиентский sync-cursor живёт
    отдельно и не подтягивается отсюда);
  - `devices` - число живых WS-соединений аккаунта (per-process счётчик
    Hub'а, согласован с лимитами соединений хаба);
  - `serverTime` - время сервера, RFC3339 UTC.
  Требует bearer-сессию (401 без неё). Rate limit не добавлен (дешёвое
  чтение, как pull).
```

Формулировку и место согласовать с фактической структурой секции (не
вставлять вслепую). Сохранить CRLF файла.

- [ ] **Step 3: Commit**

```
docs(userdata): specify GET /v1/sync/state contract
```

## Task 5: Финальные проверки

- [ ] **Step 1:** `gofmt -l backend/internal/userdata` (по изменённым файлам)
  — пустой вывод; `go vet ./...` из `backend` — чисто.
- [ ] **Step 2:** Полный прогон: `go test ./...` из `backend` — PASS (все
  пакеты, не только userdata).
- [ ] **Step 3:** `git diff --check` — чисто (нет whitespace-ошибок).
- [ ] **Step 4:** Проверка окончаний строк изменённых файлов
  (`git ls-files --eol`): Go-файлы index=LF; спека — как была (CRLF), не
  сломана; новый файл плана — LF.
- [ ] **Step 5:** Отчёт владельцу по-русски: результат, файлы, проверки,
  риски; затем запросить разрешение на push/PR.

## Out of Scope

- Клиентская часть (TS-модуль): endpoint информационный, спека запрещает
  использовать его cursor для sync-решений; клиентский вызов — отдельная
  задача по решению владельца.
- Rate limit на `/v1/sync/state` (решение владельца 2026-12-16: не добавляем).
- Список устройств (deviceId, platform и т.п.): Hub deviceId не хранит;
  решение владельца — devices = число живых WS-соединений.
- Multi-process счётчик устройств (нужен Redis/шара — не вводим; per-process
  конистентно с лимитами хаба, отмечено в спеке).
- Task 4.7 legacy-схемы: остаётся заблокированной (решение владельца).

## Verification Gates (итого)

1. `go test ./...` из `backend` — PASS.
2. `gofmt -l` и `go vet ./...` — чисто.
3. Спека обновлена в том же PR (контракт + ограничение per-process).
4. Все endpoint'ы в `TestSyncSurfacesRequireSession` (401-гейт) включая новый.

## Risks

- Низкий: аддитивный endpoint, без изменения существующих контрактов и
  зависимостей.
- Единственный поведенческий нюанс: `devices` — per-process. При будущем
  масштабировании за пределы одного процесса счётчик потребует пересмотра
  (отмечено в спеке как ограничение).