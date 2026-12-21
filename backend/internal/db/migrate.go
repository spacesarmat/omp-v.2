package db

import (
	"context"
	"fmt"
	"io/fs"
	"strings"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
)

// migrateLockKey is the session advisory-lock key serializing migration
// runners across processes on the same database. Any fixed int64 is fine;
// it only has to be unique among this project's lock users.
const migrateLockKey int64 = 72657833

// bookkeepingDDL is the runner-owned schema_migrations table. It is
// deliberately NOT a migration file: it belongs to the runner, not to the
// domain schema, and it must exist before the first migration applies.
const bookkeepingDDL = `CREATE TABLE IF NOT EXISTS schema_migrations (
	name text primary key,
	applied_at timestamptz not null default now()
)`

// Migrate applies every *.sql file in fsys, in filename order (fs.ReadDir
// sorts), that is not yet recorded in schema_migrations.
//
// Concurrency: a session advisory lock (migrateLockKey, held on a dedicated
// connection for the whole run) serializes concurrent runners on the same
// database, so two processes cannot both observe a file as unapplied and
// execute it twice. A crashed runner's lock is released automatically when
// its backend connection dies.
//
// Atomicity: each file's bookkeeping INSERT and the file itself commit in
// ONE transaction, so a crash between them can never leave an applied
// migration without its record (which would make the next startup re-run a
// non-idempotent file and fail). Files WITHOUT their own transaction control
// rely on the runner's explicit Commit. File 0006 carries its own
// BEGIN/COMMIT: inside the runner transaction its BEGIN is a harmless
// no-op ("there is already a transaction in progress") and its COMMIT
// commits the bookkeeping row together with the file - the same atomic
// result. There is deliberately NO wrapper transaction ACROSS files: a
// failing file aborts only its own transaction (rolled back, NOT recorded),
// earlier files stay applied and recorded, and the next run resumes at the
// first unapplied file (fix-forward). Re-running against a fully migrated
// database is a no-op.
func Migrate(ctx context.Context, pool *pgxpool.Pool, fsys fs.FS) error {
	// Dedicated connection holding the advisory lock for the whole run;
	// session-level locks survive individual transactions and are released
	// when the connection is released/closed or the process dies.
	lockConn, err := pool.Acquire(ctx)
	if err != nil {
		return fmt.Errorf("db: acquire lock connection: %w", err)
	}
	defer lockConn.Release()
	if _, err := lockConn.Exec(ctx, `SELECT pg_advisory_lock($1)`, migrateLockKey); err != nil {
		return fmt.Errorf("db: acquire migration lock: %w", err)
	}
	defer func() {
		// Cleanup must survive the caller's cancellation (SIGTERM during
		// startup), but a dead database must not block it forever either:
		// a short independent timeout bounds the unlock. If the unlock
		// fails the connection is DISCARDED, never returned to the pool
		// with a live session lock. pgxpool.Conn (v5.13.0) has no public
		// Destroy; Hijack takes ownership (the deferred Release above is
		// then a no-op - verified: pgxpool conn.go returns early when the
		// resource is gone) and the bounded Close ALWAYS closes the
		// underlying net.Conn (verified: pgconn.Close), which makes
		// PostgreSQL drop the backend and release the session lock.
		unlockCtx, cancelUnlock := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
		defer cancelUnlock()
		if _, err := lockConn.Exec(unlockCtx, `SELECT pg_advisory_unlock($1)`, migrateLockKey); err != nil {
			closeCtx, cancelClose := context.WithTimeout(context.WithoutCancel(ctx), 5*time.Second)
			defer cancelClose()
			_ = lockConn.Hijack().Close(closeCtx)
		}
	}()

	// ALL statements below run through lockConn, never through the pool:
	// with pool_max_conns=1 the lock connection IS the pool's only
	// connection, and a second borrow would block until Migrate returns
	// (Greptile PR #66 P1). Running everything on one connection also
	// keeps lock, bookkeeping and file DDL on the same backend, which is
	// exactly what the advisory lock is meant to serialize.
	if _, err := lockConn.Exec(ctx, bookkeepingDDL); err != nil {
		return fmt.Errorf("db: create schema_migrations: %w", err)
	}
	entries, err := fs.ReadDir(fsys, ".")
	if err != nil {
		return fmt.Errorf("db: read migrations: %w", err)
	}
	for _, entry := range entries {
		if entry.IsDir() || !strings.HasSuffix(entry.Name(), ".sql") {
			continue
		}
		name := entry.Name()
		var recorded int
		if err := lockConn.QueryRow(ctx,
			`SELECT count(*) FROM schema_migrations WHERE name = $1`, name).Scan(&recorded); err != nil {
			return fmt.Errorf("db: check %s: %w", name, err)
		}
		if recorded > 0 {
			continue
		}
		sqlBytes, err := fs.ReadFile(fsys, name)
		if err != nil {
			return fmt.Errorf("db: read %s: %w", name, err)
		}
		// One transaction per file: bookkeeping row + file content commit
		// together (see the atomicity note above).
		tx, err := lockConn.Begin(ctx)
		if err != nil {
			return fmt.Errorf("db: begin %s: %w", name, err)
		}
		if _, err := tx.Exec(ctx,
			`INSERT INTO schema_migrations (name) VALUES ($1)`, name); err != nil {
			_ = tx.Rollback(ctx)
			return fmt.Errorf("db: record %s: %w", name, err)
		}
		if _, err := tx.Exec(ctx, string(sqlBytes)); err != nil {
			_ = tx.Rollback(ctx)
			return fmt.Errorf("db: apply %s: %w", name, err)
		}
		// For files carrying their own COMMIT this is a harmless no-op
		// (PostgreSQL answers "there is no transaction in progress"); the
		// file's own COMMIT already committed the row above atomically.
		if err := tx.Commit(ctx); err != nil {
			_ = tx.Rollback(ctx)
			return fmt.Errorf("db: commit %s: %w", name, err)
		}
	}
	return nil
}
