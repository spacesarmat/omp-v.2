// Package db holds the backend startup migration runner (server binary
// wiring: cmd/omp-server). Migrations live in backend/migrations/*.sql and
// are embedded by package migrations; Migrate applies them per-file with a
// runner-owned schema_migrations bookkeeping table (resumable, fix-forward).
package db

import (
	"context"
	"net/url"
	"os"
	"strings"
	"sync"
	"testing"
	"testing/fstest"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/spacesarmat/omp-v.2/backend/migrations"
	"github.com/testcontainers/testcontainers-go"
	"github.com/testcontainers/testcontainers-go/modules/postgres"
	"github.com/testcontainers/testcontainers-go/wait"
)

// Unlike the auth/userdata harnesses (which apply every migration to a
// shared DB), the runner tests need EMPTY databases to migrate themselves.
// TestMain therefore starts the container without applying anything, and
// every test gets its own fresh database via newTestDB.
var (
	adminPool    *pgxpool.Pool
	adminConnStr string
)

func TestMain(m *testing.M) {
	ctx := context.Background()
	container, err := postgres.Run(ctx, "docker.io/library/postgres:17-alpine",
		postgres.WithDatabase("omp_db_test"),
		postgres.WithUsername("omp"),
		// Throwaway credentials for the ephemeral test container only.
		postgres.WithPassword("dummy-container-password"),
		testcontainers.WithWaitStrategy(
			wait.ForLog("database system is ready to accept connections").
				WithOccurrence(2).WithStartupTimeout(90*time.Second)),
	)
	if err != nil {
		panic("start postgres container: " + err.Error())
	}
	adminConnStr, err = container.ConnectionString(ctx, "sslmode=disable")
	if err != nil {
		_ = container.Terminate(ctx)
		panic("connection string: " + err.Error())
	}
	adminPool, err = pgxpool.New(ctx, adminConnStr)
	if err != nil {
		_ = container.Terminate(ctx)
		panic("pool: " + err.Error())
	}
	code := m.Run()
	adminPool.Close()
	_ = container.Terminate(context.Background())
	os.Exit(code)
}

// newTestDB creates a fresh empty database in the shared container and
// returns a pool connected to it. Cleanup drops it WITH (FORCE) (PG 13+).
func newTestDB(t *testing.T) *pgxpool.Pool {
	t.Helper()
	name := "dbtest_" + strings.NewReplacer("/", "_", " ", "_").Replace(strings.ToLower(t.Name()))
	ctx := context.Background()
	if _, err := adminPool.Exec(ctx, "CREATE DATABASE "+name); err != nil {
		t.Fatalf("create database %s: %v", name, err)
	}
	u, err := url.Parse(adminConnStr)
	if err != nil {
		t.Fatalf("parse admin connection string: %v", err)
	}
	u.Path = "/" + name
	pool, err := pgxpool.New(ctx, u.String())
	if err != nil {
		t.Fatalf("pool for %s: %v", name, err)
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		t.Fatalf("ping %s: %v", name, err)
	}
	t.Cleanup(func() {
		pool.Close()
		if _, err := adminPool.Exec(context.Background(), "DROP DATABASE "+name+" WITH (FORCE)"); err != nil {
			t.Errorf("drop database %s: %v", name, err)
		}
	})
	return pool
}

func tableExists(t *testing.T, pool *pgxpool.Pool, table string) bool {
	t.Helper()
	var n int
	if err := pool.QueryRow(context.Background(),
		`SELECT count(*) FROM information_schema.tables
		  WHERE table_schema = 'public' AND table_name = $1`, table).Scan(&n); err != nil {
		t.Fatalf("tableExists(%s): %v", table, err)
	}
	return n == 1
}

func migrationCount(t *testing.T, pool *pgxpool.Pool) int {
	t.Helper()
	var n int
	if err := pool.QueryRow(context.Background(), `SELECT count(*) FROM schema_migrations`).Scan(&n); err != nil {
		t.Fatalf("migrationCount: %v", err)
	}
	return n
}

func sqlFile(content string) *fstest.MapFile { return &fstest.MapFile{Data: []byte(content)} }

// TestMigrateFreshDB: empty DB + three valid fixture files -> all applied,
// all tables exist, schema_migrations records every file.
func TestMigrateFreshDB(t *testing.T) {
	pool := newTestDB(t)
	fsys := fstest.MapFS{
		"01_a.sql": sqlFile("CREATE TABLE t_one (id integer primary key);"),
		"02_b.sql": sqlFile("CREATE TABLE t_two (id integer primary key);"),
		"03_c.sql": sqlFile("CREATE TABLE t_three (id integer primary key);"),
	}
	if err := Migrate(context.Background(), pool, fsys); err != nil {
		t.Fatalf("Migrate: %v", err)
	}
	for _, tbl := range []string{"t_one", "t_two", "t_three"} {
		if !tableExists(t, pool, tbl) {
			t.Errorf("table %s missing after Migrate", tbl)
		}
	}
	if n := migrationCount(t, pool); n != 3 {
		t.Errorf("schema_migrations rows = %d, want 3", n)
	}
}

