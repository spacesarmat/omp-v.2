# Server Binary Implementation Plan (ADR-005/ADR-030 production wiring + F7) — v2

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** make the backend runnable: `cmd/omp-server` — one binary that runs migrations at startup, serves auth + userdata handlers on one mux, and wires the janitor ticker that closes F7.

**Architecture:** composition-root binary in `backend/cmd/omp-server/` (no new packages under internal/ besides `db`, no new deps — pgx/uuid/stdlib only). Startup: parse env config → pgx pool (Ping) → embedded migrations → wire domains (auth.Store doubles as userdata.Sessions) → root mux (auth routes + userdata routes) behind a hijack-deadline-clearing ResponseWriter wrapper → http.Server with security timeouts → janitor goroutine (code sweep + session sweep) → graceful shutdown on SIGINT/SIGTERM.

**Tech Stack:** Go 1.27.5, pgx/v5 v5.13.0, uuid v1.6.0, stdlib net/http. Zero new dependencies.

**Spec:** `docs/knowledge/11-ADR/ADR-030 Offline-First Identity Model.md` (production-wiring follow-up this task closes for the backend), `docs/knowledge/11-ADR/ADR-005 Email Telegram Login.md` (domain), `docs/superpowers/specs/2026-12-21-adr005-auth-mvp-design.md` (out-of-scope line: server binary follow-up). Owner decisions 2026-12-21: schema_migrations + per-file runner; hijackCleaner wrapper; abrupt WS cut on shutdown accepted for MVP.

**v2 changes (builder-check 2026-12-21, verified against Go/websocket sources):**
- Migration contract corrected: NO single-transaction wrapper (0006 contains its own BEGIN/COMMIT); per-file execution like the existing test harness + runner-owned `schema_migrations` bookkeeping table (resumable, fix-forward).
- WS/timeout claim corrected and fixed: net/http sets absolute read+write deadlines before the handler and does NOT clear them on the hijacked path (server.go:1042-1046, 2140-2145); coder/websocket v1.8.16 never clears raw-socket deadlines (netconn.go manages internal timers only). Fix: `hijackCleaner` wrapper in cmd/ that clears both deadlines inside `Hijack()` before the WS library takes the conn.
- Shutdown caveat documented (Shutdown ignores hijacked conns, server.go:3241).

## Global Constraints

- Zero new dependencies: `go.mod` must not change.
- Only stdlib env parsing: no config libraries.
- Migrations: embedded via `embed.FS`; per-file application; runner-owned `schema_migrations` table; NO golang-migrate or other runner dependency.
- No secrets in code/logs; config from env only; `DATABASE_URL` and `PAIRING_TOKEN_KEY` values are NEVER logged (presence only).
- Preserve per-file line endings (repo blobs are LF); UTF-8.
- Do NOT modify approved migration SQL (0002–0010) or already-reviewed domain packages (auth/, userdata/) — server work lives in `cmd/omp-server/` + new `internal/db/` + `migrations/embed.go`.
- TLS termination, Docker, real email provider — OUT OF SCOPE (owner decision 2026-12-21).
- No commit/push without explicit owner permission (repo rule).

## File Structure

- `backend/migrations/embed.go` — package migrations; `//go:embed *.sql` → `migrations.FS` (embed cannot reach above the package dir, so the embed lives in the migrations dir).
- `backend/internal/db/migrate.go` — package db; `Migrate` runner: schema_migrations bookkeeping, per-file Exec, fix-forward resume.
- `backend/internal/db/migrate_test.go` — runner tests (testcontainers + `fstest.MapFS` fixtures).
- `backend/cmd/omp-server/config.go` — `LoadConfig`; env rules + secret-safe errors.
- `backend/cmd/omp-server/config_test.go` — table tests incl. no-secret-echo assertions.
- `backend/cmd/omp-server/hijack.go` — `hijackCleaner` + `withHijackCleaner` (WS deadline fix).
- `backend/cmd/omp-server/hijack_test.go` — wrapper tests with fake Hijacker/net.Conn.
- `backend/cmd/omp-server/janitor.go` — `sweepOnce` + `janitorLoop` (F7).
- `backend/cmd/omp-server/janitor_test.go` — dead-pool + ctx-stop tests.
- `backend/cmd/omp-server/main.go` — composition root (no unit tests; build + smoke).
- Docs (Task 5): `backend/cmd/README.md`, ADR-005, ADR-030, `06-Backend/Accounts Billing and Entitlements.md`, auth-mvp spec annotation.

