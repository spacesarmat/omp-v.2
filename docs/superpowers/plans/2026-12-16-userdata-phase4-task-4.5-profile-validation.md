# Task 4.5: Server-side profile validation — Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Enforce the spec's profile rules on the server push path (name/kind/maturityRating/pinHash validation, 8-profile limit, case-insensitive name uniqueness, family profile guards, full rule-16 delete cascade, bootstrap first-profile guarantee).

**Architecture:** All validation lives inside `commitOp` (the single commit path of `Service.Push`), after the state checks (idempotence, tombstone/intent gates, rule-3 baseSeq staleness) and immediately before the upsert — so state outcomes (conflict/rejection) win over field sanity, and replayed ops never re-validate. The master plan words it «до commitOp»; placing the hook inside commitOp before the upsert is equivalent for the committed outcome (no invalid op is ever committed) and keeps replays and state outcomes authoritative. The delete cascade extends the existing profile-delete block (privacy purge + epoch bump) with tombstone revisions for the six tombstone-capable tables, each stamped with a new `cascade_deleted_by` marker (migration 0005). Bootstrap gains an idempotent `EnsureFirstProfile` call (already implemented in `service.go`, currently unwired).

**Tech Stack:** Go (backend module), pgx v5, PostgreSQL 17 (testcontainers in tests), no new dependencies (pinHash check = stdlib `regexp`).

**Spec:** `docs/knowledge/06-Backend/User Data and Sync.md` («Профили и семейный экран», rule 16, push contract) + `docs/knowledge/11-ADR/ADR-020 User Profiles and Family Screen.md` + master plan `docs/superpowers/plans/2026-12-15-userdata-phase4-tasks-4.4-4.8-plan.md` (Task 4.5).

## Global Constraints

- Tests: `cd backend && go test ./internal/userdata -count=1 -timeout 300s` — requires Docker (testcontainers `postgres:17-alpine`, first run ~7–30s). Never fabricate results.
- `-race` is NOT runnable locally (no gcc/cgo); CI runs plain `go test`. Report honestly.
- gofmt on Windows flags CRLF working-tree files as an artifact: verify formatting on an LF-normalized copy (`cmd /c "git show HEAD:backend/internal/userdata/sync.go" > %TEMP%\check.go` then `gofmt -l`), never `Out-File`.
- EOL/encoding: Go files CRLF in working tree (index LF), spec `User Data and Sync.md` CRLF, plans LF. UTF-8 no BOM. Use the edit tool (preserves EOL); after edits run `git diff --stat` and confirm no EOL churn.
- No new dependencies (Dependency Control). No unrelated cleanup/refactor.
- Commits: conventional style, English, no Co-Authored-By. Local commits only; push/PR/merge only with explicit owner permission.
- After PR: watch CodeRabbit/Greptile, verify every finding against code, fix ALL severities, reply in English in every thread.
- Owner decisions locked (2026-12-16 brief): maturityRating allowlist = `0+`, `6+`, `12+`, `16+`, `18+` (NULL/absent = no restriction, empty string rejected); separate rejection codes per invalid field; name counted in runes (client counts UTF-16 code units and is always stricter — no client-accepted/server-rejected divergence); missing required fields on create = per-op reject (not batch rollback).

**Preamble (before Task 1):** create the work branch from current main:

```powershell
git fetch origin main
git checkout -b feat/phase4-task-4.5-profile-validation origin/main
```

## Review Focus

- 40-rune emoji name (surrogate pairs): accepted by the server (rune count); the client rejects earlier at 40 UTF-16 units — pinned in Task 1's name tests.
- Explicit `null` vs absent vs `""` for name/kind/maturityRating/pinHash: null on NOT NULL columns (name/kind) must reject per-op, never roll back the batch; null on nullable columns clears; `""` on maturityRating/pinHash rejects — pinned in Tasks 1–2.
- Two concurrent profile creates racing for the 8th slot: the per-account advisory lock serializes them — one `applied`, one `PROFILE_LIMIT`, never a 500 or a 9th profile — pinned in Task 2.
- Replayed delete op (same opId): cached result, no second cascade, no extra seqs — pinned in Task 4.
- Name uniqueness under concurrent renames / Go-vs-PostgreSQL case-folding divergence: app check is best-effort, the `profiles_name_unique` index + violation mapping are the final gate — pinned in Task 2.

