// Package userdata holds the server-side sync domain (plan 4): the per-account
// seq allocator, the syncable-entity service and the QR-pairing state.
//
// Task 4.1 scope: the schema (migrations/0002_userdata.sql) and the
// monotonic per-account seq - the virtual FAMILY_PROFILE_ID never stores
// data.
package userdata

import (
	"context"
	"errors"
	"os"
	"path/filepath"
	"sort"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/testcontainers/testcontainers-go"
	"github.com/testcontainers/testcontainers-go/modules/postgres"
	"github.com/testcontainers/testcontainers-go/wait"
)

var testPool *pgxpool.Pool

func TestMain(m *testing.M) {
	ctx := context.Background()
	container, err := postgres.Run(ctx, "docker.io/library/postgres:17-alpine",
		postgres.WithDatabase("omp_userdata_test"),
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
	// Apply every migration in order (0002 schema, 0003 deletion audit,
	// future ones included): sorted filenames, *.sql only (README excluded).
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

func TestParallelSeqAllocationsAreUniqueAndGapless(t *testing.T) {
	ctx := context.Background()
	account := newUUID()

	const allocators = 16
	var wg sync.WaitGroup
	seqs := make([]int64, allocators)
	errs := make([]error, allocators)
	for i := 0; i < allocators; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			seqs[i], errs[i] = NextSeq(ctx, testPool, account)
		}(i)
	}
	wg.Wait()

	seen := map[int64]bool{}
	for i, err := range errs {
		if err != nil {
			t.Fatalf("allocator %d: %v", i, err)
		}
		if seen[seqs[i]] {
			t.Fatalf("duplicate seq %d allocated twice", seqs[i])
		}
		seen[seqs[i]] = true
	}
	// Gapless: the first account's allocations are exactly 1..allocators.
	for i := int64(1); i <= allocators; i++ {
		if !seen[i] {
			t.Fatalf("seq %d missing: allocations are not gapless", i)
		}
	}

	// A different account starts at 1 (seq is per-account).
	other, err := NextSeq(ctx, testPool, newUUID())
	if err != nil {
		t.Fatalf("other account: %v", err)
	}
	if other != 1 {
		t.Fatalf("other account first seq = %d, want 1", other)
	}
}

// ADR-030 phase 2 (D6.2c/Q6): bootstrap of an account with zero live personal
// profiles is legal - an empty snapshot without error. The server creates
// NOTHING (the server-side first-profile generation was removed); the client
// owns creation via a push op, so a fresh account stays empty until some
// device syncs its client-created profile.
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

func TestFamilyProfileIDRejectsDataOwnership(t *testing.T) {
	if err := ValidateDataProfileID(FamilyProfileID); !errors.Is(err, ErrFamilyProfileReadOnly) {
		t.Fatalf("family profile id: err = %v, want ErrFamilyProfileReadOnly", err)
	}
	if err := ValidateDataProfileID(newUUID()); err != nil {
		t.Fatalf("regular profile id rejected: %v", err)
	}
}
