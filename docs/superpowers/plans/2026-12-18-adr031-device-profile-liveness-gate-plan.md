---
tags: [plan, backend, userdata, adr031, security, devices]
---

# ADR-031: Device-Token Profile Liveness Gate — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** backend-гейт, закрывающий architecture findings 1–2 PR #61: device-token с привязкой не может писать под привязанным профилем, который удалён (tombstone) или стёрт (wipe).

**Architecture:** fail-closed liveness-гейт в push-пайплайне (ADR-031 D1–D8): вердикт живости привязанного профиля вычисляется один раз на запрос после `lockAccount` (строка `profiles` существует && `deleted=false`), хранится в mutable-поле `pushScope.bindingLive`, проверяется в двух уже существующих device-scope вердиктах (submitted-owner gate и stored-owner gate lists/listItems) ДО owner-сравнения, epoch-гейта и rule 2; отклонение — новый per-op hold-код `DEVICE_PROFILE_NOT_LIVE`. Intra-batch flip (builder check Q1, решение owner «закрыть окно»): применение delete-op привязанного профиля в том же батче переводит вердикт в «мертва» для остатка батча. Чтение (VerifyToken/pull/bootstrap/preview), session и непривязанные device не затрагиваются (D4/D5). Без миграций схемы.

**Tech Stack:** Go 1.27.5 (`backend/`, pgx/v5, google/uuid); тесты — testcontainers-go + postgres:17-alpine. НОВЫХ зависимостей нет.

**Spec:** `docs/knowledge/11-ADR/ADR-031 Device Token Authority and Profile Lifecycle.md` (утверждён 2026-12-18); контракт push — `docs/knowledge/06-Backend/User Data and Sync.md` «Контракт `/v1/sync/*`» (:371) и wire-коды pairing-секции (:1087–1107).

## Global Constraints

- Код отказа: **`DEVICE_PROFILE_NOT_LIVE`** — SCREAMING_SNAKE (конвенция per-op кодов sync.go), константа `CodeDeviceProfileNotLive`.
- Hold-семантика (D2): op НЕ кэшируется в `sync_ops` (путь `rejected()` его не кэширует), клиентский plain-rejection drop к нему не применяется — обработка кода клиентом это отдельная фаза (обвязка pairing), НЕ объём этого плана.
- Порядок проверок (D1): liveness-гейт ДО owner-сравнения (submitted/stored), ДО epoch-гейта (rule 16), ДО rule 2 (кэш идемпотентности).
- Гейт применяется ТОЛЬКО device-token push с привязкой (`scope != nil && scope.profileID != uuid.Nil`); session (`scope == nil`), непривязанный device (`uuid.Nil`) и account-scoped сущности (`torrents`, `torrentMediaLinks`) — без изменений (D5).
- Чтение не меняется (D4): `VerifyToken` НЕ проверяет liveness.
- Решение 4.4 (wipe ≠ device revocation) не затрагивается (D7): device-сущности при wipe не трогаются.
- Точка вычисления вердикта: внутри транзакции Push ПОСЛЕ `lockAccount` и generation-гейта, ДО цикла op'ов (единая точка чтения под локом, как все прочие гейты).
- Intra-batch flip (D1): когда delete-op привязанного профиля (entity `profile`, owner == `scope.profileID`, delete) ПРИМЕНЁН в этом же батче, оставшиеся op'ы батча видят «мертва» (flip в `commitOp` в точке каскада удаления; доп. запрос не нужен).
- Backend Go-файлы — CRLF, UTF-8 без BOM; board/spec .md — LF. Коммиты: conventional, English, без Co-Authored-By; не включать `.opencode/`, `.qwen/`, `.superpowers/`.
- Ветки/коммиты — только в объёме задачи; commit/push — с разрешения владельца (plan execution по умолчанию включает коммиты шагов плана как часть задачи).
- Тесты: `go test ./internal/userdata` из `backend/` (testcontainers postgres:17-alpine; Docker должен быть запущен).

## Review Focus

