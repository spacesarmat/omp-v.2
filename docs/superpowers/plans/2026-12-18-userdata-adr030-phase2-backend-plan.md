# ADR-030 Фаза 2 — Backend: удаление серверной генерации первого профиля: план реализации

**Дата:** 2026-12-18
**Владелец:**spacesarmat
**Ветка:** `feat/adr030-phase2-backend-first-profile` (от `origin/main` = `450887f`)
**PR:** один PR на всю фазу (merge-commit, ветку сохранить — Established flow)

**Goal:** Реализовать пункт 2 «Implementation / Migration» ADR-030
(утверждён 2026-12-16, владелец: вариант А по всем Q1–Q11 + Amendment 1):
удалить серверную генерацию первого профиля из backend, сделать bootstrap
аккаунта с нулём живых профилей легальным (пустой snapshot), обновить спеку
`06-Backend/User Data and Sync.md` (правило 141-145).

**Spec:** ADR-030 (`docs/knowledge/11-ADR/ADR-030 Offline-First Identity Model.md`,
«Implementation / Migration» п.2 + п.5, «План тестирования» backend-пункты,
Q1a/Q6/D6.2c) — это и есть утверждённый дизайн; отдельного brainstorming не
требует. Спека-цель amend'а: `docs/knowledge/06-Backend/User Data and Sync.md`
:141-145 (правило bootstrap-создания).

**Задача борда:** `adr030-001` (остаётся open после фазы 2 — фаза 3 впереди).

---

## Изменение поведения (важно для ревью)

1. `POST /v1/sync/bootstrap` аккаунта с нулём живых личных профилей:
   - БЫЛО: 200 + snapshot с одним серверно созданным «Мой профиль»
     (adult, familyVisible, серверный `uuid.New()`), либо (при исчерпании
     retry-цикла на tombstone-only gonке) 503 + `bootstrap_no_live_profile`.
   - СТАНЕТ: 200 + пустой snapshot (`cursor=0`, `generation=0` для свежего
     аккаунта), сервер ничего не создаёт и ничего не публикует.
2. `Bootstrap` (публичный API пакета `userdata`): сигнатура
   `(BootstrapResponse, ProfileCreation, error)` → `(BootstrapResponse, error)`;
   тип `ProfileCreation` и функция `EnsureFirstProfile` удалены.
