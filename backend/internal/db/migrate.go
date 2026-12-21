package db

import (
	"context"
	"fmt"
	"io/fs"
	"strings"

	"github.com/jackc/pgx/v5/pgxpool"
)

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
// Each file runs as one multi-statement simple query: PostgreSQL wraps such
// a query in a single implicit transaction, so every file is atomic. There
// is deliberately NO wrapper transaction across files - migration
// 0006_canonical_infohash.sql carries its own BEGIN/COMMIT, which would
// break (or prematurely commit) any outer transaction. A failing file
// aborts the run with an error naming it; earlier files stay applied and
// recorded, the failed file is NOT recorded, and the next run resumes at
// the first unapplied file (fix-forward). Re-running against a fully
// migrated database is a no-op.
func Migrate(ctx context.Context, pool *pgxpool.Pool, fsys fs.FS) error {
	if _, err := pool.Exec(ctx, bookkeepingDDL); err != nil {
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
		if err := pool.QueryRow(ctx,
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
		if _, err := pool.Exec(ctx, string(sqlBytes)); err != nil {
			return fmt.Errorf("db: apply %s: %w", name, err)
		}
		if _, err := pool.Exec(ctx,
			`INSERT INTO schema_migrations (name) VALUES ($1)`, name); err != nil {
			return fmt.Errorf("db: record %s: %w", name, err)
		}
	}
	return nil
}