- Device-token с привязкой к tombstone-профилю создаёт НОВЫЕ строки (новый list, profile-entity op) — должны отклоняться `DEVICE_PROFILE_NOT_LIVE`, строка не создаётся. → Task 1 test 1, Task 2 (profile-entity вариант).
- Device-token после wipe recreates профиль под стёртым UUID (выучив current generation) — должен отклоняться hold-кодом, строка не создаётся. → Task 1 test 2.
- Revival tombstone-профиля (легален, ADR-017) автоматически оживляет authority: ранее hold'нутый op применяется при следующем push. → Task 1 test 3.
- Intra-batch окно: [delete-op привязанного профиля + write-op под тем же UUID в одном батче] — write отклоняется, строка не создаётся, утечки в будущий revival нет. → Task 2 test.
- Ложный отказ живого профиля (регресс): живой привязанный профиль — все существующие device-token тесты проходят без изменений; account-scoped op проходит при мёртвой привязке (граница D5). → Task 1 test 4 + полный прогон suite.
- Непривязанный device и session: поведение побайтово прежнее (fail-closed `PROFILE_SCOPE_MISMATCH` для непривязанного; session-гейты не тронуты). → Task 1 test 5 + существующий suite.

---

### Task 1: Liveness-гейт записей (D1, D2, D4, D5) — constant + per-request вердикт + два гейта + тесты tombstone/wipe/revival/account-scoped/unbound

**Files:**
- Modify: `backend/internal/userdata/sync.go` (константы ~:185; `pushScope` :49-51; `Push` :849+ — вставка вердикта после generation-гейта ~:923; `commitOp` :1251 — гейты ~:1295-1349)
- Test: `backend/internal/userdata/devicetoken_auth_test.go` (новые тесты в конец файла; хелперы `seedDeviceWithToken` devices_test.go:39, `seedPairingProfile` pairing_test.go:1144, `seedUserList` devicetoken_auth_test.go:294, `mkProfileDeleteOp` profile_cascade_test.go:30, `composite`, `watchlistKey`, `newTestServer`, `pushOneDev`-паттерн :345-359)

**Interfaces:**
- Consumes: существующий `pushScope` (sync.go:49), `rejected(opID, code)` (sync.go:2318), `commitOp(ctx, tx, accountID, op, scope)` (sync.go:1251), `profileScopedEntity`, `ownerProfileID`, хелперы тестов выше.
- Produces: константа `CodeDeviceProfileNotLive = "DEVICE_PROFILE_NOT_LIVE"`; поле `pushScope.bindingLive bool` (mutable per-request, читается гейтами, пишется в Task 2); новые тест-функции `TestDeviceTokenPushDeadBindingHeld`, `TestDeviceTokenPushPostWipeHold`, `TestDeviceTokenPushRevivalReleasesHold`, `TestDeviceTokenPushAccountScopedPassesDeadBinding`, `TestDeviceTokenPushUnboundUnchangedDeadBinding`. Task 2 использует `bindingLive` и точку flip'а.

- [ ] **Step 1: Write the failing tests**

В `devicetoken_auth_test.go` добавить пять тестов (паттерн setup — как в `TestDeviceTokenPushListsStoredOwnerGate`: `newTestServer(t, 1000)`, `newUUID()`, `seedPairingProfile`, `seedDeviceWithToken(t, account, name, platform, &profile)`, локальный `pushOneDev`-замыкающий хелпер на `ts.post(t, "/v1/sync/push", devToken, map[string]any{"ops": ...})` + decode `PushResponse`):

1. `TestDeviceTokenPushDeadBindingHeld` — tombstone-привязка + новый list op:
   - seed account + profile P (`seedPairingProfile`), device-token привязан к P;
   - tombstone P через session: `ts.post(t, "/v1/sync/push", session, {ops: [mkProfileDeleteOp(P)]})` → applied (session-путь не затронут);
   - device push: новый lists op под P (`EntityKey: newUUID().String()`, fields `{profileId: P, name, createdAt}` — форма как case 5 stored-owner теста :429-436) → `Status == "rejected"`, `Code == CodeDeviceProfileNotLive`;
   - проверка БД: `SELECT count(*) FROM user_lists WHERE account_id AND list_id = <newListID>` == 0;
   - тот же device push: watchlist op под P (`mkWatchlistOp(uuid.NewString(), watchlistKey(P, 7), 7, ts)`) → тоже rejected `CodeDeviceProfileNotLive` (гейт покрывает все profile-scoped сущности, не только lists).

2. `TestDeviceTokenPushPostWipeHold` — wipe + profile-create под стёртым UUID:
   - seed account + profile P, device-token привязан к P;
   - wipe: `newSvc(t).WipeUserData(context.Background(), account)` (паттерн generation_test.go:46) → generation 1;
   - device push с АКТУАЛЬНЫМ generation (иначе сработает generation-гейт, не liveness): `ts.post` body `{ops: [...], generation: 1}` — проверить, как handler decode'ит generation из body (`PushRequest.Generation` json tag `generation`, sync.go:32); op: profile create под стёртым UUID P — `mkProfileOp({name, kind, familyVisible})` с `EntityKey: P.String()` (форма profile_validation_test.go:30-37);
   - → rejected `CodeDeviceProfileNotLive`;
   - проверка БД: `SELECT count(*) FROM profiles WHERE account_id = $1 AND profile_id = $2` == 0 (строка не воссоздана).