3. Ошибка `503 bootstrap_no_live_profile` больше не выдаётся (sentinel удалён;
   в спеке не документировалась — только в коде/тестах PR #51).
4. Имя «Мой профиль» больше не резервируется сервером: первый push профиля с
   этим именем на свежем аккаунте применяется; `PROFILE_NAME_TAKEN`
   возникает ТОЛЬКО при коллизии живых имён аккаунта
   (`profiles_name_unique` = `(account_id, lower(name)) WHERE deleted=false`,
   0002_userdata.sql:26-28) → клиентская реконсиляция (ADR-020 §16, фаза 1).
5. Bootstrap после wipe: пустой snapshot (БЫЛО: пересоздавался «Мой профиль»).
6. Tombstone-only snapshot (все профили удалены) легален и доставляется как
   есть (БЫЛО: 3 попытки retry → 503).
7. Wire-контракт `BootstrapResponse{snapshot, cursor, generation}` НЕ меняется;
   клиентский код (`modules/userdata`) — НОЛЬ изменений (клиент не знает код
   `bootstrap_no_live_profile` — проверено grep'ом; пустой snapshot его
   apply-логика обрабатывает штатно).
8. Миграции БД не требуются (ADR-030 «Миграции БД»: backend не в production).
9. Принятое следствие (ADR-030 D2.5/Q6 — гарантия не требуется, ответственность
   клиента): до первой синхронизации устройства аккаунт пуст. App-wiring
   клиентского создания первого профиля — follow-up #3 плана фазы 1 (вне scope).

## Текущее состояние (верифицировано на HEAD `450887f`, 2026-12-18)

Якоря ниже — фактические (якоря самого ADR-030 `sync.go:2038-2051` и
`handler.go:603-617` УСТАРЕЛИ; использовать эти):

**Код:**

- `backend/internal/userdata/service.go`:
  - :11-21 `ProfileCreation` (доку+тип) — УДАЛИТЬ;
  - :23-79 `EnsureFirstProfile` — УДАЛИТЬ (единственный `uuid.New()`
    identity-генерации в пакете — :71; advisory-lock :45; идемпотентность
    count→insert; seq через `nextSeqInTx`);
  - :81-93 `nextSeqInTx` — СОХРАНИТЬ (используется в sync.go:1487, 1520, 1864,
    1980, 2177, 2225 и profile_cascade_test.go:166, 177).
- `backend/internal/userdata/sync.go`:
  - :186-195 `ErrBootstrapNoLiveProfile` (sentinel) — УДАЛИТЬ;
  - :219-225 seam `Service.bootstrapAttempt` — УДАЛИТЬ (существует только для
    retry-тестов);
  - :2525-2550 `Bootstrap` (выбор attempt + retry) — ПЕРЕПИСАТЬ;
  - :2552-2584 `bootstrapWithRetries` (maxAttempts=3) — УДАЛИТЬ;
  - :2586-2678 `bootstrapOnce` (ensure :2597 + snapshot-транзакция
    :2602-2660 + liveness-гейт :2662-2670 + cursor/generation :2672-2673) —
    SLICE: snapshot-часть остаётся (стал телом `Bootstrap`), ensure/гейт/
    ProfileCreation-plumbing уходят;
  - :2680-2693 `snapshotHasLiveProfile` — УДАЛИТЬ;
  - :821-825 комментарий `lockAccount` («Push ... and EnsureFirstProfile») —
    ПРАВИТЬ (ссылка на удалённую функцию).
- `backend/internal/userdata/handler.go`:
  - :594-642 `handleBootstrap`: auth :595-599 и rate-limit :603-607 —
    СОХРАНИТЬ; publish при ошибке :610-618 (фикс B батча PR #51 — ADR-030 п.5
    санкционирует удаление целиком) — УДАЛИТЬ; 503-маппинг :619-627 —
    УДАЛИТЬ; publish при успехе :631-640 — УДАЛИТЬ; остаётся
    `resp, err := h.svc.Bootstrap(...)` → 500 `internal` / 200 JSON.
    Проверить импорты после правки (`errors` в handler.go используется и
    другими хендлерами — не удалить, если ещё нужен).
- `backend/internal/userdata/model.go`:
  - :21-23 `FirstProfileName` — УДАЛИТЬ (после чистки тестов ноль ссылок;
    клиентское имя — собственная константа модуля);
  - :40-41 `nowFn` — СОХРАНИТЬ (handler.go:691 ServerTime).
- `backend/internal/userdata/privacy.go`:
  - :100-102 комментарий («the same advisory lock Push and EnsureFirstProfile
    take») — ПРАВИТЬ на «Push takes».

**Тесты (pkg `backend/internal/userdata`; Docker обязателен — TestMain
service_test.go:29-83 поднимает testcontainers postgres:17-alpine и применяет
все миграции; команда: `go test ./internal/userdata/...` из `backend/`):**

УДАЛИТЬ целиком:

- `service_test.go:129-189` `TestEnsureFirstProfileIsIdempotentAndNeverFamily`
  (ADR-якорь :128);
- `service_test.go:191-242` `TestEnsureFirstProfileConcurrent` (Greptile P1;
  ADR-якорь :188 → :195);
- `service_test.go:456-462` секционный комментарий retry-цикла +
  `TestBootstrapWithRetriesExhaustsOnTombstoneOnly` (:467),
  `…StopsAtFirstSuccess` (:493), `…KeepsCreationAcrossAttempts` (:528),
  `…PropagatesOtherErrorsImmediately` (:569) — концы диапазонов сверить при
  правке (следующий тест после :588);
- `handler_test.go:1176-1217` `TestBootstrapPublishesCreationWhenSnapshotFails`
  (seam-фейк);
- `handler_test.go:1219-1257` `TestBootstrapNoLiveProfileMapsTo503Retryable`
  (seam-фейк + проверка 503/`bootstrap_no_live_profile`).

ЗАМЕНИТЬ новыми (коды — в Task 2):

- `service_test.go:244-323` `TestBootstrapCreatesFirstProfile` (ADR-якорь :238
  → :248) → `TestBootstrapFreshAccountEmptySnapshot`;
- `service_test.go:325-454` `TestBootstrapFirstProfileIdempotent` (ADR-якорь
  :317 → :330; 3 подтеста) → `TestBootstrapDeliversStoredStateOnly`
  (подтесты: «дважды на свежем — пусто»; «кастомный профиль сохранён, ничего
  не добавлено» — характерлайз, остаётся по смыслу; «tombstone-only
  доставляется как есть» — НОВОЕ поведение вместо «recreated»);
- `handler_test.go:1074-1174` `TestBootstrapPublishesChangedWhenFirstProfileCreated`
  (ADR-якорь :1079 → :1080) → `TestBootstrapPublishesNothing` (hub-подписка
  без WS-даила: publish синхронен до записи HTTP-ответа — детерминированно);
- НОВЫЕ: `service_test.go` `TestBootstrapTwoDeviceRaceClientFirstProfile`
  (ADR «План тестирования»: гонка двух устройств); `profile_validation_test.go`
  `TestFreshAccountDefaultProfileNameNotReserved` (PROFILE_NAME_TAKEN только
  при реальных коллизиях; рядом с существующими :478-487).

ОБНОВИТЬ (сигнатура/assertions под новое поведение):

- `privacy_test.go:158-185` (wipe-тест): bootstrap после wipe → 0 строк,
  cursor 0 (БЫЛО: 1 строка «Мой профиль», cursor 1); комментарий :160-163
  (описывает гарантию) — переписать;
- `generation_test.go:294` — только сигнатура (`bootResp, _, err` →
  `bootResp, err`); поведение (generation=1) не меняется;
- `pushpull_test.go:369-384` `TestBootstrapSnapshotLatestPerKey` — сигнатура +
  cursor 3 → 2 (две watchlist-op'и; garantiленного профиля больше нет) +
  комментарий :380-381;
- `pushpull_test.go:1199` `TestBootstrapTorrentRowsCarrySeq` — только
  сигнатура (assertions по seq строк не зависят от профиля);
- `pushpull_test.go:1415-1444` (profile-delete wipe-тест) — profile rows 2 → 1
  (только tombstone; БЫЛО: tombstone + пересозданный первый профиль),
  комментарий :1415-1420 — переписать; assertions progress/history=0 и
  `progressHistoryWiped`-маркера — СОХРАНИТЬ.

НЕ МЕНЯТЬ:

- `handler_test.go:639-659` `TestBootstrapRateLimitReturns429` —fresh-account
  bootstrap по-прежнему 200 (пустой snapshot), rate-limit не меняется;
- `profile_validation_test.go:478-487` — существующие тесты
  PROFILE_NAME_TAKEN (duplicate create, rename into taken name) — валидны;
- retry-тесты клиента (`modules/userdata/src/sync/pull.ts:66`, spec :536
  «bootstrap-retry ограничен, 3 попытки» — ЭТО клиентский drain-retry на
  SUPERSEDED generation, не серверный цикл; НЕ трогать).

**Спека `docs/knowledge/06-Backend/User Data and Sync.md`:**

- :141-145 — правило bootstrap-создания (единственный mandate серверной
  генерации; не менялось с `e06792a` 2026-12-16) — AMEND (Task 4);
- :149-151 — преамбула секции «Клиентская identity-модель (ADR-030, фаза 1)»
  («Backend-фазы 2-3 ... следующие фазы») —stale после фазы 2 → ПРАВКА
  (Task 4);
- :140 «Legacy-данные мигрируют в первый личный профиль» — СОХРАНИТЬ (задача
  4.7); :163 (клиентская очередь создания) — СОХРАНИТЬ; :536 — СОХРАНИТЬ
  (клиентский retry); других упоминаний серверного создания нет (grep
  «Мой профиль|первый ... профиль|создаёт» проверен).

**Хелперы для новых тестов (существующие):**

- `newSvc(t)` — pushpull_test.go:43-46; `newUUID()` — model.go:38 (test-only);
- `mkProfileOp(fields)` — profile_validation_test.go:30-37 (свежий opId +
  свежий profile EntityKey на вызов; поля {name, kind, familyVisible}
  обязательны — generic upsert пишет все wire-поля);
- `seedProfile(t, svc, account, extra)` — :47-66; `pushOne(t, svc, account, op)`
  — :69-79 (возвращает `PushResultItem`); `mustExec(t, sql, args...)` —
  privacy_test.go:46;
- `newTestServer(t, pushLimit)` / `ts.token/ts.post/ts.hub` —
  handler_test.go:23-102.

---

## Task 1 — Ветка и baseline

- [x] 1.1. В primary worktree (`C:\Users\ANDYBUM\Projects\omp v.2`; текущая
  ветка `docs/adr030-phase1-tracker-close` смержена, tree clean кроме
  untracked `.qwen/`): `git fetch origin` → `git switch -c
  feat/adr030-phase2-backend-first-profile origin/main`. Верифицировать:
  `git rev-parse HEAD` == `450887f...`, `git status --short` чист.
- [x] 1.2. Baseline (Docker должен работать): из `backend/` —
  `go test ./internal/userdata/...` → все green; зафиксировать количество
  тестов/пакетов для отчёта. Затем `go vet ./internal/userdata/...`.
- [x] 1.3. Коммитов нет.

## Task 2 — RED: тесты целевого поведения (сначала падают)

Написать ТРИ новых теста и ДВЕ замены (код ниже — черновик под стиль пакета:
`context.Background()`, `t.Fatalf`, хелперы из «Текущее состояние»). Прогнать:
`go test ./internal/userdata/ -run 'TestBootstrapFreshAccountEmptySnapshot|TestBootstrapDeliversStoredStateOnly|TestBootstrapTwoDeviceRaceClientFirstProfile|TestFreshAccountDefaultProfileNameNotReserved|TestBootstrapPublishesNothing' -v`
и убедиться, что падают EXPECTED-причинами (характерлайз-подтесты могут
зеленеть и до правок — это нормально, зафиксировать в отчёте):

- `TestBootstrapFreshAccountEmptySnapshot` — RED (сейчас: 1 profile row,
  cursor 1);
- `TestBootstrapDeliversStoredStateOnly/twice` — RED (сейчас: 1 row);
  `/custom profile kept` — GREEN уже сейчас (характерлайз);
  `/tombstone-only as-is` — RED (сейчас: `ErrBootstrapNoLiveProfile`);
- `TestBootstrapTwoDeviceRaceClientFirstProfile` — RED (сейчас: B-bootstrap
  создаёт серверный «Мой профиль» → push A получает PROFILE_NAME_TAKEN — ровно
  ложная коллизия из master-plan follow-up #3);
- `TestFreshAccountDefaultProfileNameNotReserved` — GREEN уже сейчас
  (резервация возникает только после bootstrap; тест — регрессионный guard);
- `TestBootstrapPublishesNothing` — RED (сейчас: hub получает seq 1).

Коммитов нет (красное состояние не коммитим — Task 3 доводит до green
атомарным коммитом; промежуточный красный коммит ломал бы build main).

### 2.1 `service_test.go` — замена `TestBootstrapCreatesFirstProfile` (:244-323)

```go
// ADR-030 phase 2 (D6.2c/Q6): bootstrap of an account with zero live personal
// profiles is legal - an empty snapshot without error. The server creates
// NOTHING (the server-side first-profile generation was removed); the client
// owns creation via a push op.
func TestBootstrapFreshAccountEmptySnapshot(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	resp, err := svc.Bootstrap(ctx, account)
	if err != nil {
		t.Fatalf("bootstrap: %v", err)
	}
	for store, rows := range resp.Snapshot {
		if len(rows) != 0 {
			t.Fatalf("snapshot store %q = %d rows, want 0 (fresh account)", store, len(rows))
		}
	}
	if resp.Cursor != 0 {
		t.Fatalf("bootstrap cursor = %d, want 0 (nothing was committed)", resp.Cursor)
	}
	if resp.Generation != 0 {
		t.Fatalf("bootstrap generation = %d, want 0 (fresh account)", resp.Generation)
	}

	var count int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM profiles WHERE account_id = $1`, account).Scan(&count); err != nil {
		t.Fatalf("count: %v", err)
	}
	if count != 0 {
		t.Fatalf("stored profiles = %d, want 0 (server-side generation removed)", count)
	}
}
```

### 2.2 `service_test.go` — замена `TestBootstrapFirstProfileIdempotent` (:325-454)

```go
// ADR-030 phase 2: bootstrap delivers the STORED state verbatim - it creates
// nothing, revives nothing, and a tombstone-only snapshot is legal
// (D6.2c/Q6). The first personal profile is created client-side.
func TestBootstrapDeliversStoredStateOnly(t *testing.T) {
	ctx := context.Background()

	t.Run("bootstrap twice on a fresh account stays empty", func(t *testing.T) {
		svc := newSvc(t)
		account := newUUID()
		for i := 1; i <= 2; i++ {
			resp, err := svc.Bootstrap(ctx, account)
			if err != nil {
				t.Fatalf("bootstrap %d: %v", i, err)
			}
			if rows := resp.Snapshot["profiles"]; len(rows) != 0 {
				t.Fatalf("bootstrap %d snapshot profiles = %d rows, want 0", i, len(rows))
			}
		}
		var count int
		if err := testPool.QueryRow(ctx,
			`SELECT count(*) FROM profiles WHERE account_id = $1`, account).Scan(&count); err != nil {
			t.Fatalf("count: %v", err)
		}
		if count != 0 {
			t.Fatalf("profiles = %d after two bootstraps, want 0", count)
		}
	})

	t.Run("custom profile is kept, nothing added", func(t *testing.T) {
		svc := newSvc(t)
		account := newUUID()
		seedProfile(t, svc, account, map[string]any{"name": "Kids Room"})

		resp, err := svc.Bootstrap(ctx, account)
		if err != nil {
			t.Fatalf("bootstrap: %v", err)
		}
		rows := resp.Snapshot["profiles"]
		if len(rows) != 1 || rows[0]["name"] != "Kids Room" {
			t.Fatalf("bootstrap snapshot profiles = %v, want exactly the seeded %q", rows, "Kids Room")
		}
	})

	t.Run("tombstone-only snapshot is delivered as-is", func(t *testing.T) {
		svc := newSvc(t)
		account := newUUID()
		gone := newUUID()
		// The account's ONLY profile is a tombstone (deleted = true) at seq 1.
		mustExec(t, `INSERT INTO profiles (account_id, profile_id, name, kind, deleted, seq) VALUES ($1, $2, 'Gone', 'adult', true, 1)`,
			account, gone)
		mustExec(t, `INSERT INTO sync_seq (account_id, last_seq) VALUES ($1, 1)`, account)

		resp, err := svc.Bootstrap(ctx, account)
		if err != nil {
			t.Fatalf("bootstrap: %v (a tombstone-only snapshot must be legal, ADR-030 D6.2c)", err)
		}
		rows := resp.Snapshot["profiles"]
		if len(rows) != 1 || rows[0]["deleted"] != true {
			t.Fatalf("bootstrap snapshot profiles = %v, want exactly the tombstone row", rows)
		}
		if resp.Cursor != 1 {
			t.Fatalf("bootstrap cursor = %d, want 1", resp.Cursor)
		}
		// Nothing recreated, nothing revived.
		var total int
		if err := testPool.QueryRow(ctx,
			`SELECT count(*) FROM profiles WHERE account_id = $1`, account).Scan(&total); err != nil {
			t.Fatalf("count: %v", err)
		}
		if total != 1 {
			t.Fatalf("stored profiles = %d, want 1 (tombstone only - no recreation)", total)
		}
	})
}
```

### 2.3 `service_test.go` — новый тест гонки двух устройств (рядом с replacements)

```go
// ADR-030 «План тестирования» (backend): two-device race - B bootstraps FIRST
// (empty snapshot, the server creates nothing), then A pushes its
// client-created default profile: it must be APPLIED without collision (the
// old server-side «Мой профиль» creation caused a false PROFILE_NAME_TAKEN
// here - master-plan follow-up #3), and B's next bootstrap sees it.
func TestBootstrapTwoDeviceRaceClientFirstProfile(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	// Device B bootstraps first: empty snapshot, nothing created.
	bs1, err := svc.Bootstrap(ctx, account)
	if err != nil {
		t.Fatalf("device B bootstrap: %v", err)
	}
	if rows := bs1.Snapshot["profiles"]; len(rows) != 0 {
		t.Fatalf("device B bootstrap profiles = %d rows, want 0", len(rows))
	}

	// Device A pushes its client-created default profile (client UUID v7).
	op := mkProfileOp(map[string]any{
		"name":          "Мой профиль",
		"kind":          "adult",
		"familyVisible": true,
	})
	if got := pushOne(t, svc, account, op); got.Status != "applied" {
		t.Fatalf("device A profile push = %+v, want applied (no server-side name reservation)", got)
	}

	// Device B bootstraps again: it sees A's profile.
	bs2, err := svc.Bootstrap(ctx, account)
	if err != nil {
		t.Fatalf("device B second bootstrap: %v", err)
	}
	rows := bs2.Snapshot["profiles"]
	if len(rows) != 1 || rows[0]["profileId"] != op.EntityKey {
		t.Fatalf("device B second bootstrap profiles = %v, want exactly A's profile %s", rows, op.EntityKey)
	}
	if bs2.Cursor != 1 {
		t.Fatalf("bootstrap cursor = %d, want 1 (A's profile took seq 1)", bs2.Cursor)
	}
}
```

### 2.4 `profile_validation_test.go` — новый тест «имя не резервируется» (рядом с :478-487)

```go
// ADR-030 phase 2: the server no longer reserves «Мой профиль» - on a fresh
// account the first push with that name is applied, and PROFILE_NAME_TAKEN
// fires only on a REAL collision between live profiles of the account
// (profiles_name_unique: account_id + lower(name), live rows only).
func TestFreshAccountDefaultProfileNameNotReserved(t *testing.T) {
	svc := newSvc(t)
	account := newUUID()

	first := mkProfileOp(map[string]any{"name": "Мой профиль", "kind": "adult", "familyVisible": true})
	if got := pushOne(t, svc, account, first); got.Status != "applied" {
		t.Fatalf("first «Мой профиль» create = %+v, want applied (name not reserved)", got)
	}

	second := mkProfileOp(map[string]any{"name": "Мой профиль", "kind": "adult", "familyVisible": true})
	if got := pushOne(t, svc, account, second); got.Status != "rejected" || got.Code != CodeProfileNameTaken {
		t.Fatalf("duplicate-name create = %+v, want rejected %s (real collision)", got, CodeProfileNameTaken)
	}
}
```

### 2.5 `handler_test.go` — замена `TestBootstrapPublishesChangedWhenFirstProfileCreated` (:1074-1174)

```go
// ADR-030 phase 2: bootstrap CREATES nothing, so it never owes a
// userdata.changed notice - not on a fresh account, not on a repeat. The
// push-path publishes are covered by their own tests. Hub-subscription-only
// (no WS dial): Hub.Publish enqueues before the HTTP response is written, so
// the negative checks are deterministic.
func TestBootstrapPublishesNothing(t *testing.T) {
	ts := newTestServer(t, DefaultPushLimitPerMin)
	account := newUUID()
	token := ts.token(t, account)
	hubSub, unsubHub, err := ts.hub.Subscribe(account)
	if err != nil {
		t.Fatalf("hub subscribe: %v", err)
	}
	defer unsubHub()

	for i := 1; i <= 2; i++ {
		resp := ts.post(t, "/v1/sync/bootstrap", token, map[string]any{})
		resp.Body.Close()
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("bootstrap %d = %d, want 200", i, resp.StatusCode)
		}
		select {
		case ev := <-hubSub:
			t.Fatalf("hub enqueued %+v after bootstrap %d, want nothing", ev, i)
		default:
		}
	}
}
```

После написания: проверить импорты каждого файла (websocket/json/strings могли
стать неиспользованными в handler_test.go — удалить, если так; `go vet`
поймает).

## Task 3 — GREEN: удаление механизмов (атомарный коммит с Task 2)

- [x] 3.1. `service.go`: удалить `ProfileCreation` (:11-21) +
  `EnsureFirstProfile` (:23-79); `nextSeqInTx` оставить; почистить импорты
  (`pgxpool` больше не нужен; `context`/`uuid`/`pgx` нужны `nextSeqInTx`).
- [x] 3.2. `sync.go`:
  - удалить `ErrBootstrapNoLiveProfile` (:186-195) и seam
    `bootstrapAttempt` (:219-225);
  - `Bootstrap` (:2525-2550) + `bootstrapOnce` (:2586-2678) → ОДНА функция
    `func (s *Service) Bootstrap(ctx context.Context, accountID uuid.UUID) (BootstrapResponse, error)`:
    только snapshot-транзакция (RepeatableRead+ReadOnly :2602-2605, цикл
    entitySpecs :2613-2660 с seq-стампингом torrent/torrentMediaLinks,
    cursor/generation :2672-2673, commit :2674); удалить ensure-вызов,
    liveness-гейт и ВЕСЬ ProfileCreation-plumbing из всех return-путей;
  - новый doc-комментарий `Bootstrap` (англ., по стилю пакета): snapshot из
    одного транзакционного среза (сохранить абзац про cursor/rows atomicity) +
    новый абзац: «An account with zero live personal profiles bootstraps into
    an EMPTY snapshot without error (ADR-030 phase 2, D6.2c/Q6): the server no
    longer creates the first personal profile - the client owns creation via a
    push op, name collisions surface as PROFILE_NAME_TAKEN (client
    reconciliation, ADR-020 §16), and a tombstone-only snapshot is delivered
    as-is»;
  - удалить `bootstrapWithRetries` (:2552-2584) и `snapshotHasLiveProfile`
    (:2680-2693);
  - комментарий `lockAccount` (:821-825): убрать «and EnsureFirstProfile
    (concurrent first-profile creation)» → «Push (baseSeq/tombstone races,
    the sync_ops PK race, profile-name uniqueness) and WipeUserData».
- [x] 3.3. `handler.go` `handleBootstrap` (:594-642): удалить publish-при-
  ошибке (:610-618), 503-маппинг (:619-627), publish-при-успехе (:631-640);
  остаётся: auth → limiter → `resp, err := h.svc.Bootstrap(r.Context(),
  accountID)` → `if err != nil { writeError(500, "internal"); return }` →
  `writeJSON(200, resp)`. Проверить импорты (`errors`, `strconv`, `math` —
  используются и другими хендлерами; удалить только реально осиротевшие).
- [x] 3.4. `model.go`: удалить `FirstProfileName` (:21-23). Grep-контроль:
  `FirstProfileName` — 0 hits в `backend/`.
- [x] 3.5. `privacy.go` :100-102: комментарий → «the same advisory lock Push
  takes».
- [x] 3.6. Удалить устаревшие тесты (список в «Текущее состояние»; перед
  удалением сверить точные границы блоков).
- [x] 3.7. Обновить оставшиеся тесты (список в «Текущее состояние»:
  privacy_test :158-185 — новый код блока:

```go
	// Pull stays empty after the wipe (any cursor; the pull carries the
	// post-wipe generation - a stale one is a 409, tested in
	// generation_test.go). Bootstrap is empty too: the server-side first
	// profile was removed (ADR-030 phase 2) - a wiped account bootstraps
	// into an empty snapshot until some device pushes a new profile.
	pull, err := svc.Pull(ctx, account, 0, 100, 1)
	if err != nil {
		t.Fatalf("pull after wipe: %v", err)
	}
	if len(pull.Changes) != 0 {
		t.Fatalf("pull after wipe returned %d changes, want 0", len(pull.Changes))
	}
	bs, err := svc.Bootstrap(ctx, account)
	if err != nil {
		t.Fatalf("bootstrap after wipe: %v", err)
	}
	total := 0
	for _, rows := range bs.Snapshot {
		total += len(rows)
	}
	if total != 0 || bs.Cursor != 0 {
		t.Fatalf("bootstrap after wipe = %d rows cursor %d, want 0/0 (nothing recreated)", total, bs.Cursor)
	}
