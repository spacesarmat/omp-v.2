// Package auth holds the Account/Auth domain (ADR-005 MVP): accounts,
// passwordless email codes, persistent sessions.
//
// Task 1 scope: the schema (migrations/0010_auth.sql) and the shared
// testcontainers harness (testPool) consumed by every auth test.
package auth

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"testing"
	"time"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgconn"
	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/testcontainers/testcontainers-go"
	"github.com/testcontainers/testcontainers-go/modules/postgres"
	"github.com/testcontainers/testcontainers-go/wait"
)

var testPool *pgxpool.Pool

func TestMain(m *testing.M) {
	ctx := context.Background()
	container, err := postgres.Run(ctx, "docker.io/library/postgres:17-alpine",
		postgres.WithDatabase("omp_auth_test"),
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
	connStr, err := container.ConnectionString(ctx, "sslmode=disable")
	if err != nil {
		_ = container.Terminate(ctx)
		panic("connection string: " + err.Error())
	}
	testPool, err = pgxpool.New(ctx, connStr)
	if err != nil {
		_ = container.Terminate(ctx)
		panic("pool: " + err.Error())
	}
	// Apply every migration in order (userdata schema 0002 through the auth
	// schema 0010, future ones included): sorted filenames, *.sql only
	// (README excluded).
	migDir := filepath.Join("..", "..", "migrations")
	entries, err := os.ReadDir(migDir)
	if err != nil {
		testPool.Close()
		_ = container.Terminate(ctx)
		panic("migrations dir: " + err.Error())
	}
	sort.Slice(entries, func(i, j int) bool { return entries[i].Name() < entries[j].Name() })
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".sql") {
			continue
		}
		sql, err := os.ReadFile(filepath.Join(migDir, entry.Name()))
		if err != nil {
			testPool.Close()
			_ = container.Terminate(ctx)
			panic("migration: " + err.Error())
		}
		if _, err := testPool.Exec(ctx, string(sql)); err != nil {
			testPool.Close()
			_ = container.Terminate(ctx)
			panic("apply migration " + entry.Name() + ": " + err.Error())
		}
	}
	code := m.Run()
	testPool.Close()
	_ = container.Terminate(context.Background())
	os.Exit(code)
}

func newUUID() uuid.UUID { return uuid.New() }

func mustExec(t *testing.T, sql string, args ...any) {
	t.Helper()
	if _, err := testPool.Exec(context.Background(), sql, args...); err != nil {
		t.Fatalf("exec %q: %v", sql, err)
	}
}

// mustFailWithSQLState asserts the statement fails with the given PostgreSQL
// SQLSTATE (23505 = unique_violation, 23503 = foreign_key_violation), so a
// schema test cannot pass on an unrelated error.
func mustFailWithSQLState(t *testing.T, sql string, args []any, wantSQLState string) {
	t.Helper()
	_, err := testPool.Exec(context.Background(), sql, args...)
	if err == nil {
		t.Fatalf("exec %q: expected failure (%s), got success", sql, wantSQLState)
	}
	var pgErr *pgconn.PgError
	if !errors.As(err, &pgErr) {
		t.Fatalf("exec %q: err = %v, want *pgconn.PgError", sql, err)
	}
	if pgErr.Code != wantSQLState {
		t.Fatalf("exec %q: SQLSTATE = %q, want %q (%s)", sql, pgErr.Code, wantSQLState, pgErr.Message)
	}
}

// accounts (design §2): email is UNIQUE but nullable - a duplicate email
// INSERT must fail, and two NULL-email accounts must coexist (telegram-ready:
// a telegram-only account arrives later WITHOUT a schema change).
func TestSchemaAccounts(t *testing.T) {
	dup := newUUID()
	mustExec(t, `INSERT INTO accounts (id, email) VALUES ($1, $2)`, dup, "schema-accounts@example.com")
	t.Cleanup(func() { mustExec(t, `DELETE FROM accounts WHERE id = $1`, dup) })

	mustFailWithSQLState(t, `INSERT INTO accounts (id, email) VALUES ($1, $2)`,
		[]any{newUUID(), "schema-accounts@example.com"}, "23505")

	// NULL email repeats (Postgres UNIQUE admits multiple NULLs).
	nullA, nullB := newUUID(), newUUID()
	mustExec(t, `INSERT INTO accounts (id, email) VALUES ($1, NULL)`, nullA)
	mustExec(t, `INSERT INTO accounts (id, email) VALUES ($1, NULL)`, nullB)
	t.Cleanup(func() {
		mustExec(t, `DELETE FROM accounts WHERE id = $1`, nullA)
		mustExec(t, `DELETE FROM accounts WHERE id = $1`, nullB)
	})
}