3. `TestDeviceTokenPushRevivalReleasesHold` — revival оживляет authority:
   - seed account + P, device-token привязан;
   - tombstone P (session push, `mkProfileDeleteOp(P)`) → applied; результат содержит `Seq` (seq tombstone-строки);
   - device push lists op под P → rejected `CodeDeviceProfileNotLive` (hold);
   - session push revival P: `PushOp{Entity: "profile", EntityKey: P, Intent: "add", Revive: ptr(true), BaseSeq: ptr(<tombstone seq>), Fields: {name, kind, familyVisible, dataEpoch}}` (форма profile_cascade_test.go:581-591) → applied;
   - device push ТОТ ЖЕ lists op (тот же EntityKey/opId НЕ повторять — новый opId, тот же list key): → applied;
   - проверка БД: `SELECT profile_id FROM user_lists WHERE list_id = <newListID>` == P.

4. `TestDeviceTokenPushAccountScopedPassesDeadBinding` — граница D5:
   - seed account + P, device-token привязан; tombstone P (session);
   - device push torrent op (форма как в `TestDeviceTokenPushProfileBinding` :250-267 — seed torrent row + op; account-scoped): → applied (liveness-гейт account-scoped НЕ касается);
   - cleanup torrent row (паттерн :286-288).

5. `TestDeviceTokenPushUnboundUnchangedDeadBinding` — граница D5:
   - seed account + P, UNBOUND device-token (`seedDeviceWithToken(t, account, "Speaker", "webos", nil)`);
   - tombstone P (session);
   - unbound device push lists op под P → rejected `CodeProfileScopeMismatch` (НЕ `CodeDeviceProfileNotLive` — поведение непривязанного прежнее);
   - session push под P (любой profile-scoped op) → применяется по обычным правилам (tombstone-правила, не liveness-гейт).

- [ ] **Step 2: Run tests to verify they fail**

Run: `go test ./internal/userdata -run 'TestDeviceTokenPush(DeadBindingHeld|PostWipeHold|RevivalReleasesHold|AccountScopedPassesDeadBinding|UnchangedDeadBinding)' -v` (из `backend/`)
Expected: FAIL — `undefined: CodeDeviceProfileNotLive` (compile error).

- [ ] **Step 3: Implement the gate**

В `sync.go`:

1. Константа (в блок rejection codes, после `CodeProfileScopeMismatch` :185):

```go
// ADR-031 D1/D2: a device token bound to a profile that is no longer live
// (tombstoned or wiped) loses write authority: every profile-scoped op that
// the device-scope gate would otherwise judge is rejected per-op with this
// HOLD code (the op is NOT cached; the client keeps it in the outbox and
// surfaces "profile deleted - re-pairing required"). Session and unbound
// devices are unaffected (D5); reads are unaffected (D4).
CodeDeviceProfileNotLive = "DEVICE_PROFILE_NOT_LIVE"
```

2. Поле в `pushScope` (:49-51):

```go
type pushScope struct {
	profileID uuid.UUID
	// bindingLive is the per-request liveness verdict (ADR-031 D1): true
	// while the bound profile row exists and is not tombstoned. Computed
	// once per Push after lockAccount; flipped dead mid-batch when the
	// bound profile's delete-op commits (Task 2, builder check Q1). Never
	// read for an unbound scope (profileID == uuid.Nil) or a session.
	bindingLive bool
}
```

3. Вердикт в `Push` — сразу после generation-гейта (:921-923), перед `results := ...` (:925):

```go
// ADR-031 D1: compute the binding liveness verdict ONCE per request,
// inside the transaction and under lockAccount (single consistent read
// point, like every other gate). A missing row (privacy wipe hard-deletes
// profiles) or deleted=true (tombstone) means the bound profile is not
// live: the device keeps authentication and reads (D4) but loses write
// authority (the gates in commitOp hold such ops).
if req.deviceScope != nil && req.deviceScope.profileID != uuid.Nil {
	var deleted bool
	err := tx.QueryRow(ctx,
		`SELECT deleted FROM profiles WHERE account_id = $1 AND profile_id = $2`,
		accountID, req.deviceScope.profileID).Scan(&deleted)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		req.deviceScope.bindingLive = false
	case err != nil:
		return PushResponse{}, err
	default:
		req.deviceScope.bindingLive = !deleted
	}
}
```