// TestMigrateRerunIsNoop: the server-restart case. A second Migrate against
// an already-migrated DB must succeed without re-executing anything (the
// fixture CREATE TABLEs lack IF NOT EXISTS, so any re-run would error).
func TestMigrateRerunIsNoop(t *testing.T) {
	pool := newTestDB(t)
	fsys := fstest.MapFS{
		"01_a.sql": sqlFile("CREATE TABLE t_one (id integer primary key);"),
		"02_b.sql": sqlFile("CREATE TABLE t_two (id integer primary key);"),
		"03_c.sql": sqlFile("CREATE TABLE t_three (id integer primary key);"),
	}
	if err := Migrate(context.Background(), pool, fsys); err != nil {
		t.Fatalf("Migrate (first run): %v", err)
	}
	if err := Migrate(context.Background(), pool, fsys); err != nil {
		t.Fatalf("Migrate (rerun): %v", err)
	}
	if n := migrationCount(t, pool); n != 3 {
		t.Errorf("schema_migrations rows = %d, want 3", n)
	}
}

// TestMigrateFailureIsFixForward: a failing file aborts the run with an
// error naming it; earlier files stay applied and recorded; the failed file
// is NOT recorded; a corrected re-run resumes and does NOT re-execute the
// earlier file (its CREATE TABLE lacks IF NOT EXISTS, so a re-run would
// error - success proves the resume).
func TestMigrateFailureIsFixForward(t *testing.T) {
	pool := newTestDB(t)
	bad := fstest.MapFS{
		"01_ok.sql":  sqlFile("CREATE TABLE t_one (id integer primary key);"),
		"02_bad.sql": sqlFile("THIS IS NOT SQL;"),
		"03_ok.sql":  sqlFile("CREATE TABLE t_three (id integer primary key);"),
	}
	err := Migrate(context.Background(), pool, bad)
	if err == nil {
		t.Fatal("Migrate with invalid 02_bad.sql: expected error, got nil")
	}
	if !strings.Contains(err.Error(), "02_bad.sql") {
		t.Errorf("error %q does not name the failing file 02_bad.sql", err)
	}
	if !tableExists(t, pool, "t_one") {
		t.Error("01_ok.sql should have been applied before the failure")
	}
	if tableExists(t, pool, "t_two") {
		t.Error("t_two must not exist: 02_bad.sql is invalid SQL")
	}
	if n := migrationCount(t, pool); n != 1 {
		t.Errorf("schema_migrations rows = %d, want 1 (only 01_ok.sql)", n)
	}

	fixed := fstest.MapFS{
		"01_ok.sql":  sqlFile("CREATE TABLE t_one (id integer primary key);"),
		"02_bad.sql": sqlFile("CREATE TABLE t_two (id integer primary key);"),
		"03_ok.sql":  sqlFile("CREATE TABLE t_three (id integer primary key);"),
	}
	if err := Migrate(context.Background(), pool, fixed); err != nil {
		t.Fatalf("Migrate after fix: %v (01_ok.sql must not be re-executed)", err)
	}
	if !tableExists(t, pool, "t_two") || !tableExists(t, pool, "t_three") {
		t.Error("t_two/t_three missing after the fix-forward run")
	}
	if n := migrationCount(t, pool); n != 3 {
		t.Errorf("schema_migrations rows = %d, want 3", n)
	}
}

// TestMigrateSelfCommitFileIsAtomicWithBookkeeping: a migration file that
// carries its own BEGIN/COMMIT (like 0006_canonical_infohash.sql) must have
// its bookkeeping row committed in the SAME transaction: a later failing
// file must leave the self-committing file applied AND recorded, with no
// crash window between "file applied" and "record written".
func TestMigrateSelfCommitFileIsAtomicWithBookkeeping(t *testing.T) {
	pool := newTestDB(t)
	fsys := fstest.MapFS{
		"01_self.sql": sqlFile("BEGIN;\nCREATE TABLE t_self (id integer primary key);\nCOMMIT;"),
		"02_bad.sql":  sqlFile("THIS IS NOT SQL;"),
	}
	err := Migrate(context.Background(), pool, fsys)
	if err == nil {
		t.Fatal("Migrate with invalid 02_bad.sql: expected error, got nil")
	}
	if !strings.Contains(err.Error(), "02_bad.sql") {
		t.Errorf("error %q does not name the failing file 02_bad.sql", err)
	}
	if !tableExists(t, pool, "t_self") {
		t.Error("t_self missing: the self-committing file must stay applied")
	}
	if n := migrationCount(t, pool); n != 1 {
		t.Errorf("schema_migrations rows = %d, want 1 (self-commit file recorded atomically with its DDL)", n)
	}
}