```

  ; generation_test :294 — сигнатура; pushpull_test :369-384 — сигнатура +
  cursor 2 + комментарий; :1199 — сигнатура; :1415-1444 — 1 profile row +
  комментарий).
- [x] 3.8. Прогон: `go build ./...` + `go vet ./internal/userdata/...` +
  `go test ./internal/userdata/...` → ALL GREEN (сверить число тестов с
  baseline Task 1: ушло ~9, добавилось 5+3 подтеста — расхождение expected,
  зафиксировать в отчёте).
- [x] 3.9. Коммит (одно целое; сообщение через файл, conventional, EN, без
  Co-Authored-By):

```
feat(userdata): make empty bootstrap snapshots legal (ADR-030 phase 2)

Remove the server-side first-profile generation (ADR-030
"Offline-First Identity Model", Implementation/Migration item 2; Q1a/Q6/
D6.2c):

- service.go: delete EnsureFirstProfile + ProfileCreation (the only
  server-side identity generation, uuid.New() at the INSERT); nextSeqInTx
  stays (push-path allocator).
- sync.go: delete ErrBootstrapNoLiveProfile, the bounded retry cycle
  (bootstrapWithRetries), the bootstrapAttempt test seam and the
  snapshotHasLiveProfile gate; Bootstrap collapses to the single
  repeatable-read snapshot pass and returns (BootstrapResponse, error).
  A tombstone-only or empty snapshot is now delivered as-is.