(Поле `bindingLive` по умолчанию false — для привязанного scope вердикт вычисляется безусловно выше; для unbound/session не читается гейтами.)

4. Гейт A — submitted-owner (перед :1307):

```go
// ADR-031 D1: a dead binding (tombstoned/wiped profile) is a more
// fundamental failure than a scope mismatch: hold with the dedicated
// code BEFORE the owner comparison, the epoch gate and rule 2. Only the
// op's OWN bound profile can be dead, so this fires exactly when the
// submitted owner equals the binding.
if scope != nil && scope.profileID != uuid.Nil && !scope.bindingLive &&
	owner == scope.profileID {
	return rejected(op.OpID, CodeDeviceProfileNotLive), false, nil
}
```

5. Гейт B — stored-owner (внутри блока lists/listItems :1323, ПЕРЕД stored-owner запросом):

```go
if scope != nil && (op.Entity == "lists" || op.Entity == "listItems") {
	// ADR-031 D1: dead binding - hold before the stored-owner query;
	// lists/listItems writes are profile-scoped through the binding.
	if scope.profileID != uuid.Nil && !scope.bindingLive {
		return rejected(op.OpID, CodeDeviceProfileNotLive), false, nil
	}
	listID, _ := keyValues[0].(uuid.UUID)
	// ... (существующий код без изменений)
```