// TestMigrateConcurrentRunners: two runners against the same database must
// be serialized by the advisory lock: both succeed and every file is applied
// exactly once. Without the lock, both can observe a file as unapplied and
// one fails on the other's unconditional CREATE TABLE.
func TestMigrateConcurrentRunners(t *testing.T) {
	pool := newTestDB(t)
	errs := make([]error, 2)
	var wg sync.WaitGroup
	for i := range 2 {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			errs[i] = Migrate(context.Background(), pool, migrations.FS)
		}(i)
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Errorf("concurrent runner %d: %v", i, err)
		}
	}
	if n := migrationCount(t, pool); n != 10 {
		t.Errorf("schema_migrations rows = %d, want 10 (0002-0011, each applied exactly once)", n)
	}
}

// newTestDBSingleConn creates a fresh empty database and returns a pool
// capped at ONE connection (pool_max_conns=1, the pgx DSN knob). It
// reproduces the single-connection-pool shape: code that holds the lock
// connection and then borrows ANOTHER connection from the same pool
// deadlocks forever (Greptile PR #66 P1).
func newTestDBSingleConn(t *testing.T) *pgxpool.Pool {
	t.Helper()
	name := "dbtest_single_" + strings.NewReplacer("/", "_", " ", "_").Replace(strings.ToLower(t.Name()))
	ctx := context.Background()
	if _, err := adminPool.Exec(ctx, "CREATE DATABASE "+name); err != nil {
		t.Fatalf("create database %s: %v", name, err)
	}
	u, err := url.Parse(adminConnStr)
	if err != nil {
		t.Fatalf("parse admin connection string: %v", err)
	}
	u.Path = "/" + name
	q := u.Query()
	q.Set("pool_max_conns", "1")
	u.RawQuery = q.Encode()
	cfg, err := pgxpool.ParseConfig(u.String())
	if err != nil {
		t.Fatalf("parse single-conn config: %v", err)
	}
	cfg.MaxConns = 1
	pool, err := pgxpool.NewWithConfig(ctx, cfg)
	if err != nil {
		t.Fatalf("pool for %s: %v", name, err)
	}
	if err := pool.Ping(ctx); err != nil {
		pool.Close()
		t.Fatalf("ping %s: %v", name, err)
	}
	t.Cleanup(func() {
		pool.Close()
		if _, err := adminPool.Exec(context.Background(), "DROP DATABASE "+name+" WITH (FORCE)"); err != nil {
			t.Errorf("drop database %s: %v", name, err)
		}
	})
	return pool
}

// TestMigrateSingleConnectionPool: Migrate must not deadlock when the pool
// allows only ONE connection - the advisory-lock connection is the pool's
// only resource, so every migration statement has to run through it.
func TestMigrateSingleConnectionPool(t *testing.T) {
	pool := newTestDBSingleConn(t)
	// Cancellable context handed to Migrate: if the guarded deadlock ever
	// returns, the blocked Migrate call aborts via ctx, so the deferred
	// pool.Close() in cleanup cannot hang on the connection the goroutine
	// still holds (Greptile PR #66 P2: otherwise the test stalls until
	// the outer timeout).
	ctx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
	defer cancel()
	done := make(chan error, 1)
	go func() { done <- Migrate(ctx, pool, migrations.FS) }()
	select {
	case err := <-done:
		if err != nil {
			t.Fatalf("Migrate with pool_max_conns=1: %v", err)
		}
	case <-ctx.Done():
		cancel() // unblock the goroutine before cleanup closes the pool
		t.Fatal("Migrate did not finish within 10s on a single-connection pool (lock connection held, second borrow blocked)")
	}
	if n := migrationCount(t, pool); n != 10 {
		t.Errorf("schema_migrations rows = %d, want 10 (0002-0011)", n)
	}
}

// TestMigrateRealMigrations: the embedded production set (0002-0011) applies
// cleanly to an empty DB, records all 10 files, and reruns without error.
func TestMigrateRealMigrations(t *testing.T) {
	pool := newTestDB(t)
	if err := Migrate(context.Background(), pool, migrations.FS); err != nil {
		t.Fatalf("Migrate(real migrations): %v", err)
	}
	for _, tbl := range []string{
		"profiles",          // 0002
		"deletion_audit",    // 0003
		"accounts",          // 0010
		"email_login_codes", // 0010
		"sessions",          // 0010
		"auth_audit",        // 0010
	} {
		if !tableExists(t, pool, tbl) {
			t.Errorf("table %s missing after real migrations", tbl)
		}
	}
	if n := migrationCount(t, pool); n != 10 {
		t.Errorf("schema_migrations rows = %d, want 10 (0002-0011)", n)
	}
	if err := Migrate(context.Background(), pool, migrations.FS); err != nil {
		t.Fatalf("Migrate rerun: %v", err)
	}
}
