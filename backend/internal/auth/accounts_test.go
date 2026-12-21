// accounts_test.go covers the accounts repository (ADR-005 MVP): the
// race-safe upsert by email (UNIQUE index + ON CONFLICT DO NOTHING), the
// found/not-found lookup, and the SHA-256 email hash used for audit/log
// locators (privacy rule: never plaintext email).
package auth

import (
	"context"
	"regexp"
	"sync"
	"testing"

	"github.com/google/uuid"
)

var hex64 = regexp.MustCompile(`^[0-9a-f]{64}$`)

// A brand-new email inserts exactly one row and reports created = true.
func TestGetOrCreateAccountByEmailCreates(t *testing.T) {
	email := "accounts-create@example.com"
	t.Cleanup(func() { mustExec(t, `DELETE FROM accounts WHERE email = $1`, email) })

	id, created, err := getOrCreateAccountByEmail(context.Background(), testPool, email)
	if err != nil {
		t.Fatalf("getOrCreateAccountByEmail: %v", err)
	}
	if !created {
		t.Fatal("created = false, want true for a brand-new email")
	}
	if id == uuid.Nil {
		t.Fatal("id is the nil UUID, want a freshly generated one")
	}

	// The row really exists in the DB under exactly that id.
	var count int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM accounts WHERE email = $1 AND id = $2`, email, id).Scan(&count); err != nil {
		t.Fatalf("verify row: %v", err)
	}
	if count != 1 {
		t.Fatalf("rows matching (%s, %s) = %d, want 1", email, id, count)
	}
}

// A repeat call for the same email returns the same id and created = false.
func TestGetOrCreateAccountByEmailIdempotent(t *testing.T) {
	email := "accounts-idempotent@example.com"
	t.Cleanup(func() { mustExec(t, `DELETE FROM accounts WHERE email = $1`, email) })

	first, createdFirst, err := getOrCreateAccountByEmail(context.Background(), testPool, email)
	if err != nil {
		t.Fatalf("first call: %v", err)
	}
	if !createdFirst {
		t.Fatal("first call: created = false, want true")
	}

	second, createdSecond, err := getOrCreateAccountByEmail(context.Background(), testPool, email)
	if err != nil {
		t.Fatalf("second call: %v", err)
	}
	if createdSecond {
		t.Fatal("second call: created = true, want false (email already exists)")
	}
	if first != second {
		t.Fatalf("ids differ: %s vs %s", first, second)
	}
}

// Concurrent upserts of the SAME new email must converge on exactly one
// account row and one shared id, with no errors (UNIQUE index +
// ON CONFLICT DO NOTHING; no locks, no retries).
func TestGetOrCreateAccountByEmailConcurrent(t *testing.T) {
	email := "accounts-concurrent@example.com"
	t.Cleanup(func() { mustExec(t, `DELETE FROM accounts WHERE email = $1`, email) })

	const goroutines = 8
	var wg sync.WaitGroup
	ids := make([]uuid.UUID, goroutines)
	created := make([]bool, goroutines)
	errs := make([]error, goroutines)
	for i := 0; i < goroutines; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			ids[i], created[i], errs[i] = getOrCreateAccountByEmail(context.Background(), testPool, email)
		}(i)
	}
	wg.Wait()

	for i, err := range errs {
		if err != nil {
			t.Fatalf("goroutine %d: %v", i, err)
		}
	}
	for i, id := range ids {
		if id != ids[0] {
			t.Fatalf("goroutine %d returned id %s, want %s (single account)", i, id, ids[0])
		}
	}
	if ids[0] == uuid.Nil {
		t.Fatal("concurrent upsert returned the nil UUID")
	}
	// Exactly one goroutine won the insert; the rest saw the conflict.
	wins := 0
	for _, c := range created {
		if c {
			wins++
		}
	}
	if wins != 1 {
		t.Fatalf("created=true count = %d, want exactly 1", wins)
	}

	var count int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM accounts WHERE email = $1`, email).Scan(&count); err != nil {
		t.Fatalf("count rows: %v", err)
	}
	if count != 1 {
		t.Fatalf("account rows = %d, want exactly 1 (concurrent upsert must converge)", count)
	}
}

// A missing email is a plain not-found: no error, nil UUID, found = false.
func TestGetAccountByEmailMissing(t *testing.T) {
	id, found, err := getAccountByEmail(context.Background(), testPool, "accounts-missing@example.com")
	if err != nil {
		t.Fatalf("getAccountByEmail: %v", err)
	}
	if found {
		t.Fatalf("found = true for a missing email (id %s)", id)
	}
	if id != uuid.Nil {
		t.Fatalf("id = %s, want nil UUID when not found", id)
	}
}

// An existing email is found with the very id the upsert returned
// (task-2 review F1: the found path was untested).
func TestGetAccountByEmailFound(t *testing.T) {
	email := "accounts-found@example.com"
	t.Cleanup(func() { mustExec(t, `DELETE FROM accounts WHERE email = $1`, email) })

	created, _, err := getOrCreateAccountByEmail(context.Background(), testPool, email)
	if err != nil {
		t.Fatalf("seed: %v", err)
	}
	id, found, err := getAccountByEmail(context.Background(), testPool, email)
	if err != nil {
		t.Fatalf("getAccountByEmail: %v", err)
	}
	if !found {
		t.Fatal("found = false for an existing email")
	}
	if id != created {
		t.Fatalf("id = %s, want the upsert id %s", id, created)
	}
}

// hashEmail is deterministic and produces 64 lowercase hex chars; the
// known SHA-256 vector proves it is a real SHA-256 digest.
func TestHashEmailDeterministic(t *testing.T) {
	first := hashEmail("user@example.com")
	second := hashEmail("user@example.com")
	if first != second {
		t.Fatalf("hash not deterministic: %s vs %s", first, second)
	}
	if !hex64.MatchString(first) {
		t.Fatalf("hash = %q, want 64 lowercase hex chars", first)
	}
	// Known SHA-256 vector (FIPS 180-4 example set).
	if got := hashEmail("abc"); got != "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad" {
		t.Fatalf("hashEmail(abc) = %s, want the known SHA-256 vector", got)
	}
	// Different emails must hash differently (sanity against a degenerate
	// implementation that would defeat audit log locators).
	if hashEmail("user@example.com") == hashEmail("other@example.com") {
		t.Fatal("different emails produced the same hash")
	}
}
