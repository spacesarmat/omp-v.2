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

	"github.com/google/uuid"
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

	creation, err := EnsureFirstProfile(ctx, testPool, account)
	if err != nil {
		t.Fatalf("first ensure: %v", err)
	}
	if !creation.Created {
		t.Fatal("first ensure created = false, want true (fresh account)")
	}
	if creation.Seq != 1 {
		t.Fatalf("first ensure seq = %d, want 1 (fresh account's first seq)", creation.Seq)
	}
	creation, err = EnsureFirstProfile(ctx, testPool, account)
	if err != nil {
		t.Fatalf("repeat ensure: %v", err)
	}
	if creation.Created {
		t.Fatal("repeat ensure created = true, want false (a live profile exists)")
	}
	if creation.Seq != 0 {
		t.Fatalf("repeat ensure seq = %d, want 0 (nothing created)", creation.Seq)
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
	type ensureResult struct {
		creation ProfileCreation
		err      error
	}
	results := make([]ensureResult, callers)
	for i := 0; i < callers; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			creation, err := EnsureFirstProfile(ctx, testPool, account)
			results[i] = ensureResult{creation: creation, err: err}
		}(i)
	}
	wg.Wait()
	// Exactly ONE caller created the profile: the created flag is the
	// creation signal handleBootstrap turns into a userdata.changed notice,
	// so it must never fire twice (nor zero times) for one account.
	var createdCount int
	for i, res := range results {
		if res.err != nil {
			t.Fatalf("concurrent ensure %d: %v", i, res.err)
		}
		if res.creation.Created {
			createdCount++
			if res.creation.Seq <= 0 {
				t.Fatalf("concurrent ensure %d: creation seq = %d, want a positive seq", i, res.creation.Seq)
			}
		}
	}
	if createdCount != 1 {
		t.Fatalf("concurrent ensure creators = %d, want exactly 1 (advisory lock serializes creation)", createdCount)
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

// Task 5 (plan 4.5): Bootstrap guarantees the first personal profile - a
// fresh account bootstraps into exactly one live profile («Мой профиль»).
// EnsureFirstProfile runs BEFORE the read-only snapshot transaction, so the
// snapshot always carries at least one personal profile.
func TestBootstrapCreatesFirstProfile(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	resp, creation, err := svc.Bootstrap(ctx, account)
	if err != nil {
		t.Fatalf("bootstrap: %v", err)
	}
	if !creation.Created {
		t.Fatal("bootstrap created = false, want true (fresh account: the first profile was created)")
	}
	if creation.Seq != 1 {
		t.Fatalf("bootstrap creation seq = %d, want 1 (the first profile's seq)", creation.Seq)
	}

	// Snapshot map: exactly one profile row - the first profile.
	rows := resp.Snapshot["profiles"]
	if len(rows) != 1 {
		t.Fatalf("bootstrap snapshot profiles = %d rows, want exactly 1 (guaranteed first profile)", len(rows))
	}
	row := rows[0]
	if row["name"] != FirstProfileName {
		t.Fatalf("profile name = %v, want %q", row["name"], FirstProfileName)
	}
	if row["kind"] != "adult" {
		t.Fatalf("profile kind = %v, want adult", row["kind"])
	}
	if row["familyVisible"] != true {
		t.Fatalf("profile familyVisible = %v, want true", row["familyVisible"])
	}
	if row["deleted"] != false {
		t.Fatalf("profile deleted = %v, want false (live profile)", row["deleted"])
	}

	// Response cursor/generation stay sane: the first profile took seq 1 and
	// a fresh account has never been wiped.
	if resp.Cursor != 1 {
		t.Fatalf("bootstrap cursor = %d, want 1 (the first profile's seq)", resp.Cursor)
	}
	if resp.Generation != 0 {
		t.Fatalf("bootstrap generation = %d, want 0 (fresh account)", resp.Generation)
	}

	// Direct SQL: exactly one stored row, matching the snapshot.
	var count int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM profiles WHERE account_id = $1`, account).Scan(&count); err != nil {
		t.Fatalf("count: %v", err)
	}
	if count != 1 {
		t.Fatalf("profiles = %d, want exactly 1", count)
	}
	var profileID, name, kind string
	var familyVisible, deleted bool
	if err := testPool.QueryRow(ctx,
		`SELECT profile_id::text, name, kind, family_visible, deleted FROM profiles WHERE account_id = $1`,
		account).Scan(&profileID, &name, &kind, &familyVisible, &deleted); err != nil {
		t.Fatalf("scan profile: %v", err)
	}
	if row["profileId"] != profileID {
		t.Fatalf("snapshot profileId = %v, stored = %q", row["profileId"], profileID)
	}
	if name != FirstProfileName {
		t.Fatalf("stored name = %q, want %q", name, FirstProfileName)
	}
	if kind != "adult" {
		t.Fatalf("stored kind = %q, want adult", kind)
	}
	if !familyVisible {
		t.Fatalf("stored family_visible = false, want true for the adult first profile")
	}
	if deleted {
		t.Fatalf("stored deleted = true, want false (live profile)")
	}
}

// Task 5 (plan 4.5): the bootstrap guarantee is idempotent and counts LIVE
// profiles only - an existing custom profile is kept untouched (nothing is
// added), and an account whose only profile is TOMBstoned gets a fresh
// «Мой профиль» recreated (the zero-live-profiles condition counts
// non-deleted rows only; the tombstone itself is never revived).
func TestBootstrapFirstProfileIdempotent(t *testing.T) {
	ctx := context.Background()

	t.Run("bootstrap twice keeps exactly one profile", func(t *testing.T) {
		svc := newSvc(t)
		account := newUUID()

		_, creation, err := svc.Bootstrap(ctx, account)
		if err != nil {
			t.Fatalf("first bootstrap: %v", err)
		}
		if !creation.Created {
			t.Fatal("first bootstrap created = false, want true")
		}
		resp, creation, err := svc.Bootstrap(ctx, account)
		if err != nil {
			t.Fatalf("second bootstrap: %v", err)
		}
		if creation.Created {
			t.Fatal("second bootstrap created = true, want false (profile exists, nothing created)")
		}
		rows := resp.Snapshot["profiles"]
		if len(rows) != 1 {
			t.Fatalf("second bootstrap snapshot profiles = %d rows, want exactly 1 (no duplicate)", len(rows))
		}
		if rows[0]["name"] != FirstProfileName {
			t.Fatalf("profile name = %v, want %q", rows[0]["name"], FirstProfileName)
		}
		var count int
		if err := testPool.QueryRow(ctx,
			`SELECT count(*) FROM profiles WHERE account_id = $1`, account).Scan(&count); err != nil {
			t.Fatalf("count: %v", err)
		}
		if count != 1 {
			t.Fatalf("profiles = %d, want exactly 1 after two bootstraps", count)
		}
	})

	t.Run("custom profile is kept, nothing added", func(t *testing.T) {
		svc := newSvc(t)
		account := newUUID()
		seedProfile(t, svc, account, map[string]any{"name": "Kids Room"})

		resp, creation, err := svc.Bootstrap(ctx, account)
		if err != nil {
			t.Fatalf("bootstrap: %v", err)
		}
		if creation.Created {
			t.Fatal("bootstrap created = true, want false (a live profile already exists)")
		}
		rows := resp.Snapshot["profiles"]
		if len(rows) != 1 {
			t.Fatalf("bootstrap snapshot profiles = %d rows, want 1 (existing profile kept, none added)", len(rows))
		}
		if rows[0]["name"] != "Kids Room" {
			t.Fatalf("profile name = %v, want the custom %q (first profile NOT created)", rows[0]["name"], "Kids Room")
		}
		var count int
		if err := testPool.QueryRow(ctx,
			`SELECT count(*) FROM profiles WHERE account_id = $1`, account).Scan(&count); err != nil {
			t.Fatalf("count: %v", err)
		}
		if count != 1 {
			t.Fatalf("profiles = %d, want exactly 1 (bootstrap added nothing)", count)
		}
	})

	t.Run("tombstoned-only profile is recreated", func(t *testing.T) {
		svc := newSvc(t)
		account := newUUID()
		gone := newUUID()
		// The account's ONLY profile is a tombstone (deleted = true) at seq 1;
		// the sync_seq horizon matches so the recreated profile gets seq 2.
		mustExec(t, `INSERT INTO profiles (account_id, profile_id, name, kind, deleted, seq) VALUES ($1, $2, 'Gone', 'adult', true, 1)`,
			account, gone)
		mustExec(t, `INSERT INTO sync_seq (account_id, last_seq) VALUES ($1, 1)`, account)

		resp, creation, err := svc.Bootstrap(ctx, account)
		if err != nil {
			t.Fatalf("bootstrap: %v", err)
		}
		if !creation.Created {
			t.Fatal("bootstrap created = false, want true (the only profile was tombstoned: recreated)")
		}
		if creation.Seq != 2 {
			t.Fatalf("bootstrap creation seq = %d, want 2 (recreated over the seq-1 tombstone)", creation.Seq)
		}
		// Snapshot carries BOTH rows: the tombstone AND the recreated first
		// profile (the zero-live-profiles condition counts live rows only).
		rows := resp.Snapshot["profiles"]
		if len(rows) != 2 {
			t.Fatalf("bootstrap snapshot profiles = %d rows, want 2 (tombstone + recreated first profile)", len(rows))
		}
		// Exactly one LIVE profile, named «Мой профиль» (QueryRow fails
		// cleanly when nothing was recreated).
		var liveID, liveName string
		if err := testPool.QueryRow(ctx,
			`SELECT profile_id::text, name FROM profiles WHERE account_id = $1 AND deleted = false`,
			account).Scan(&liveID, &liveName); err != nil {
			t.Fatalf("live profile scan (recreation failed?): %v", err)
		}
		if liveName != FirstProfileName {
			t.Fatalf("live profile name = %q, want %q (recreated over the tombstone)", liveName, FirstProfileName)
		}
		var sawFirst bool
		for _, row := range rows {
			if row["profileId"] == liveID {
				sawFirst = true
			}
		}
		if !sawFirst {
			t.Fatal("bootstrap snapshot lost the recreated first profile")
		}
		// The tombstone itself survives untouched.
		var tombDeleted bool
		if err := testPool.QueryRow(ctx,
			`SELECT deleted FROM profiles WHERE account_id = $1 AND profile_id = $2`, account, gone).
			Scan(&tombDeleted); err != nil {
			t.Fatalf("tombstone scan: %v", err)
		}
		if !tombDeleted {
			t.Fatal("tombstoned profile was revived; want deleted = true kept")
		}
	})
}

// ---- bounded bootstrap retry (CodeRabbit/Greptile PR #51, round-2 B+D) ----
//
// The retry loop lives in bootstrapWithRetries(ctx, accountID, attempt): the
// attempt function is the seam these tests swap for a deterministic fake, so
// the exhaustion / mid-flight-creation paths are testable without an
// adversarial concurrent deleter. The REAL attempt (bootstrapOnce) is covered
// end-to-end by TestBootstrapCreatesFirstProfile and friends above.

// Finding D: when every attempt delivers a tombstone-only snapshot, Bootstrap
// must NOT answer success - it exhausts the bounded attempts and reports
// ErrBootstrapNoLiveProfile (the transport maps it to 503 + Retry-After).
func TestBootstrapWithRetriesExhaustsOnTombstoneOnly(t *testing.T) {
	ctx := context.Background()
	svc := NewService(testPool)
	var calls int
	resp, creation, err := svc.bootstrapWithRetries(ctx, newUUID(),
		func(context.Context, uuid.UUID) (BootstrapResponse, ProfileCreation, error) {
			calls++
			return BootstrapResponse{}, ProfileCreation{}, ErrBootstrapNoLiveProfile
		})
	if !errors.Is(err, ErrBootstrapNoLiveProfile) {
		t.Fatalf("err = %v, want ErrBootstrapNoLiveProfile", err)
	}
	if calls != 3 {
		t.Fatalf("attempts = %d, want exactly 3 (bounded retry)", calls)
	}
	if resp.Snapshot != nil {
		t.Fatal("exhausted bootstrap must not deliver a snapshot")
	}
	if creation.Created {
		t.Fatal("creation reported although no attempt created a profile")
	}
}

// Finding D («Preserve the first-pass success»): a successful attempt ends the
// retry immediately - no extra attempts, and the attempt's result and
// creation are returned as-is.
func TestBootstrapWithRetriesStopsAtFirstSuccess(t *testing.T) {
	ctx := context.Background()
	svc := NewService(testPool)
	want := BootstrapResponse{
		Snapshot: map[string][]map[string]any{
			"profiles": {{"profileId": "p-1", "deleted": false}},
		},
		Cursor: 7,
	}
	var calls int
	resp, creation, err := svc.bootstrapWithRetries(ctx, newUUID(),
		func(context.Context, uuid.UUID) (BootstrapResponse, ProfileCreation, error) {
			calls++
			if calls == 1 {
				return BootstrapResponse{}, ProfileCreation{}, ErrBootstrapNoLiveProfile
			}
			return want, ProfileCreation{Created: true, Seq: 3}, nil
		})
	if err != nil {
		t.Fatalf("bootstrap: %v", err)
	}
	if calls != 2 {
		t.Fatalf("attempts = %d, want 2 (first success ends the retry)", calls)
	}
	if resp.Cursor != want.Cursor || len(resp.Snapshot["profiles"]) != 1 {
		t.Fatalf("resp = %+v, want the second attempt's result", resp)
	}
	if !creation.Created || creation.Seq != 3 {
		t.Fatalf("creation = %+v, want {Created:true Seq:3}", creation)
	}
}

// Finding B: a creation committed by an EARLIER attempt must survive into the
// returned ProfileCreation - the handler publishes the userdata.changed
// notice for it even when a later attempt succeeds, or the retries exhaust.
func TestBootstrapWithRetriesKeepsCreationAcrossAttempts(t *testing.T) {
	t.Run("creation survives into a later success", func(t *testing.T) {
		ctx := context.Background()
		svc := NewService(testPool)
		var calls int
		_, creation, err := svc.bootstrapWithRetries(ctx, newUUID(),
			func(context.Context, uuid.UUID) (BootstrapResponse, ProfileCreation, error) {
				calls++
				switch calls {
				case 1:
					// The ensure committed, then a concurrent deleter
					// tombstoned the profile before the snapshot.
					return BootstrapResponse{}, ProfileCreation{Created: true, Seq: 5}, ErrBootstrapNoLiveProfile
				default:
					return BootstrapResponse{Cursor: 6}, ProfileCreation{}, nil
				}
			})
		if err != nil {
			t.Fatalf("bootstrap: %v", err)
		}
		if !creation.Created || creation.Seq != 5 {
			t.Fatalf("creation = %+v, want {Created:true Seq:5} (committed by attempt 1)", creation)
		}
	})

	t.Run("creation survives into exhaustion", func(t *testing.T) {
		ctx := context.Background()
		svc := NewService(testPool)
		_, creation, err := svc.bootstrapWithRetries(ctx, newUUID(),
			func(context.Context, uuid.UUID) (BootstrapResponse, ProfileCreation, error) {
				return BootstrapResponse{}, ProfileCreation{Created: true, Seq: 9}, ErrBootstrapNoLiveProfile
			})
		if !errors.Is(err, ErrBootstrapNoLiveProfile) {
			t.Fatalf("err = %v, want ErrBootstrapNoLiveProfile", err)
		}
		if !creation.Created || creation.Seq != 9 {
			t.Fatalf("creation = %+v, want {Created:true Seq:9} (the notice is still owed)", creation)
		}
	})
}

// Any error OTHER than ErrBootstrapNoLiveProfile aborts the retry immediately:
// the race is bounded-best-effort, not a hard guarantee against an
// adversarial concurrent deleter (CodeRabbit PR #51 round-1 design).
func TestBootstrapWithRetriesPropagatesOtherErrorsImmediately(t *testing.T) {
	ctx := context.Background()
	svc := NewService(testPool)
	boom := errors.New("snapshot boom")
	var calls int
	_, _, err := svc.bootstrapWithRetries(ctx, newUUID(),
		func(context.Context, uuid.UUID) (BootstrapResponse, ProfileCreation, error) {
			calls++
			return BootstrapResponse{}, ProfileCreation{}, boom
		})
	if !errors.Is(err, boom) {
		t.Fatalf("err = %v, want the attempt's error as-is", err)
	}
	if calls != 1 {
		t.Fatalf("attempts = %d, want 1 (non-sentinel errors do not retry)", calls)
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
