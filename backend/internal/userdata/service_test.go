// Package userdata holds the server-side sync domain (plan 4): the per-account
// seq allocator, the syncable-entity service and the QR-pairing state.
//
// Task 4.1 scope: the schema (migrations/0002_userdata.sql), the monotonic
// per-account seq, and the first personal profile («Мой профиль», adult) an
// account gets on creation - the virtual FAMILY_PROFILE_ID never stores data.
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

func TestEnsureFirstProfileIsIdempotentAndNeverFamily(t *testing.T) {
	ctx := context.Background()
	account := newUUID()

	if err := EnsureFirstProfile(ctx, testPool, account); err != nil {
		t.Fatalf("first ensure: %v", err)
	}
	if err := EnsureFirstProfile(ctx, testPool, account); err != nil {
		t.Fatalf("repeat ensure: %v", err)
	}

	var count int
	var name, kind string
	var familyVisible bool
	row := testPool.QueryRow(ctx,
		`SELECT name, kind, family_visible FROM profiles WHERE account_id = $1`, account)
	if err := row.Scan(&name, &kind, &familyVisible); err != nil {
		t.Fatalf("scan profile: %v", err)
	}
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM profiles WHERE account_id = $1`, account).Scan(&count); err != nil {
		t.Fatalf("count: %v", err)
	}
	if count != 1 {
		t.Fatalf("profiles = %d, want exactly 1 (idempotent creation)", count)
	}
	if name != FirstProfileName {
		t.Fatalf("name = %q, want %q", name, FirstProfileName)
	}
	if kind != "adult" {
		t.Fatalf("kind = %q, want adult", kind)
	}
	if !familyVisible {
		t.Fatalf("family_visible = false, want true for the adult first profile")
	}

	// The virtual family screen is never stored as a profile row.
	var familyCount int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM profiles WHERE account_id = $1 AND profile_id = $2`,
		account, FamilyProfileID).Scan(&familyCount); err != nil {
		t.Fatalf("family count: %v", err)
	}
	if familyCount != 0 {
		t.Fatalf("family profile row stored (%d), must stay virtual", familyCount)
	}
}

// Greptile P1: concurrent first-profile creation for one new account must
// not race into a profiles_name_unique violation - the per-account advisory
// lock serializes the check-then-insert (the ON CONFLICT clause only covers
// the primary key, and every call generates a fresh profile UUID).
func TestEnsureFirstProfileConcurrent(t *testing.T) {
	ctx := context.Background()
	account := newUUID()

	const callers = 8
	var wg sync.WaitGroup
	errs := make([]error, callers)
	for i := 0; i < callers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			errs[i] = EnsureFirstProfile(ctx, testPool, account)
		}(i)
	}
	wg.Wait()
	for i, err := range errs {
		if err != nil {
			t.Fatalf("concurrent ensure %d: %v", i, err)
		}
	}

	var count int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM profiles WHERE account_id = $1`, account).Scan(&count); err != nil {
		t.Fatalf("count: %v", err)
	}
	if count != 1 {
		t.Fatalf("profiles = %d, want exactly 1 (concurrent creation)", count)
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