- handler.go: handleBootstrap drops the creation publishes (error and
  success paths - PR #51 batch fix B, removed wholesale as ADR-030 item 5
  sanctions) and the 503 bootstrap_no_live_profile mapping.
- model.go: drop FirstProfileName (the client owns the default name).

Behaviour: bootstrap of an account with zero live personal profiles
answers 200 with an empty snapshot (cursor 0) and creates nothing; «Мой
профиль» is no longer reserved server-side - PROFILE_NAME_TAKEN fires
only on real live-name collisions (profiles_name_unique) and routes to
client reconciliation (ADR-020 §16, phase 1). Wire contract
BootstrapResponse is unchanged; client module untouched.

Tests: fresh-account empty snapshot; stored-state-only delivery
(twice-empty / custom-kept / tombstone-only-as-is); two-device race
(B bootstraps first, A's client profile applies without collision);
name-not-reserved guard; bootstrap publishes nothing; wipe-then-bootstrap
empty; cursor/row-count assertions updated. No migrations (backend not
in production - ADR-030).
```

## Task 4 — Спека: amend правила bootstrap (отдельный docs-коммит)

- [x] 4.1. `docs/knowledge/06-Backend/User Data and Sync.md` :141-145 —
  заменить буллет на (RU, стиль спеки; сверить EOL файла перед правкой —
  byte-check до/после по протоколу):

```
- Bootstrap: аккаунт с нулём живых личных профилей получает пустой snapshot
  (200) - сервер профиль НЕ создаёт (ADR-030 «Offline-First Identity
  Model», фаза 2; D6.2c/Q6). Первый личный профиль создаёт клиент
  push-op'ом (правило 7); «Мой профиль» на сервере не резервируется -
  PROFILE_NAME_TAKEN возникает только при коллизии живых имён аккаунта
  (profiles_name_unique) и требует клиентской реконсиляции (ADR-020 §16).
  Tombstone-only snapshot легален и доставляется как есть; bootstrap не
  публикует `userdata.changed` (создавать серверу нечего).
```

- [x] 4.2. :149-151 (преамбула секции «Клиентская identity-модель») —
  заменить на:

```
Фаза 1 реализована в клиентском модуле `modules/userdata` (offline-first
identity и reconciliation); фаза 2 реализована в backend (серверная
генерация первого профиля удалена - bootstrap отдаёт пустой snapshot,
имя «Мой профиль» не резервируется). Backend-фаза 3 ADR-030 (серверная
регистрация устройств, scope device token) - следующая фаза.
```

- [x] 4.3. Grep-контроль спеки: «Мой профиль», «создаёт профиль»,
  «bootstrap_no_live_profile», «503» — убеделиться, что других stale-ссылок
  на серверное создание нет (:140 legacy, :163 очередь создания, :536
  клиентский retry — СОХРАНИТЬ, проверено).
- [x] 4.4. Коммит: `docs(spec): bootstrap delivers empty snapshots; first profile is client-owned (ADR-030 phase 2)`
  (сообщение через файл; EN; conventional).

## Task 5 — Полная верификация

- [x] 5.1. Из `backend/`: `go test ./...` (весь модуль — CI-команда
  ci.yml:95-96) + `go vet ./...` → green.
- [x] 5.2. Byte/EOL-проверка всех изменённых файлов (скрипт
  `check-one-eol.mjs`: BOM=false, EOL как в оригинале; Go-файлы репо —
  LF? сверить с origin-версией каждого файла; спека/план — CRLF).
- [x] 5.3. `git diff --stat origin/main` — только заявленные файлы
  (backend/internal/userdata/*, docs/knowledge/06-Backend/User Data and
  Sync.md); `.opencode/`, `.qwen/` — не в коммите.
- [x] 5.4. Wire-контроль: `BootstrapResponse` JSON-shape не изменился
  (snapshot/cursor/generation); `PushRequest`/`PushResponse`/`PullResponse`
  не тронуты.

## Task 6 — Push/PR/merge (гейты владельца)

- [x] 6.1. ЗАПРОСИТЬ разрешение у владельца → push ветки, верификация remote
  ref.
- [x] 6.2. PR (merge-commit, ветку сохранить): title
  `feat(userdata): ADR-030 phase 2 - remove server-side first-profile generation`;
  body: scope (ADR-030 п.2+5), поведение (пустой snapshot легален, 503-кода
  больше нет, имя не резервируется), тест-evidence (числа прогонов), ссылки
  ADR-030/спека/план фазы 1. Шаблона в репо нет — body вручную.
- [x] 6.3. Review-раунды по policy: каждый CodeRabbit/Greptile finding —
  verify-then-fix (или обоснованный no-code ответ), ответ EN в тред + resolve;
  фиксы батчем в один коммит/push; ждать CI green на финальном head.
- [x] 6.4. Merge `--merge` (БЕЗ `--delete-branch`) после зелёного CI и
  resolved-тредов; верификация: state=MERGED, mergeCommit, remote main,
  ветка сохранена.
- [x] 6.5. Борд (local-only, не коммитить): `state.md` (history + Active
  tasks), `tasks/adr030-001.md` (dispatch/context — фаза 2 DONE, фаза 3
  pending), `reports/adr030-001-report.md` (Follow-ups).
- [x] 6.6. Follow-up (отдельный docs tracker-close PR по образцу #56):
  статус-абзац ADR-030 (пункт 2 → выполнен) + секция «Фазы 2-3» плана фазы 1
  (отметить фазу 2). Делается ПОСЛЕ merge (merge-коммит неизвестен до merge).

**Итог Task 6 (live-tracker, 2026-12-18):** 6.1 — ветка запушена, remote ref
`f46a082` верифицирован (`git ls-remote`); 6.2 — PR #57 создан (title по
плану, body вручную — шаблона в репо нет); 6.3 — review-раунд: Greptile clean
(Review + Security), CodeRabbit review-pass + 1 Minor architecture finding
(клиентский сценарий двух sync-консьюмеров; механизм верифицирован против
`modules/userdata`, предусловие в приложении отсутствует) → no-code ответ EN
(комментарий `7828271213`) по решению владельца, фиксов кода не потребовалось;
CI green 9/9; 6.4 — merge `--merge` 2026-12-18 → `5138de7` (state=MERGED,
origin/main обновлён, ветка сохранена); 6.5 — борд обновлён (local-only:
state.md, adr030-001, отчёт; follow-up adr030-002 заведён); 6.6 — этот
tracker-close PR.

---

## Соответствие «Плану тестирования» ADR-030 (backend-пункты)

| Пункт ADR | Покрытие |
|---|---|
| bootstrap пустого snapshot (нет серверного профиля) | `TestBootstrapFreshAccountEmptySnapshot` + `TestBootstrapDeliversStoredStateOnly/twice` |
| гонка двух устройств (B bootstrap первым → A пушит клиентский профиль → applied, без коллизии) | `TestBootstrapTwoDeviceRaceClientFirstProfile` |
| PROFILE_NAME_TAKEN только при реальных коллизиях имён | `TestFreshAccountDefaultProfileNameNotReserved` + существующие profile_validation_test.go:478-487 |
| верификация deviceId (fail-closed D5) | ФАЗА 3 (вне scope этого плана) |
| обновлённые тесты идемпотентности EnsureFirstProfile (ADR-якоря service_test.go:128,188,238,317; handler_test.go:1079) | функция удалена вместе с тестами; поведение покрыто replacement-набором выше (якоря верифицированы: :129,:195,:248,:330,:1080) |
| E2E-симуляция двух устройств (паттерн Плана 3.3) | follow-up (вне scope backend-теста; отметить в отчёте) |

## Вне scope

- Фаза 3 ADR-030 (домен устройств: endpoint регистрации, deviceId-верификация,
  ротация device_token, version-gated rollout) — отдельный план/PR.
- Задача 4.7 (legacy-миграция; п.5 решён 2026-12-18 — отложен до реального
  cutover/источника; при появлении — клиентски, ADR-030 принцип 5).
- Серверный consent-гейт (follow-up #1 плана фазы 1) и app-wiring
  (follow-up #3): клиентское создание первого профиля в UI — задачи app-слоя.
- Контракты identity-полей (ADR-030 п.3: генерация контрактов запрещена в этой
  работе).
- Клиентский модуль `modules/userdata` — ноль изменений (wire-контракт не
  меняется; клиент не знает удалённый 503-код).
- Тексты ADR-020/ADR-017 (исторические; amend зафиксирован в ADR-030
  «Противоречия» п.1) и статус-абзац ADR-030 (tracker-close PR после merge).
- Спека :536 (клиентский bootstrap-retry, 3 попытки) — не серверный цикл.
- Клиентский guard «не пересоздавать default-profile, пока его creation-op не
  ack'нута» (CodeRabbit PR #57 Minor → follow-up, no-code ответ
  `7828271213`): борд adr030-002, отдельный клиентский PR.

## Реестр отклонений (deviations)

| Задача | Отклонение от плана | Причина | Решение владельца |
|---|---|---|---|
| 2 (RED) | Race-тест упал раньше прогноза: на первом bootstrap устройства B (до пуша A), а не после | Та же первопричина — серверная генерация; тест ловит её на более раннем шаге | Не требовалось; зафиксировано в RED-evidence отчёта |
| 3 (GREEN) | `FirstProfileName` отсутствовал в scope-списке п.5.3 | Ноль ссылок после чистки тестов; grep-контроль 0 хитов в `backend/` | Включено в `db30d20` (minor, зафиксировано в отчёте) |

(Отклонения зафиксированы постфактум по итогам Task 2–3; секция Deviations
отчёта adr030-001 содержит обе записи.)

## Владелец: открытые решения, блокирующие фазу 2

- НЕТ: дизайн утверждён ADR-030 (вариант А по всем Q1-Q11 + Amendment 1;
  Q1a/Q6 прямо про этот scope). Гейты: старт имплементации и push/PR/merge —
  по Established flow.