(Гейт A уже отсёк бы op'ы с owner == привязке; гейт B нужен для listItems без submitted-owner и для парадоксального lists с fields.profileId ≠ привязки, где stored-owner всё равно belonged бы мёртвой привязке — fail-closed.)

6. Комментарий `commitOp` (:1239-1250): добавить в список порядка валидации «device-token scope -> binding liveness (ADR-031) -> current row -> ...».

- [ ] **Step 4: Run the new tests + full suite**

Run: `go test ./internal/userdata -run 'TestDeviceTokenPush' -v` → PASS (новые + существующие device-token тесты).
Run: `go test ./internal/userdata` → PASS (регресс: session, wipe, cascade, generation, pairing — всё прежнее).
Run: `gofmt -l internal/userdata` → пусто.

- [ ] **Step 5: Commit**

```bash
git add backend/internal/userdata/sync.go backend/internal/userdata/devicetoken_auth_test.go
git commit -m "feat(userdata): hold device-token writes under a dead profile binding (ADR-031 D1/D2)"
```

---

### Task 2: Intra-batch flip (D1, builder check Q1) — delete-op привязанного профиля убивает вердикт для остатка батча + тест

**Files:**
- Modify: `backend/internal/userdata/sync.go` (`commitOp` — точка каскада удаления профиля ~:1765-1786)
- Test: `backend/internal/userdata/devicetoken_auth_test.go` (новый тест в конец файла)

**Interfaces:**
- Consumes: `pushScope.bindingLive` (Task 1), точка delete-op в `commitOp` (entity `profile`, `isDelete`, owner уже валидирован гейтами выше — для привязанного scope owner == `scope.profileID`).
- Produces: тест `TestDeviceTokenPushIntraBatchDeleteHoldsRest` — пинит flip для reviewer'а; поведение для Task 3 (спека) не меняет.

- [ ] **Step 1: Write the failing test**

`TestDeviceTokenPushIntraBatchDeleteHoldsRest` (setup как Task 1 test 1):
- seed account + P, device-token привязан к P;
- ОДИН device push с батчем из ДВУХ op'ов (порядок важен):
  1. `mkProfileDeleteOp(P)` (delete привязанного профиля);
  2. новый lists op под P (EntityKey fresh, fields `{profileId: P, name, createdAt}`);
- ожидаемый результат: results[0] (delete) `applied`; results[1] (lists) `rejected` + `Code == CodeDeviceProfileNotLive`;
- проверка БД: `SELECT count(*) FROM user_lists WHERE account_id AND list_id = <listKey>` == 0 (строка НЕ создана — окно закрыто);
- контроль утечки в revival: session push revival P (BaseSeq = seq из results[0]) → applied; затем pull device-token'ом (`ts.get(t, "/v1/sync/pull?cursor=0", devToken)`) — в changes НЕТ lists-строки под P (инжектированной строки не существует вовсе).

- [ ] **Step 2: Run test to verify it fails**

Run: `go test ./internal/userdata -run TestDeviceTokenPushIntraBatchDeleteHoldsRest -v`
Expected: FAIL — results[1] `applied` (без flip'а write проходит; именно это окно закрывает Task 2).

- [ ] **Step 3: Implement the flip**

В `commitOp`, в ветке delete-op профиля (:1765-1786), ПОСЛЕ успешного `cascadeProfileDelete` и ДО возврата результата:

```go
// ADR-031 D1 (builder check Q1): the bound profile's own delete committed
// in THIS batch - every later op in the same batch must see the binding as
// dead, even though the request started with a live verdict. Mutating the
// scope needs no extra query: this commit IS the signal. (Scope is the
// per-request pointer the handler built; mutation cannot leak across
// requests.)
if scope != nil && scope.profileID == owner {
	scope.bindingLive = false
}
```

Условие `scope.profileID == owner` внутри ветки `entity == "profile" && isDelete` означает «удалён ИМЕННО привязанный профиль»: гейты Task 1 уже гарантируют owner == привязке для device-token push (иначе op отклонён раньше); для session `scope == nil` — ветка неактивна.

- [ ] **Step 4: Run the new test + full suite**

Run: `go test ./internal/userdata -run TestDeviceTokenPushIntraBatchDeleteHoldsRest -v` → PASS.
Run: `go test ./internal/userdata` → PASS (flip не задевает session/cascade-тесты: scope == nil там).
Run: `gofmt -l internal/userdata` → пусто.

- [ ] **Step 5: Commit**

```bash
git add backend/internal/userdata/sync.go backend/internal/userdata/devicetoken_auth_test.go
git commit -m "feat(userdata): flip binding liveness dead mid-batch on bound profile delete (ADR-031 D1)"
```

---

### Task 3: Спека — код в контракте push (D8)

**Files:**
- Modify: `docs/knowledge/06-Backend/User Data and Sync.md` (секция «Контракт `/v1/sync/*`» :371 — push per-op коды; wire-коды pairing-секции :1098-1105 — дополнение к `PROFILE_SCOPE_MISMATCH`)

**Interfaces:**
- Consumes: финальные константы/семантику Tasks 1-2.
- Produces: spec-текст, ссылающийся на ADR-031; reviewer'у достаточно spec'и для проверки контракта.

- [ ] **Step 1: Найти точные места в спеке**

Прочитать `docs/knowledge/06-Backend/User Data and Sync.md`: (а) push-секцию контракта `/v1/sync/*` (:371+) — где перечислены per-op reject-коды push (найти упоминания `PROFILE_SCOPE_MISMATCH`/`TOMBSTONED`/`PROFILE_DATA_STALE_EPOCH` в этой секции); (б) строки :1098-1105 (wire-коды pairing-секции).

- [ ] **Step 2: Внести код в spec**

В (а): в перечень per-op reject-кодов push добавить `DEVICE_PROFILE_NOT_LIVE` с одной строкой смысла: «device-token с привязкой к профилю, который не жив (tombstone или wipe): запись под этим профилем отклоняется hold-кодом (op остаётся в outbox клиента, не plain-rejection); чтение и session не затрагиваются; intra-batch: delete привязанного профиля в том же батче убивает вердикт для остатка батча (ADR-031 D1)».
В (б): после описания `PROFILE_SCOPE_MISMATCH` (:1098-1105) добавить перекрёстную ссылку: «привязка может быть НЕжива (удаление/wipe профиля) - см. `DEVICE_PROFILE_NOT_LIVE` и ADR-031».
Стиль и язык (русский) — как в окружающем тексте; файл LF, UTF-8 no BOM — проверить после правки.

- [ ] **Step 3: Verify**

Run: `git diff --stat` — изменён только spec-файл (+1 строка-запись не требуется); encoding check spec-файла (LF/no BOM/UTF-8 valid).

- [ ] **Step 4: Commit**

```bash
git add "docs/knowledge/06-Backend/User Data and Sync.md"
git commit -m "docs(userdata): spec the DEVICE_PROFILE_NOT_LIVE hold code (ADR-031 D8)"
```

---

## Follow-ups (вне объёма этого плана, зафиксированы в ADR-031)

- Клиентская обработка кода: hold-список pushQueue + пользовательский статус + эскалация (D3) — фаза обвязки pairing/device-token.
- Видимость привязки/живости профиля в `GET /v1/devices`.
- Account-scoped authority (B-all) — продуктовый вопрос.
- Retention мёртвых привязок/устройств (вместе с retention `device_pairings`).