---

### Task 1: Profile field format validation (name / kind / maturityRating / pinHash)

**Files:**
- Modify: `backend/internal/userdata/sync.go` (rejection-codes block ~lines 116–126; `commitOp` hook after the rule-3 baseSeq check ~line 1127, before the upsert)
- Test: create `backend/internal/userdata/profile_validation_test.go`

**Interfaces:**
- Consumes: existing `commitOp(ctx, tx, accountID, op) (PushResultItem, bool, error)`, `rejected(opID, code)`, `PushOp` (`OpID`, `Entity`, `EntityKey`, `Fields map[string]any`, `Deleted`, `Intent`, `Revive`, `BaseSeq`, `ProfileDataEpoch`); test helpers: `testPool` (service_test.go TestMain, testcontainers postgres:17-alpine), `newSvc(t) *Service` (pushpull_test.go:43 → `NewService(testPool)`), `newUUID() uuid.UUID` (model.go:38). No profile-op builder exists — tests construct `PushOp{OpID: uuid.NewString(), Entity: "profile", EntityKey: profileUUID.String(), Fields: map[string]any{...}}` directly (add a small `mkProfileOp(fields map[string]any) PushOp` helper in the new test file for reuse across Tasks 1–4). Push via `svc.Push(ctx, account, PushRequest{Ops: []PushOp{op}})`.
- Produces: constants `CodeProfileNameInvalid = "PROFILE_NAME_INVALID"`, `CodeProfileKindInvalid = "PROFILE_KIND_INVALID"`, `CodeProfileMaturityInvalid = "PROFILE_MATURITY_INVALID"`, `CodeProfilePinHashInvalid = "PROFILE_PIN_HASH_INVALID"`; package vars `profileMaturityRatings map[string]bool` and `profilePinHashPHC *regexp.Regexp`; function `validateProfileFields(op PushOp) string` (returns rejection code, `""` when valid; normalizes `op.Fields["name"]` to the trimmed value in place). Later tasks extend the hook.

- [ ] **Step 1: Write the failing tests** — create `profile_validation_test.go` with table-driven tests; each case pushes one profile op through `svc.Push` and asserts the per-op result.