// email_login_codes (design §2): a code row with code_hash/expires_at
// inserts cleanly; attempts defaults to 0 and consumed_at starts NULL.
func TestSchemaEmailLoginCodes(t *testing.T) {
	id := newUUID()
	mustExec(t, `INSERT INTO email_login_codes (id, email, code_hash, expires_at)
	              VALUES ($1, $2, $3, now() + interval '10 minutes')`,
		id, "schema-codes@example.com", strings.Repeat("ab", 32))
	t.Cleanup(func() { mustExec(t, `DELETE FROM email_login_codes WHERE id = $1`, id) })

	var attempts int
	var consumedNull bool
	if err := testPool.QueryRow(context.Background(),
		`SELECT attempts, consumed_at IS NULL FROM email_login_codes WHERE id = $1`, id).
		Scan(&attempts, &consumedNull); err != nil {
		t.Fatalf("select code: %v", err)
	}
	if attempts != 0 {
		t.Fatalf("attempts = %d, want 0 (DEFAULT)", attempts)
	}
	if !consumedNull {
		t.Fatal("consumed_at is not NULL on a fresh code")
	}
}

// sessions (design §2): account_id is a FK to accounts - a session for a
// missing account must fail; device_id is nullable (NULL = user session).
func TestSchemaSessions(t *testing.T) {
	account := newUUID()
	mustExec(t, `INSERT INTO accounts (id, email) VALUES ($1, $2)`, account, "schema-sessions@example.com")
	t.Cleanup(func() { mustExec(t, `DELETE FROM accounts WHERE id = $1`, account) })

	mustFailWithSQLState(t, `INSERT INTO sessions (token_hash, account_id, device_id) VALUES ($1, $2, $3)`,
		[]any{strings.Repeat("01", 32), newUUID(), nil}, "23503")

	// NULL device_id (user session) is allowed.
	userToken := strings.Repeat("10", 32)
	mustExec(t, `INSERT INTO sessions (token_hash, account_id, device_id) VALUES ($1, $2, NULL)`,
		userToken, account)
	t.Cleanup(func() { mustExec(t, `DELETE FROM sessions WHERE token_hash = $1`, userToken) })

	// A device session (device_id set) coexists with the user session.
	deviceToken := strings.Repeat("11", 32)
	mustExec(t, `INSERT INTO sessions (token_hash, account_id, device_id) VALUES ($1, $2, $3)`,
		deviceToken, account, "tv-living-room")
	t.Cleanup(func() { mustExec(t, `DELETE FROM sessions WHERE token_hash = $1`, deviceToken) })
}

// auth_audit (design §2): an audit event inserts cleanly; only event is
// required (email_hash/account_id/ip are nullable locators) and created_at
// defaults to now().
func TestSchemaAuthAudit(t *testing.T) {
	full := newUUID()
	mustExec(t, `INSERT INTO auth_audit (id, event, email_hash, account_id, ip)
	              VALUES ($1, $2, $3, $4, $5)`,
		full, "code_requested", strings.Repeat("cd", 32), newUUID(), "203.0.113.7")
	t.Cleanup(func() { mustExec(t, `DELETE FROM auth_audit WHERE id = $1`, full) })

	minimal := newUUID()
	mustExec(t, `INSERT INTO auth_audit (id, event) VALUES ($1, $2)`, minimal, "login")
	t.Cleanup(func() { mustExec(t, `DELETE FROM auth_audit WHERE id = $1`, minimal) })

	var event string
	var createdAtSet bool
	if err := testPool.QueryRow(context.Background(),
		`SELECT event, created_at IS NOT NULL FROM auth_audit WHERE id = $1`, full).
		Scan(&event, &createdAtSet); err != nil {
		t.Fatalf("select audit: %v", err)
	}
	if event != "code_requested" {
		t.Fatalf("event = %q, want code_requested", event)
	}
	if !createdAtSet {
		t.Fatal("created_at is NULL (DEFAULT now() not applied)")
	}
}