## Review Focus

- Server restart against an already-migrated DB must boot clean (no "already exists" crash) — pinned by TestMigrateRerunIsNoop + TestMigrateRealMigrations (Task 1).
- A migration failing mid-run must leave the DB resumable (fix-forward), not half-broken — pinned by TestMigrateFailureIsFixForward (Task 1).
- Misconfigured env (missing/invalid DATABASE_URL, PAIRING_TOKEN_KEY) must fail fast at startup with a named error that never echoes the secret value — pinned by config_test (Task 2).
- Long-lived `/v1/events` WS sockets must survive past Read/WriteTimeout marks — pinned by hijack_test (Task 3); live-socket duration is smoke-only (no client yet), noted as follow-up.
- Janitor sweep failures (dead DB, transient errors) must log and retry, never kill the process or panic — pinned by janitor_test (Task 4).

---

### Task 1: Migration runner (`internal/db` + `migrations/embed.go`)

**Files:**
- Create: `backend/migrations/embed.go` (`package migrations`; `//go:embed *.sql` → `var FS embed.FS`. embed cannot reference paths above the package dir, so the embed lives in the migrations dir itself; README.md/*.sql siblings are unaffected.)
- Create: `backend/internal/db/migrate.go`
- Create: `backend/internal/db/migrate_test.go`

**Interfaces:**
- Produces (consumed by Task 4): `migrations.FS`; `db.Migrate(ctx context.Context, pool *pgxpool.Pool, fsys fs.FS) error`.
- Contract: creates the bookkeeping table `schema_migrations (name text primary key, applied_at timestamptz not null default now())` if absent (runner-owned, NOT a migration file); reads `*.sql` from `fsys` in filename order (`fs.ReadDir`); for each file not yet recorded: executes the file content via `pool.Exec(ctx, string(sql))` — one multi-statement simple query = one implicit per-file transaction on the PG side, exactly like the existing test harness (`backend/internal/auth/auth_test.go:62-78`); on success records the filename. On file error: returns wrapped error naming the file; previously applied files stay applied (fix-forward; restart resumes at the first unapplied file). 0006's internal BEGIN/COMMIT is harmless under this model (no wrapper tx to conflict with) — proven by the existing harness which already Execs all 9 files this way.

- [ ] **Step 1: Write the failing tests** (testcontainers postgres:17-alpine, same harness pattern as `backend/internal/auth/auth_test.go`; fixtures via `fstest.MapFS`):
  1. `TestMigrateFreshDB`: empty DB + MapFS with 3 fixture files (each creates a distinct table) → no error; all 3 tables exist; `schema_migrations` has 3 rows.
  2. `TestMigrateRerunIsNoop`: run twice on the same DB → second run no error; still 3 rows; no "already exists" error.
  3. `TestMigrateFailureIsFixForward`: MapFS where file `02_bad.sql` is invalid SQL → error mentions `02_bad.sql`; `01_ok.sql` table exists AND is recorded (1 row). Then run again with a fixed MapFS (`02_bad.sql` now valid) → all applied, `01_ok.sql` NOT re-executed (its file would fail on re-run if re-executed — e.g. `CREATE TABLE` without IF NOT EXISTS — so success proves resume).
  4. `TestMigrateRealMigrations`: `migrations.FS` against an empty DB → all core tables from 0002–0010 exist (`accounts`, `email_login_codes`, `sessions`, `auth_audit`, `profiles`, …); rerun → no error.

- [ ] **Step 2: Run tests, verify FAIL** (build error: undefined).

- [ ] **Step 3: Implement** `migrate.go` + `embed.go`.

- [ ] **Step 4: Run tests, verify PASS** — `go test ./internal/db/ ./migrations/`.

---

### Task 2: Config parsing (`cmd/omp-server`)

**Files:**
- Create: `backend/cmd/omp-server/config.go`
- Create: `backend/cmd/omp-server/config_test.go`

**Interfaces:**
- Produces: `type Config struct { DatabaseURL string; Addr string; DevEmailProvider bool; PairingTokenKey []byte }` and `func LoadConfig(getenv func(string) string) (Config, error)` — pure over an env accessor (no os.Setenv in tests).

Rules: `DATABASE_URL` required (non-empty); `ADDR` optional, default `":8080"`; `DEV_EMAIL_PROVIDER` optional, `"1"`/`"true"` (case-insensitive) → true, else false; `PAIRING_TOKEN_KEY` required: hex, exactly 64 hex chars → 32 bytes (same rule as `userdata/pairing.go:137`); invalid → error naming the variable. Errors prefixed `omp-server: `.

- [ ] **Step 1: Write the failing test** — table test over getenv maps: missing DATABASE_URL → error; missing PAIRING_TOKEN_KEY → error; wrong-length hex → error; non-hex → error; defaults when ADDR/DEV_EMAIL_PROVIDER unset; `DEV_EMAIL_PROVIDER=true` and `=1` → true; `=yes` → false. Plus a secret-hygiene assertion: every error message names the variable and NEVER contains the supplied value (test passes a distinctive fake value and asserts its absence from err.Error()).

- [ ] **Step 2: Run, verify FAIL** (undefined).

- [ ] **Step 3: Implement** (stdlib `os`, `encoding/hex`, `strings`, `fmt`).

- [ ] **Step 4: Run, verify PASS** — `go test ./cmd/omp-server/`.

---

### Task 3: Hijack-deadline wrapper (`cmd/omp-server`)

**Files:**
- Create: `backend/cmd/omp-server/hijack.go`
- Create: `backend/cmd/omp-server/hijack_test.go`

**Interfaces:**
- Consumes: nothing (stdlib only).
- Produces (consumed by Task 4): `withHijackCleaner(h http.Handler) http.Handler` middleware.

**Why (verified facts, do not re-litigate):**
- `net/http` sets an absolute write deadline on the raw conn before the handler when `WriteTimeout > 0` (`server.go:1042-1046`) and a whole-request read deadline when `ReadTimeout > 0` (`server.go:1103`).
- On the hijacked path the server returns early (`server.go:2140-2143`) and NEVER clears those deadlines (`SetWriteDeadline(time.Time{})` at 2145 is skipped).
- `coder/websocket` v1.8.16 `Accept` hijacks but does not clear raw-socket deadlines (`accept.go:160`; `netconn.go:207-229` manages internal timers only).
- Consequence: with timeouts set, every `/v1/events` socket would die on first read/write at the timeout mark.

**Implementation:** `hijackCleaner` struct wrapping `http.ResponseWriter`, implementing `http.Hijacker`: delegate to the inner Hijacker, then on the returned `net.Conn` call `SetReadDeadline(time.Time{})` and `SetWriteDeadline(time.Time{})` (log at Debug on error; TCP conns support deadlines). All other ResponseWriter methods pass through via embedding. Plus `withHijackCleaner(h http.Handler) http.Handler`: serves every request through `hijackCleaner{w}`; the deadline clear happens only on actual hijack, so plain HTTP responses are unaffected.

- [ ] **Step 1: Write the failing test** — fake inner `http.ResponseWriter` implementing `http.Hijacker` that returns a fake `net.Conn` recording `SetReadDeadline`/`SetWriteDeadline` calls; assert: wrapper.Hijack() delegates, both deadline clears recorded with zero time, error path propagates (inner Hijack error → returned, no clears). Plus: `withHijackCleaner` serves a plain handler unchanged (Write/Header pass through, no Hijack needed).

- [ ] **Step 2: Run, verify FAIL** (undefined).

- [ ] **Step 3: Implement** `hijack.go`.

- [ ] **Step 4: Run, verify PASS.**

---

### Task 4: Server binary (`cmd/omp-server/main.go`)

**Files:**
- Create: `backend/cmd/omp-server/main.go`
- Create: `backend/cmd/omp-server/janitor.go`
- Create: `backend/cmd/omp-server/janitor_test.go`

**Interfaces:**
- Consumes: `db.Migrate(ctx, pool, fsys) error` (Task 1), `migrations.FS`, `LoadConfig(getenv) (Config, error)` (Task 2), `withHijackCleaner(h http.Handler) http.Handler` (Task 3), and the domain constructors listed in the wiring.
- Produces: the runnable `omp-server` binary; `janitor.go` exports `sweepOnce`/`janitorLoop` used only inside cmd/omp-server.

**Wiring (every signature below verified against source 2026-12-21):**
1. `cfg, err := LoadConfig(os.Getenv)` → slog.Error + exit 1.
2. `pgxpool.ParseConfig(cfg.DatabaseURL)` → `pgxpool.NewWithConfig` → `pool.Ping(ctx)` (fail fast, exit 1 with reason; never log the URL).
3. `db.Migrate(ctx, pool, migrations.FS)` → exit 1 on error.
4. `authStore := auth.NewStore(pool)` (`store.go:68`); `authAuditor := auth.NewAuditor(pool)` (`audit.go:24`).
5. Email provider: `cfg.DevEmailProvider` → `auth.NewDevEmailProvider(slog.Default(), false)` (`provider.go:52`); else fatal "production email provider is not wired yet (follow-up: ADR-005)".
6. Auth limiters (`*userdata.IPLimiter`, per approved spec lines 118/133-135): code-email 3 per 15 min per email; code-IP 5 per min; verify-IP 5 per min. `auth.NewHandler(authStore, pool, provider, codeEmailLimiter, codeIPLimiter, verifyIPLimiter, authAuditor)` (`auth/handler.go:78-80`, 7 args).
7. Userdata: `svc := userdata.NewService(pool)` (`sync.go:278`); `svc.SetDeletionAuditor(userdata.NewPGDeletionAuditor(pool))` (`privacy.go:204`); `pairingSvc, err := userdata.NewPairingService(pool, cfg.PairingTokenKey, time.Now)` (`pairing.go:136`, exit 1 on err); `hub := userdata.NewHub()` (`handler.go:359`); `devices := userdata.NewDeviceRegistry(pool)` (`devices.go:84`).
8. Userdata limiters (same budgets as the approved test wiring, `handler_test.go:67-80`): push `NewPushLimiter(userdata.DefaultPushLimitPerMin=60, time.Minute)`; bootstrap `NewPushLimiter(userdata.DefaultBootstrapLimitPerMin=10, time.Minute)`; wipe `NewPushLimiter(userdata.DefaultWipeLimitPerMin=3, time.Minute)`; register `NewPushLimiter(10, time.Minute)`; start `NewIPLimiter(5, time.Minute)`; preview `NewIPLimiter(10, time.Minute)`; approve `NewIPLimiter(10, time.Minute)`; poll `NewIPLimiter(userdata.DefaultPollLimitPerIP=5, time.Minute)`; cancel `NewIPLimiter(userdata.DefaultCancelLimitPerIP=5, time.Minute)`.
9. `udHandler := userdata.NewHandler(svc, authStore, pushLimiter, bootstrapLimiter, wipeLimiter, registerLimiter, hub, pairingSvc, startLimiter, previewLimiter, approveLimiter, pollLimiter, cancelLimiter, devices)` — 14 args, `handler.go:469`. `authStore` satisfies `userdata.Sessions` (all 5 methods verified: `store.go:87,113,186,212,274`).
10. Root mux: `mux := http.NewServeMux(); mux.Handle("/v1/auth/", authHandler); mux.Handle("/", udHandler)` — no route overlap (auth: `/v1/auth/email/code|verify`, `/v1/auth/logout`; userdata: `/v1/sync/*`, `/v1/pairing/*`, `/v1/devices/*`, `/v1/events`, `/v1/userdata`; auth Handler 404s its own unknowns).
11. `srv := &http.Server{Addr: cfg.Addr, Handler: withHijackCleaner(mux), ReadHeaderTimeout: 5s, ReadTimeout: 30s, WriteTimeout: 30s, IdleTimeout: 120s}`. The wrapper (Task 3) is what makes WriteTimeout/ReadTimeout compatible with `/v1/events` — add a comment citing server.go:2140-2145.
12. Janitor (closes F7), in `janitor.go`: `sweepOnce(ctx, store, pool) (codes, sessions int, err error)` runs `auth.SweepExpiredCodes(ctx, pool)` (`codes.go:273`) + `store.SweepExpired(ctx)` (`store.go:316`); `janitorLoop(ctx, store, pool, interval)` ticks every interval (main passes 5 min), logs counts at Debug, errors at Error, never kills the process, returns on ctx.Done. main.go: `go janitorLoop(srvCtx, authStore, pool, 5*time.Minute)`.
13. Graceful shutdown: `signal.NotifyContext(ctx, os.Interrupt, syscall.SIGTERM)` → `srv.Shutdown(shutdownCtx)` with 10s timeout → `pool.Close()`. KNOWN MVP CAVEAT (document in code comment + report): `Shutdown` does not wait for hijacked WS conns (`server.go:3241`) — live `/v1/events` sockets are cut abruptly and in-flight WS queries may error against the closing pool; acceptable for MVP because no client is wired yet (ADR-030 app-wiring is a follow-up); drain support is a follow-up task.
14. Startup log: `slog.Info("server starting", "addr", cfg.Addr, "dev_email_provider", cfg.DevEmailProvider)` — never log DATABASE_URL/PAIRING_TOKEN_KEY.

- [ ] **Step 1: Write the failing janitor test** (`janitor_test.go`): `TestSweepOnceDeadPool` — pgxpool over an unreachable DSN (`postgres://omp:dummy@127.0.0.1:1/none`, ParseConfig+New, no Ping) → `sweepOnce` returns an error, does not panic; `TestJanitorLoopStopsOnCtx` — already-cancelled ctx → loop returns immediately; interval=10ms + dead pool → loop survives ≥1 failed tick and returns on ctx cancel.
- [ ] **Step 2: Run test, verify FAIL** (undefined: sweepOnce/janitorLoop).
- [ ] **Step 3: Implement** `janitor.go` + `main.go` per the wiring list. main.go is the composition root — no unit tests of its own; verified by build + smoke (Step 5).
- [ ] **Step 4: Build checks** — `go build ./...`, `go vet ./...`, `gofmt -l` all clean; `git diff go.mod go.sum` empty.
- [ ] **Step 5: Local smoke** (Docker available): throwaway `postgres:17-alpine` container → run server with `DATABASE_URL`, `PAIRING_TOKEN_KEY=$(64 hex)`, `DEV_EMAIL_PROVIDER=1` → expect: migrations log, `curl POST /v1/auth/email/code {"email":"smoke@example.com"}` → 202 + DevEmailProvider log line; `curl GET /v1/sync/state` → 401; restart the server against the SAME database → clean boot (no "already exists"); WS check optional (no client yet — deadline fix is unit-tested in Task 3); Ctrl-C → graceful shutdown log. Record ACTUAL outputs in the report (no invented results).

---

### Task 5: Documentation

**Files:**
- Modify: `backend/cmd/README.md` (scaffold → runnable component: what it serves, env vars, limits table)
- Modify: `docs/knowledge/11-ADR/ADR-005 Email Telegram Login.md` (note: server binary exists; production email provider still follow-up)
- Modify: `docs/knowledge/06-Backend/Accounts Billing and Entitlements.md` (facts: cmd/omp-server, migration runner, janitor wired — F7 closed)
- Modify: `docs/knowledge/11-ADR/ADR-030 Offline-First Identity Model.md` (backend production-wiring follow-up → done; client app-wiring remains)
- Modify: `docs/superpowers/specs/2026-12-21-adr005-auth-mvp-design.md` (small annotation on the §out-of-scope line: follow-up closed; do not rewrite history)

- [ ] **Step 1:** Edit each doc; facts only (no invented deploy claims).
- [ ] **Step 2:** Verify UTF-8 + line endings preserved (diff review; no re-encoding).

---

### Task 6: Verification suite + report

- [ ] **Step 1:** `node tools/ci/architecture-checks.mjs` from repo root (CI parity — new dirs must not trip structure rules).
- [ ] **Step 2:** `go test ./...` from `backend/` — full suite passes (baseline auth 54/54, userdata 209/209 + new db/config/hijack tests). Testcontainers: `$env:DOCKER_HOST='npipe:////./pipe/dockerDesktopLinuxEngine'`.
- [ ] **Step 3:** `gofmt -l backend/`, `go vet ./...`, `go build ./...` — clean.
- [ ] **Step 4:** Report to owner in Russian: результат, изменённые файлы, проверки + реальные результаты, документы, ограничения (нет production email-провайдера, нет TLS/Docker, WS-drain follow-up), риски, follow-up. NO commit/push without owner permission.

---

## Self-review (spec coverage)

- «Сервер запускается» — Task 4 + smoke incl. restart-against-same-DB (Task 4 Step 5).
- Миграции при старте, повторный запуск безопасен — Task 1 (schema_migrations, fix-forward) + Task 4 step 3.
- Оба домена на одном mux, без пересечений — Task 4 steps 10-11.
- Janitor F7 — Task 4 step 12 (SweepExpiredCodes + SweepExpired; F7 закрыт).
- WS-живучесть при security-таймаутах — Task 3 (hijackCleaner) + Task 4 step 11.
- Config без секретов в логах — Task 2 + Task 4 steps 2/14.
- Graceful shutdown + честная оговорка про WS — Task 4 step 13.
- Новые зависимости — запрещены; проверка `git diff go.mod go.sum` пуст (Task 4 Step 2).
- Утверждённые артефакты (миграции, domain-пакеты) не трогаются — Global Constraints.
- Документация — Task 5. Проверки — Task 6.