**Test helper contract (applies to every profile-op test in Tasks 1–2):** the generic upsert ALWAYS writes every wire field of the profile spec (`sync.go` ~1146–1175); an op that omits `name`/`kind` sends NULL into the NOT NULL columns and rolls the WHOLE batch back (pre-existing latent quirk, registered follow-up #3 — do not fix here; shipped clients always send full profiles). So every test op must carry at least `{name, kind, familyVisible}` plus the field under test; nullable fields (`avatar`, `maturityRating`, `pinHash`) omitted are cleared by the upsert — include them when a case needs them preserved. Seed helper: push a valid full-field create op first, then the case op (update intent, same `entityKey`, full field set).

```go
func TestProfileNameRules(t *testing.T) {
    // cases (update op with fields.name):
    //   41 runes        -> rejected PROFILE_NAME_INVALID
    //   40 runes        -> applied (stored trimmed)
    //   "" (empty)      -> rejected PROFILE_NAME_INVALID
    //   "   " (spaces)  -> rejected PROFILE_NAME_INVALID (empty after trim)
    //   40 emoji runes  -> applied (rune count, not UTF-16 units)
    //   name: 123       -> rejected PROFILE_NAME_INVALID (non-string)
    //   name: null      -> rejected PROFILE_NAME_INVALID (explicit null, NOT NULL column)
    //   "  Bob  "       -> applied and stored as "Bob" (server trims)
}

func TestProfileKindRules(t *testing.T) {
    // "adult"/"kids" -> applied; "family"/"teen"/123/null -> rejected PROFILE_KIND_INVALID
}

func TestProfileMaturityRatingRules(t *testing.T) {
    // "0+","6+","12+","16+","18+" -> applied
    // "R", "18", "", 123 -> rejected PROFILE_MATURITY_INVALID
    // null -> applied (clears the rating; column becomes NULL)
    // absent -> applied (unchanged)
}

func TestProfilePinHashRules(t *testing.T) {
    // "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$Xq6p..." (valid PHC) -> applied
    // "1234" (plaintext PIN) -> rejected PROFILE_PIN_HASH_INVALID
    // "$argon2i$v=19$m=65536,t=3,p=4$..." (wrong algorithm) -> rejected
    // "$argon2id$v=19$m=0,t=3,p=4$..." -> applied (degenerate params are
    //    format-valid: the regex accepts \d+ and the spec mandates a format
    //    check only - no Argon2 computation server-side)
    // "" -> rejected; null -> applied (clears)
}
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd backend && go test ./internal/userdata -run 'TestProfile(Name|Kind|MaturityRating|PinHash)Rules' -count=1`
Expected: FAIL (codes undefined / invalid ops currently applied or batch-errored).

- [ ] **Step 3: Implement validation**

In `sync.go`:
1. Add the four code constants to the rejection-codes block with a short comment (spec «Профили»: server-side validation, plan task 4.5).
2. Package vars:

```go
// Spec «Профили»: maturityRating allowlist (owner decision 2026-12-16):
// Russian age ratings; NULL/absent = no restriction.
var profileMaturityRatings = map[string]bool{"0+": true, "6+": true, "12+": true, "16+": true, "18+": true}

// Argon2id PHC string, format check only (no Argon2 library - the server
// never computes hashes; Dependency Control). v=19 is the current standard.
var profilePinHashPHC = regexp.MustCompile(`^\$argon2id\$v=19\$m=\d+,t=\d+,p=\d+\$[A-Za-z0-9+/]+=*\$[A-Za-z0-9+/]+=*$`)
```

(add `regexp` and `unicode/utf8` to imports if absent.)

3. `validateProfileFields(op PushOp) string`: for each of name/kind/maturityRating/pinHash — absent key or (for the two nullable columns) explicit `null` is skipped; name/kind present with `null` reject immediately (NOT NULL columns — never let them reach the upsert as a batch-rollback error); non-string values reject (strict, no `asString` coercion); name is trimmed and rune-counted `1..40` (`utf8.RuneCountInString`), the trimmed value is written back into `op.Fields["name"]`; kind must be exactly `adult` or `kids`; maturityRating must be in the allowlist; pinHash must match `profilePinHashPHC`.
4. Hook in `commitOp` AFTER the rule-3 baseSeq staleness check (~line 1127), immediately before the `nextSeqInTx` allocation (~line 1129) — the last position where a validation rejection still precedes any write. Placing it after ALL state checks keeps conflicts/tombstone/stale outcomes authoritative over field errors:

```go
// Plan task 4.5: profile field validation. Runs after the state checks
// (idempotence/tombstone/intent/baseSeq) and only for non-delete ops - a
// tombstone write carries no data to validate. Replays already returned
// above, so they are never re-validated.
if op.Entity == "profile" && !isDelete {
    if code := validateProfileFields(op); code != "" {
        return rejected(op.OpID, code), false, nil
    }
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd backend && go test ./internal/userdata -count=1 -timeout 300s`
Expected: PASS (full package — no regressions in existing push/pull tests).

- [ ] **Step 5: Commit**

```powershell
git add backend/internal/userdata/sync.go backend/internal/userdata/profile_validation_test.go
git commit -m "feat(userdata): validate profile fields on push (name/kind/maturityRating/pinHash)"
```

---

### Task 2: Create requirements, familyVisible defaults, limit 8, name uniqueness

**Files:**
- Modify: `backend/internal/userdata/sync.go` (extend the Task 1 hook; upsert error path ~line 1225)
- Test: `backend/internal/userdata/profile_validation_test.go`

**Interfaces:**
- Consumes: Task 1's `validateProfileFields`, `commitOp`'s `st rowState` (has `hasRow`), `keyValues`/`owner` (the parsed profile UUID).
- Produces: constants `CodeProfileNameTaken = "PROFILE_NAME_TAKEN"` (spec already names it), `CodeProfileLimit = "PROFILE_LIMIT"`; constant `MaxPersonalProfiles = 8`; function `validateProfileCommit(ctx context.Context, tx pgx.Tx, accountID, owner uuid.UUID, op PushOp, st rowState) (string, error)` (rejection code or tx error) that calls `validateProfileFields` first and then the DB-backed checks; unique-violation mapping on the profile upsert.

- [ ] **Step 1: Write the failing tests**

```go
func TestProfileCreateRequiresNameAndKind(t *testing.T) {
    // create op (new entityKey, no existing row) missing name      -> rejected PROFILE_NAME_INVALID
    // create op missing kind                                        -> rejected PROFILE_KIND_INVALID
    // create op with both valid                                     -> applied
}

func TestProfileFamilyVisibleDefaultsOnCreate(t *testing.T) {
    // kind=kids, familyVisible absent -> stored false
    // kind=adult, familyVisible absent -> stored true
    // explicit familyVisible=true on kids -> stored true (explicit value wins)
    // (assert via direct SQL: SELECT family_visible FROM profiles WHERE profile_id=...)
}

func TestProfileLimitOfEight(t *testing.T) {
    // seed 7 live profiles -> 8th create applied
    // 9th create -> rejected PROFILE_LIMIT
    // delete one (tombstone op) -> new create applied (slot freed)
}

func TestProfileNameUniqueCaseInsensitive(t *testing.T) {
    // duplicate name differing only in case -> rejected PROFILE_NAME_TAKEN
    // rename profile A to profile B's name -> rejected PROFILE_NAME_TAKEN
    // rename A to its own current name -> applied
    // after B is deleted, A renames into B's old name -> applied
}

func TestProfileCreateConcurrentLimit(t *testing.T) {
    // seed 7 live profiles; two goroutines push a create each (existing
    // concurrent-push pattern from pushpull_test.go ~line 1069):
    // exactly one applied, exactly one rejected PROFILE_LIMIT;
    // final live count = 8 (advisory lock serializes; no 500, no 9th row)
}
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd backend && go test ./internal/userdata -run 'TestProfile(Create|FamilyVisible|Limit|NameUnique)' -count=1`
Expected: FAIL (limits/uniqueness not enforced).

- [ ] **Step 3: Implement**

In `sync.go`:
1. Add `CodeProfileNameTaken`, `CodeProfileLimit`, `MaxPersonalProfiles = 8` to the codes/constants area.
2. `validateProfileCommit(ctx, tx, accountID, owner, op, st) (string, error)`:

```go
func validateProfileCommit(ctx context.Context, tx pgx.Tx, accountID, owner uuid.UUID,
    op PushOp, st rowState) (string, error) {
    if code := validateProfileFields(op); code != "" {
        return code, nil
    }
    creating := !st.hasRow
    if creating {
        // Create requires name + kind (owner decision 4b: per-op reject,
        // never a NOT NULL batch rollback).
        if v, ok := op.Fields["name"]; !ok || v == nil {
            return CodeProfileNameInvalid, nil
        }
        if v, ok := op.Fields["kind"]; !ok || v == nil {
            return CodeProfileKindInvalid, nil
        }
        // familyVisible default by kind (spec: adult true / kids false) when absent.
        if v, ok := op.Fields["familyVisible"]; !ok || v == nil {
            op.Fields["familyVisible"] = op.Fields["kind"] == "adult"
        }
        // Limit 8 live profiles per account (advisory lock makes the
        // check-then-insert race-free within a batch).
        var live int
        if err := tx.QueryRow(ctx,
            `SELECT count(*) FROM profiles WHERE account_id = $1 AND deleted = false`,
            accountID).Scan(&live); err != nil {
            return "", err
        }
        if live >= MaxPersonalProfiles {
            return CodeProfileLimit, nil
        }
    }
    // Case-insensitive uniqueness against live profiles (self excluded).
    // Best-effort in Go; profiles_name_unique is the final gate.
    if v, ok := op.Fields["name"]; ok && v != nil {
        name, _ := v.(string)
        var taken bool
        if err := tx.QueryRow(ctx,
            `SELECT true FROM profiles
              WHERE account_id = $1 AND lower(name) = lower($2)
                AND deleted = false AND profile_id <> $3 LIMIT 1`,
            accountID, name, owner).Scan(&taken); err != nil && !errors.Is(err, pgx.ErrNoRows) {
            return "", err
        }
        if taken {
            return CodeProfileNameTaken, nil
        }
    }
    return "", nil
}
```

3. Replace the Task 1 hook body with:

```go
if op.Entity == "profile" && !isDelete {
    code, err := validateProfileCommit(ctx, tx, accountID, owner, op, st)
    if err != nil {
        return PushResultItem{}, false, err
    }
    if code != "" {
        return rejected(op.OpID, code), false, nil
    }
}
```

4. Unique-violation backstop in the upsert error path (~line 1225) — profile entity only:

```go
if _, err := tx.Exec(ctx, upsert, valArgs...); err != nil {
    // Defense in depth: Go's ToLower and PostgreSQL's lower() can disagree
    // on exotic case folding; the unique index is the final gate and must
    // surface as a per-op rejection, never a batch rollback.
    var pgErr *pgconn.PgError
    if op.Entity == "profile" && errors.As(err, &pgErr) &&
        pgErr.Code == "23505" && pgErr.ConstraintName == "profiles_name_unique" {
        return rejected(op.OpID, CodeProfileNameTaken), false, nil
    }
    return PushResultItem{}, false, err
}
```

(add `github.com/jackc/pgx/v5/pgconn` to imports.)

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd backend && go test ./internal/userdata -count=1 -timeout 300s`
Expected: PASS.

- [ ] **Step 5: Commit**

```powershell
git add backend/internal/userdata/sync.go backend/internal/userdata/profile_validation_test.go
git commit -m "feat(userdata): enforce profile limit and name uniqueness on push"
```

---

### Task 3: FAMILY_PROFILE_ID end-to-end rejection tests (test-only)

**Files:**
- Test: `backend/internal/userdata/profile_validation_test.go`

**Interfaces:**
- Consumes: existing `commitOp` family guards (fields-profileId check ~line 995, owner validation ~lines 1024–1030), `FamilyProfileID` (`model.go`).
- Produces: nothing (pins existing behavior; master plan 4.5: «покрыть тестами всех трёх веток» — currently untested end-to-end in the backend).

- [ ] **Step 1: Write the tests**

```go
func TestFamilyProfileOpsRejectedEndToEnd(t *testing.T) {
    // (a) create: profile op, entityKey = FamilyProfileID, valid fields
    //     -> rejected PROFILE_FAMILY_READONLY (parsed-owner path, ~line 1028),
    //     no profiles row stored
    // (b) update/rename: same key, existing profile first created under a
    //     normal key; then an op targeting the family key
    //     -> rejected PROFILE_FAMILY_READONLY
    // (c) delete: profile op with deleted=true under the family key
    //     -> rejected PROFILE_FAMILY_READONLY
    // (d) data ownership, fields path: progress op with
    //     fields.profileId = FamilyProfileID -> rejected
    //     PROFILE_FAMILY_READONLY at the ~line 995 fields check
    // (e) data ownership, parsed-owner path: progress op whose entityKey
    //     embeds FamilyProfileID but WITHOUT fields.profileId, AND a valid
    //     profileDataEpoch - the rule-16 epoch gate runs BEFORE owner
    //     validation, so without a valid epoch the op would be rejected
    //     PROFILE_DATA_EPOCH_REQUIRED first -> rejected
    //     PROFILE_FAMILY_READONLY via ValidateDataProfileID (~line 1028)
    // Assert nothing committed: SELECT count(*) FROM profiles WHERE profile_id = FamilyProfileID -> 0
}
```

- [ ] **Step 2: Run to verify**

Run: `cd backend && go test ./internal/userdata -run TestFamilyProfileOpsRejectedEndToEnd -count=1`
Expected: PASS (behavior exists; the test locks it). If any branch unexpectedly fails, STOP and report — do not change production code without diagnosis.

- [ ] **Step 3: Commit**

```powershell
git add backend/internal/userdata/profile_validation_test.go
git commit -m "test(userdata): cover family profile rejection branches end-to-end"
```

---

### Task 4: Profile delete cascade (rule 16) — migration 0005 + tombstones with marker

**Files:**
- Create: `backend/migrations/0005_profile_cascade.sql`
- Modify: `backend/internal/userdata/sync.go` (profile-delete block ~lines 1243–1261)
- Test: create `backend/internal/userdata/profile_cascade_test.go`

**Interfaces:**
- Consumes: existing delete block (purges `user_progress`/`user_history`, bumps `data_epoch`, sets `progress_history_wiped`), `nextSeqInTx(ctx, tx, accountID)`, `owner uuid.UUID` in `commitOp`.
- Produces: migration adding `cascade_deleted_by uuid` (nullable) to `user_watchlist`, `user_favorites`, `user_ratings`, `user_lists`, `user_list_items`, `user_prefs`; function `cascadeProfileDelete(ctx context.Context, tx pgx.Tx, accountID, profileID uuid.UUID) error`.

- [ ] **Step 1: Write the failing tests** — `profile_cascade_test.go`:

```go
func TestProfileDeleteCascadesTombstones(t *testing.T) {
    // Seed: one adult profile (via push create) with LIVE rows in every
    // table: user_progress, user_history, user_watchlist, user_favorites,
    // user_ratings, user_prefs (via push ops where the entity supports it;
    // seed lists + list_items via direct SQL with valid seqs).
    // Push the profile delete op. Assert (direct SQL):
    // - user_progress / user_history: rows GONE (privacy purge, existing behavior)
    // - watchlist/favorites/ratings/prefs/lists/list_items: deleted = true,
    //   cascade_deleted_by = profileId, seq > pre-delete seq
    // - the delete op itself: applied with a seq
}

func TestProfileDeleteCascadePullDeliversTombstones(t *testing.T) {
    // Same seed; after the delete, svc.Pull from a cursor before the delete
    // delivers deleted=true changes for the cascade rows (new seqs > cursor).
}

func TestProfileDeleteCascadeSkipsAlreadyTombstoned(t *testing.T) {
    // A watchlist row tombstoned BEFORE the profile delete keeps its old seq
    // and cascade_deleted_by = NULL (cascade only touches live rows).
}

func TestProfileDeleteCascadeIdempotent(t *testing.T) {
    // Re-push the same delete opId: cached applied result, NO new seqs,
    // cascade rows unchanged (existing sync_ops cache returns before the block).
}
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd backend && go test ./internal/userdata -run TestProfileDeleteCascade -count=1`
Expected: FAIL (`cascade_deleted_by` column does not exist).

- [ ] **Step 3: Create migration 0005**

`backend/migrations/0005_profile_cascade.sql` (LF, UTF-8 no BOM; header comment citing spec rule 16 and the sim contract `modules/userdata/src/sync/simServer.testutil.ts` CASCADE_ENTITIES):

```sql
-- 0005_profile_cascade.sql — rule 16 profile-delete cascade marker (plan 4, task 4.5).
-- On profile deletion the server tombstones every LIVE row of the tombstone-
-- capable tables owned by the profile and stamps cascade_deleted_by with the
-- deleted profile's id, so a later profile revival can resurrect exactly
-- those rows (spec rule 16) and no earlier individual deletions.
-- progress/history are purged physically (no tombstones - rule 16 exception).
-- Wire exposure of the marker and the revival cascade are a follow-up task;
-- the column is created now because the spec mandates the marker at delete time.
ALTER TABLE user_watchlist  ADD COLUMN cascade_deleted_by uuid;
ALTER TABLE user_favorites  ADD COLUMN cascade_deleted_by uuid;
ALTER TABLE user_ratings    ADD COLUMN cascade_deleted_by uuid;
ALTER TABLE user_lists      ADD COLUMN cascade_deleted_by uuid;
ALTER TABLE user_list_items ADD COLUMN cascade_deleted_by uuid;
ALTER TABLE user_prefs      ADD COLUMN cascade_deleted_by uuid;
```

(The test harness applies every sorted `*.sql` automatically — `service_test.go` TestMain.)

- [ ] **Step 4: Implement `cascadeProfileDelete`**

In `sync.go`, after the `progress_history_wiped` UPDATE inside the existing `if spec.entity == "profile" && isDelete` block:

```go
if err := cascadeProfileDelete(ctx, tx, accountID, owner); err != nil {
    return PushResultItem{}, false, err
}
```

`cascadeProfileDelete` (new helper near the delete block):
- Profile-scoped tables with their key columns: `user_watchlist`/`user_favorites`/`user_ratings` → `(media_type, tmdb_id)`; `user_prefs` → `(pref_key)`; `user_lists` → `(list_id)`.
- For each: `SELECT <keys> FROM <table> WHERE account_id = $1 AND profile_id = $2 AND deleted = false`; per row allocate `seq := nextSeqInTx(...)` then `UPDATE <table> SET deleted = true, seq = $n, cascade_deleted_by = $p WHERE account_id = $1 AND <key match> AND deleted = false`.
- `user_list_items`: first collect the profile's LIVE `list_id`s (from `user_lists`), then for each list tombstone its live items the same way (`WHERE account_id = $1 AND list_id = $2 AND deleted = false`).
- Comment: rule 16 — progress/history purged above (no tombstones); only live rows are tombstoned; each tombstone is a fresh revision so pull delivers it.

- [ ] **Step 5: Run tests to verify they pass**

Run: `cd backend && go test ./internal/userdata -count=1 -timeout 300s`
Expected: PASS.

- [ ] **Step 6: Commit**

```powershell
git add backend/migrations/0005_profile_cascade.sql backend/internal/userdata/sync.go backend/internal/userdata/profile_cascade_test.go
git commit -m "feat(userdata): cascade profile deletion to all owned records (rule 16)"
```

---

### Task 5: Bootstrap creates the first personal profile

**Files:**
- Modify: `backend/internal/userdata/sync.go` (`Service.Bootstrap` ~line 1564)
- Test: `backend/internal/userdata/service_test.go` (next to the existing EnsureFirstProfile tests)

**Interfaces:**
- Consumes: `EnsureFirstProfile(ctx, pool *pgxpool.Pool, accountID uuid.UUID) error` (`service.go` — idempotent, advisory-locked, creates «Мой профиль» adult familyVisible=true when the account has ZERO live profiles), `Service.pool`.
- Produces: `Bootstrap` guarantees the snapshot contains at least one live personal profile.

- [ ] **Step 1: Write the failing tests**

```go
func TestBootstrapCreatesFirstProfile(t *testing.T) {
    // empty account -> svc.Bootstrap: snapshot.profiles has exactly one row,
    // name = "Мой профиль" (FirstProfileName), kind = "adult",
    // familyVisible = true; response cursor/generation still sane
    // (assert via snapshot map + direct SQL)
}

func TestBootstrapFirstProfileIdempotent(t *testing.T) {
    // bootstrap twice -> still exactly one profile (no duplicate)
    // account WITH a custom profile -> bootstrap adds nothing
    // account whose only profile is TOMBstoned -> bootstrap recreates
    // «Мой профиль» (limit counts live profiles only)
}
```

- [ ] **Step 2: Run tests to verify they fail**

Run: `cd backend && go test ./internal/userdata -run TestBootstrapCreatesFirstProfile -count=1`
Expected: FAIL (empty snapshot for a fresh account).

- [ ] **Step 3: Implement**

At the top of `Service.Bootstrap`, before the read-only transaction:

```go
// Plan task 4.5: every account is guaranteed a first personal profile
// («Мой профиль») - idempotent, advisory-locked (service.go). The write
// lands in its own transaction before the read-only snapshot.
if err := EnsureFirstProfile(ctx, s.pool, accountID); err != nil {
    return BootstrapResponse{}, err
}
```

- [ ] **Step 4: Run tests to verify they pass**

Run: `cd backend && go test ./internal/userdata -count=1 -timeout 300s`
Expected: PASS. Watch existing bootstrap tests (generation_test, privacy_test, pushpull_test) — the new first profile appears in their snapshots; adjust SEED expectations only if a test asserts an empty snapshot (do not weaken assertions).

- [ ] **Step 5: Commit**

```powershell
git add backend/internal/userdata/sync.go backend/internal/userdata/service_test.go
git commit -m "feat(userdata): guarantee a first personal profile at bootstrap"
```

---

### Task 6: Spec update — validation rules, new codes, cascade, bootstrap guarantee

**Files:**
- Modify: `docs/knowledge/06-Backend/User Data and Sync.md` (CRLF — edit tool only; verify EOL preserved via `git diff --stat`)

**Interfaces:**
- Consumes: everything implemented in Tasks 1–5.
- Produces: spec text matching the shipped behavior (documentation requirement: contract changes are accompanied by spec updates).

- [ ] **Step 1: Update the «Профили и семейный экран» section** — add (in the section's existing terse style):
  - Server validation on push (plan task 4.5): `name` — string, 1–40 руn after trim (server stores the trimmed value; run count — the client counts UTF-16 code units and is always stricter); `kind` ∈ {adult, kids}; `maturityRating` — allowlist `0+`/`6+`/`12+`/`16+`/`18+` (NULL/absent = no restriction; empty string rejected; owner decision 2026-12-16); `pinHash` — Argon2id PHC format only (`$argon2id$v=19$m=…,t=…,p=…$salt$hash`), plaintext rejected, format check without an Argon2 library.
  - Create requires `name` + `kind` (missing → per-op reject, never a batch rollback); `familyVisible` defaults by kind on create (adult true / kids false).
  - Limit 8 live profiles per account → `rejected PROFILE_LIMIT` (advisory lock makes the check race-free).
  - Case-insensitive duplicate name → `rejected PROFILE_NAME_TAKEN` (app check + `profiles_name_unique` index backstop).
  - Invalid values → `rejected PROFILE_NAME_INVALID` / `PROFILE_KIND_INVALID` / `PROFILE_MATURITY_INVALID` / `PROFILE_PIN_HASH_INVALID`.
  - Delete cascade (rule 16): the same transaction tombstones every LIVE record of the profile in watchlist/favorites/ratings/prefs/lists/listItems with a fresh seq and stamps `cascade_deleted_by=<profileId>` (migration 0005); progress/history are purged physically (existing); already-tombstoned rows are untouched. Note: wire exposure of the marker and the revival cascade are a registered follow-up task.
  - Bootstrap: an account with zero live personal profiles gets «Мой профиль» (adult, familyVisible) created idempotently.

- [ ] **Step 2: Update the push contract / rejection-codes mentions** — the new codes appear in the push contract where `PROFILE_NAME_TAKEN` is already mentioned (~line 96) and in the rule list near rule 7 if codes are enumerated there.

- [ ] **Step 3: Verify byte-level integrity**

Run: `git diff --stat docs/knowledge/06-Backend/"User Data and Sync.md"` — expected: only the intended hunks, no whole-file EOL churn (file stays CRLF; `git diff` shows no `^M` rewrites of untouched lines).

- [ ] **Step 4: Commit**

```powershell
git add "docs/knowledge/06-Backend/User Data and Sync.md"
git commit -m "docs(spec): profile validation rules, rejection codes, delete cascade, bootstrap guarantee"
```

---

### Task 7: Master-plan tracker + follow-up registry

**Files:**
- Modify: `docs/superpowers/plans/2026-12-15-userdata-phase4-tasks-4.4-4.8-plan.md` (LF — edit tool)

**Interfaces:**
- Consumes: completion state of Tasks 1–6.
- Produces: updated checkboxes for the 4.5 task + an explicit follow-up registry (owner-visible).

- [ ] **Step 1:** Tick the Task 4.5 checkboxes in the master plan (validation, TAKEN, LIMIT, kids default, family branches, delete cascade, bootstrap default, spec codes) with the actual merge/commit references once pushed; mark the `maturityRating` allowlist decision as RESOLVED (owner 2026-12-16: `0+`/`6+`/`12+`/`16+`/`18+`).

- [ ] **Step 2:** Register the follow-ups found during implementation (open decisions ledger):
  1. Revival cascade (rule 16): revive a profile → resurrect exactly the tombstones stamped `cascade_deleted_by=<profileId>`; includes wire exposure of the marker (readOnlyFields mechanism: select+render on pull/bootstrap, never written by the generic upsert).
  2. Revival limit edge: reviving a profile when 8 live profiles exist could exceed the limit — currently NOT enforced on revival (plan says create-only); needs an owner decision.
  3. Partial-update quirk (pre-existing, latent): an update op omitting NOT NULL fields other than name/kind can zero `familyVisible`/`createdAt` via the generic upsert; an op omitting name/kind rolls the batch back on the NOT NULL violation. Shipped clients always send full profiles; per-op reject on missing fields was decided for CREATE only (owner decision 4b).
  4. Bootstrap first-profile name collision edge: a client that creates «Мой профиль» locally BEFORE its first bootstrap can collide with the server-created profile (PROFILE_NAME_TAKEN on push); needs client-side name reconciliation at bootstrap.

- [ ] **Step 3: Commit**

```powershell
git add docs/superpowers/plans/2026-12-15-userdata-phase4-tasks-4.4-4.8-plan.md
git commit -m "docs(plans): close task 4.5 checkboxes, register follow-ups"
```

---

## Final verification (before reporting)

- [ ] `cd backend && go test ./internal/userdata -count=1 -timeout 300s` → PASS (full output reviewed).
- [ ] `git log origin/main..HEAD --oneline` → 7 task commits, conventional style, English.
- [ ] `git diff --stat origin/main..HEAD` → only the files listed in the tasks; no EOL churn on CRLF files.
- [ ] Report to owner: results, checks actually run, follow-ups; push/PR only on explicit permission.