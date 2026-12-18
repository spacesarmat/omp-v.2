package userdata

// Profile field format validation (plan task 4.5, task 1): name/kind/
// maturityRating/pinHash rules on the push path. Spec «Профили»: the server
// validates field formats per-op (rejection codes), never via a PostgreSQL
// batch-rollback error.

import (
	"context"
	"database/sql"
	"fmt"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
)

// validPHCPinHash / validPHCPinHash2 are format-valid Argon2id PHC strings:
// the server checks the format only (it never computes hashes).
const (
	validPHCPinHash  = "$argon2id$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$Xq6pNqzLg1Xg0e8vT3n5Zw"
	validPHCPinHash2 = "$argon2id$v=19$m=16384,t=2,p=1$c2FsdA$Wm9vZm9vMjAxOQ"
)

// mkProfileOp builds a profile push op with a fresh opId and a fresh profile
// entityKey; tests reuse op.EntityKey to target the same profile across the
// seed and case ops. Shared by the profile-op tests (plan tasks 1-4).
func mkProfileOp(fields map[string]any) PushOp {
	return PushOp{
		OpID:      uuid.NewString(),
		Entity:    "profile",
		EntityKey: newUUID().String(),
		Fields:    fields,
	}
}

// seedProfile pushes a valid full-field profile create op under account and
// returns it together with the profile UUID. The generic upsert writes EVERY
// wire field of the profile spec, so every case op must carry the full field
// set {name, kind, familyVisible} plus the field under test: omitting
// name/kind sends NULL into the NOT NULL columns and rolls the WHOLE batch
// back (pre-existing latent quirk, registered follow-up #2 - not fixed
// here). extra seeds the nullable fields (maturityRating, pinHash) a case
// needs preserved or cleared.
func seedProfile(t *testing.T, svc *Service, account uuid.UUID, extra map[string]any) (PushOp, uuid.UUID) {
	t.Helper()
	fields := map[string]any{
		"name":          "Seed",
		"kind":          "adult",
		"familyVisible": true,
	}
	for k, v := range extra {
		fields[k] = v
	}
	op := mkProfileOp(fields)
	resp, err := svc.Push(context.Background(), account, PushRequest{Ops: []PushOp{op}})
	if err != nil {
		t.Fatalf("seed push: %v", err)
	}
	if len(resp.Results) != 1 || resp.Results[0].Status != "applied" {
		t.Fatalf("seed result = %+v, want applied", resp.Results)
	}
	return op, uuid.MustParse(op.EntityKey)
}

// pushOne pushes a single op and returns its per-op result.
func pushOne(t *testing.T, svc *Service, account uuid.UUID, op PushOp) PushResultItem {
	t.Helper()
	resp, err := svc.Push(context.Background(), account, PushRequest{Ops: []PushOp{op}})
	if err != nil {
		t.Fatalf("push: %v", err)
	}
	if len(resp.Results) != 1 {
		t.Fatalf("results = %d, want 1", len(resp.Results))
	}
	return resp.Results[0]
}

// storedProfile reads the profile row back from the database.
func storedProfile(t *testing.T, account, profile uuid.UUID) (name, kind string, maturity, pinHash sql.NullString) {
	t.Helper()
	if err := testPool.QueryRow(context.Background(),
		`SELECT name, kind, maturity_rating, pin_hash FROM profiles
		 WHERE account_id = $1 AND profile_id = $2`,
		account, profile).Scan(&name, &kind, &maturity, &pinHash); err != nil {
		t.Fatal(err)
	}
	return name, kind, maturity, pinHash
}

func TestProfileNameRules(t *testing.T) {
	cases := []struct {
		name   string
		val    any
		reject string // expected rejection code; "" = applied
		stored string // expected stored name when applied
	}{
		{"41 runes", strings.Repeat("a", 41), CodeProfileNameInvalid, ""},
		{"40 runes", strings.Repeat("b", 40), "", strings.Repeat("b", 40)},
		{"empty string", "", CodeProfileNameInvalid, ""},
		{"spaces only (empty after trim)", "   ", CodeProfileNameInvalid, ""},
		// Rune count, not UTF-16 units: the client counts UTF-16 code units
		// and is always stricter (it rejects 40 emoji earlier); the server
		// accepts the 40-rune name.
		{"40 emoji runes", strings.Repeat("\U0001F3AC", 40), "", strings.Repeat("\U0001F3AC", 40)},
		{"non-string", float64(123), CodeProfileNameInvalid, ""},
		{"explicit null (NOT NULL column)", nil, CodeProfileNameInvalid, ""},
		{"padded name is trimmed", "  Bob  ", "", "Bob"},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			svc := newSvc(t)
			account := newUUID()
			_, profile := seedProfile(t, svc, account, nil)

			op := mkProfileOp(map[string]any{
				"name":          tc.val,
				"kind":          "adult",
				"familyVisible": true,
			})
			op.EntityKey = profile.String()
			op.Intent = "update"
			got := pushOne(t, svc, account, op)

			if tc.reject != "" {
				if got.Status != "rejected" || got.Code != tc.reject {
					t.Fatalf("result = %+v, want rejected %s", got, tc.reject)
				}
				return
			}
			if got.Status != "applied" {
				t.Fatalf("result = %+v, want applied", got)
			}
			if name, _, _, _ := storedProfile(t, account, profile); name != tc.stored {
				t.Fatalf("stored name = %q, want %q", name, tc.stored)
			}
		})
	}
}

func TestProfileKindRules(t *testing.T) {
	cases := []struct {
		name   string
		val    any
		reject string // expected rejection code; "" = applied
		stored string // expected stored kind when applied
	}{
		{"adult", "adult", "", "adult"},
		{"kids", "kids", "", "kids"},
		{"family (the virtual screen, not a kind)", "family", CodeProfileKindInvalid, ""},
		{"teen", "teen", CodeProfileKindInvalid, ""},
		{"non-string", float64(123), CodeProfileKindInvalid, ""},
		{"explicit null (NOT NULL column)", nil, CodeProfileKindInvalid, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			svc := newSvc(t)
			account := newUUID()
			_, profile := seedProfile(t, svc, account, nil)

			op := mkProfileOp(map[string]any{
				"name":          "Case",
				"kind":          tc.val,
				"familyVisible": true,
			})
			op.EntityKey = profile.String()
			op.Intent = "update"
			got := pushOne(t, svc, account, op)

			if tc.reject != "" {
				if got.Status != "rejected" || got.Code != tc.reject {
					t.Fatalf("result = %+v, want rejected %s", got, tc.reject)
				}
				return
			}
			if got.Status != "applied" {
				t.Fatalf("result = %+v, want applied", got)
			}
			if _, kind, _, _ := storedProfile(t, account, profile); kind != tc.stored {
				t.Fatalf("stored kind = %q, want %q", kind, tc.stored)
			}
		})
	}
}

func TestProfileMaturityRatingRules(t *testing.T) {
	seedRating := sql.NullString{String: "12+", Valid: true}
	cases := []struct {
		name   string
		val    any
		omit   bool // field absent from the op (distinct from explicit null)
		reject string
		stored sql.NullString
	}{
		{"0+", "0+", false, "", sql.NullString{String: "0+", Valid: true}},
		{"6+", "6+", false, "", sql.NullString{String: "6+", Valid: true}},
		{"12+", "12+", false, "", sql.NullString{String: "12+", Valid: true}},
		{"16+", "16+", false, "", sql.NullString{String: "16+", Valid: true}},
		{"18+", "18+", false, "", sql.NullString{String: "18+", Valid: true}},
		{"R (MPAA rating, not the Russian allowlist)", "R", false, CodeProfileMaturityInvalid, seedRating},
		{"18 (missing the plus sign)", "18", false, CodeProfileMaturityInvalid, seedRating},
		{"empty string", "", false, CodeProfileMaturityInvalid, seedRating},
		{"non-string", float64(123), false, CodeProfileMaturityInvalid, seedRating},
		// Explicit null on a nullable column clears it (the generic upsert
		// writes every wire field).
		{"explicit null clears", nil, false, "", sql.NullString{}},
		// Absent key: skipped by validation - not an error. The stored value
		// becomes NULL because the generic upsert clears omitted nullable
		// fields (test helper contract, follow-up #2); the pin for this case
		// is that an absent maturityRating is NOT a validation rejection.
		{"absent (no key)", nil, true, "", sql.NullString{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			svc := newSvc(t)
			account := newUUID()
			_, profile := seedProfile(t, svc, account, map[string]any{"maturityRating": "12+"})

			fields := map[string]any{
				"name":          "Case",
				"kind":          "adult",
				"familyVisible": true,
			}
			if !tc.omit {
				fields["maturityRating"] = tc.val
			}
			op := mkProfileOp(fields)
			op.EntityKey = profile.String()
			op.Intent = "update"
			got := pushOne(t, svc, account, op)

			if tc.reject != "" {
				if got.Status != "rejected" || got.Code != tc.reject {
					t.Fatalf("result = %+v, want rejected %s", got, tc.reject)
				}
			} else if got.Status != "applied" {
				t.Fatalf("result = %+v, want applied", got)
			}
			// Rejected ops write nothing (the validation precedes the upsert):
			// the seeded rating survives every rejected case.
			if _, _, maturity, _ := storedProfile(t, account, profile); maturity != tc.stored {
				t.Fatalf("stored maturityRating = %+v, want %+v", maturity, tc.stored)
			}
		})
	}
}

func TestProfilePinHashRules(t *testing.T) {
	seedHash := sql.NullString{String: validPHCPinHash, Valid: true}
	// Degenerate params are format-valid: the regex accepts \d+ and the spec
	// mandates a format check only - no Argon2 computation server-side.
	degenerate := "$argon2id$v=19$m=0,t=3,p=4$c29tZXNhbHQ$Xq6pNqzLg1Xg0e8vT3n5Zw"
	cases := []struct {
		name   string
		val    any
		reject string
		stored sql.NullString
	}{
		{"valid Argon2id PHC", validPHCPinHash2, "", sql.NullString{String: validPHCPinHash2, Valid: true}},
		{"plaintext PIN", "1234", CodeProfilePinHashInvalid, seedHash},
		{"wrong algorithm (argon2i)", "$argon2i$v=19$m=65536,t=3,p=4$c29tZXNhbHQ$Xq6pNqzLg1Xg0e8vT3n5Zw", CodeProfilePinHashInvalid, seedHash},
		{"degenerate params are format-valid", degenerate, "", sql.NullString{String: degenerate, Valid: true}},
		{"empty string", "", CodeProfilePinHashInvalid, seedHash},
		// Explicit null on a nullable column clears it.
		{"explicit null clears", nil, "", sql.NullString{}},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			svc := newSvc(t)
			account := newUUID()
			_, profile := seedProfile(t, svc, account, map[string]any{"pinHash": validPHCPinHash})

			op := mkProfileOp(map[string]any{
				"name":          "Case",
				"kind":          "adult",
				"familyVisible": true,
				"pinHash":       tc.val,
			})
			op.EntityKey = profile.String()
			op.Intent = "update"
			got := pushOne(t, svc, account, op)

			if tc.reject != "" {
				if got.Status != "rejected" || got.Code != tc.reject {
					t.Fatalf("result = %+v, want rejected %s", got, tc.reject)
				}
			} else if got.Status != "applied" {
				t.Fatalf("result = %+v, want applied", got)
			}
			// Rejected ops write nothing (the validation precedes the upsert):
			// the seeded hash survives every rejected case.
			if _, _, _, pinHash := storedProfile(t, account, profile); pinHash != tc.stored {
				t.Fatalf("stored pinHash = %+v, want %+v", pinHash, tc.stored)
			}
		})
	}
}

// ---- Plan task 4.5, task 2: create requirements, familyVisible defaults,
// the 8-profile limit and case-insensitive name uniqueness on the push path.

// pushProfileCreate pushes a full-field profile CREATE op under a fresh
// profile UUID and fresh opId; unlike seedProfile it returns the per-op
// result instead of requiring "applied" (the limit/uniqueness tests assert
// rejection results).
func pushProfileCreate(t *testing.T, svc *Service, account uuid.UUID, name string) (PushResultItem, uuid.UUID) {
	t.Helper()
	op := mkProfileOp(map[string]any{"name": name, "kind": "adult", "familyVisible": true})
	got := pushOne(t, svc, account, op)
	return got, uuid.MustParse(op.EntityKey)
}

// tombstoneProfile pushes a delete op for an existing profile and requires
// it applied (the limit/uniqueness tests free a slot/name this way). It
// returns the delete result so the revive-limit tests can bind the revive
// op's baseSeq to the tombstone's seq.
func tombstoneProfile(t *testing.T, svc *Service, account uuid.UUID, profile uuid.UUID, name string) PushResultItem {
	t.Helper()
	op := mkProfileOp(map[string]any{"name": name, "kind": "adult"})
	op.EntityKey = profile.String()
	op.Deleted = ptr(true)
	got := pushOne(t, svc, account, op)
	if got.Status != "applied" {
		t.Fatalf("tombstone %s = %+v, want applied", profile, got)
	}
	return got
}

// TestProfileCreateRequiresNameAndKind: a create op (new entity key, no
// existing row) requires name and kind - NOT NULL columns; the per-op check
// rejects instead of letting the upsert hit the constraint and roll the whole
// batch back (owner decision 4b).
func TestProfileCreateRequiresNameAndKind(t *testing.T) {
	cases := []struct {
		name   string
		fields map[string]any
		reject string // expected rejection code; "" = applied
	}{
		{"missing name", map[string]any{"kind": "adult", "familyVisible": true}, CodeProfileNameInvalid},
		{"missing kind", map[string]any{"name": "NoKind", "familyVisible": true}, CodeProfileKindInvalid},
		{"both present", map[string]any{"name": "Full", "kind": "adult", "familyVisible": true}, ""},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			svc := newSvc(t)
			account := newUUID()

			op := mkProfileOp(tc.fields)
			got := pushOne(t, svc, account, op)

			if tc.reject != "" {
				if got.Status != "rejected" || got.Code != tc.reject {
					t.Fatalf("result = %+v, want rejected %s", got, tc.reject)
				}
				// A rejected create writes no row.
				var rows int
				if err := testPool.QueryRow(context.Background(),
					`SELECT count(*) FROM profiles WHERE account_id = $1`, account).Scan(&rows); err != nil {
					t.Fatal(err)
				}
				if rows != 0 {
					t.Fatalf("profiles = %d, want 0 after a rejected create", rows)
				}
				return
			}
			if got.Status != "applied" {
				t.Fatalf("result = %+v, want applied", got)
			}
			if name, kind, _, _ := storedProfile(t, account, uuid.MustParse(op.EntityKey)); name != "Full" || kind != "adult" {
				t.Fatalf("stored profile = (%q, %q), want (Full, adult)", name, kind)
			}
		})
	}
}

// TestProfileFamilyVisibleDefaultsOnCreate: familyVisible defaults BY KIND
// when absent on a create (spec «Профили»: adult true / kids false); an
// explicit value always wins. Asserted via direct SQL on the stored row.
func TestProfileFamilyVisibleDefaultsOnCreate(t *testing.T) {
	cases := []struct {
		name     string
		kind     string
		explicit bool // familyVisible present in the op
		value    bool
		want     bool
	}{
		{"kids, absent -> false", "kids", false, false, false},
		{"adult, absent -> true", "adult", false, false, true},
		{"kids, explicit true wins", "kids", true, true, true},
	}
	for _, tc := range cases {
		t.Run(tc.name, func(t *testing.T) {
			svc := newSvc(t)
			account := newUUID()

			fields := map[string]any{"name": "Fam", "kind": tc.kind}
			if tc.explicit {
				fields["familyVisible"] = tc.value
			}
			op := mkProfileOp(fields)
			if got := pushOne(t, svc, account, op); got.Status != "applied" {
				t.Fatalf("result = %+v, want applied", got)
			}

			var familyVisible bool
			if err := testPool.QueryRow(context.Background(),
				`SELECT family_visible FROM profiles WHERE account_id = $1 AND profile_id = $2`,
				account, uuid.MustParse(op.EntityKey)).Scan(&familyVisible); err != nil {
				t.Fatal(err)
			}
			if familyVisible != tc.want {
				t.Fatalf("family_visible = %v, want %v", familyVisible, tc.want)
			}
		})
	}
}

// TestProfileLimitOfEight: at most MaxPersonalProfiles (8) LIVE profiles per
// account (spec «Профили»: до 8 на аккаунт); a tombstoned profile frees its
// slot. The per-account advisory lock makes the check-then-insert race-free
// (pinned by TestProfileCreateConcurrentLimit).
func TestProfileLimitOfEight(t *testing.T) {
	svc := newSvc(t)
	account := newUUID()

	// Seed 7 live profiles; the names must be unique (profiles_name_unique).
	seeds := make([]uuid.UUID, 0, MaxPersonalProfiles-1)
	for i := 0; i < MaxPersonalProfiles-1; i++ {
		_, profile := seedProfile(t, svc, account, map[string]any{"name": fmt.Sprintf("Seed%d", i)})
		seeds = append(seeds, profile)
	}

	// The 8th create fills the last slot.
	if got, _ := pushProfileCreate(t, svc, account, "Eighth"); got.Status != "applied" {
		t.Fatalf("8th create = %+v, want applied", got)
	}
	// The 9th create is rejected: the account is full.
	if got, _ := pushProfileCreate(t, svc, account, "Ninth"); got.Status != "rejected" || got.Code != CodeProfileLimit {
		t.Fatalf("9th create = %+v, want rejected %s", got, CodeProfileLimit)
	}

	// Delete one profile (tombstone): its slot frees.
	tombstoneProfile(t, svc, account, seeds[0], "Seed0")

	// After the deletion a new create fits again.
	if got, _ := pushProfileCreate(t, svc, account, "Tenth"); got.Status != "applied" {
		t.Fatalf("create after delete = %+v, want applied", got)
	}

	// Final state: 8 live (6 seeds + Eighth + Tenth); 9 rows total
	// (Seed0 tombstoned; Ninth rejected - no row).
	var live, total int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FILTER (WHERE deleted = false), count(*) FROM profiles WHERE account_id = $1`,
		account).Scan(&live, &total); err != nil {
		t.Fatal(err)
	}
	if live != MaxPersonalProfiles || total != MaxPersonalProfiles+1 {
		t.Fatalf("profiles = %d live / %d total, want %d live / %d total",
			live, total, MaxPersonalProfiles, MaxPersonalProfiles+1)
	}
}

// ADR-030 phase 2: the server no longer reserves «Мой профиль» - on a fresh
// account the first push with that name is applied, and PROFILE_NAME_TAKEN
// fires only on a REAL collision between live profiles of the account
// (profiles_name_unique: account_id + lower(name), live rows only). The
// server-side first-profile generation is gone, so a client-created default
// profile never meets a phantom reservation.
func TestFreshAccountDefaultProfileNameNotReserved(t *testing.T) {
	svc := newSvc(t)
	account := newUUID()

	first := mkProfileOp(map[string]any{"name": "Мой профиль", "kind": "adult", "familyVisible": true})
	if got := pushOne(t, svc, account, first); got.Status != "applied" {
		t.Fatalf("first «Мой профиль» create = %+v, want applied (name not reserved)", got)
	}

	second := mkProfileOp(map[string]any{"name": "Мой профиль", "kind": "adult", "familyVisible": true})
	if got := pushOne(t, svc, account, second); got.Status != "rejected" || got.Code != CodeProfileNameTaken {
		t.Fatalf("duplicate-name create = %+v, want rejected %s (real collision)", got, CodeProfileNameTaken)
	}
}

// TestProfileNameUniqueCaseInsensitive: profile names are unique
// case-insensitively among the account's LIVE profiles (spec «Профили»;
// profiles_name_unique is the final gate). Renaming into a profile's OWN
// name is always allowed; a tombstoned profile frees its name.
func TestProfileNameUniqueCaseInsensitive(t *testing.T) {
	svc := newSvc(t)
	account := newUUID()

	_, alice := seedProfile(t, svc, account, map[string]any{"name": "Alice"})
	_, bob := seedProfile(t, svc, account, map[string]any{"name": "Bob"})

	// A create whose name differs from Alice's only in case is taken.
	if got, _ := pushProfileCreate(t, svc, account, "alice"); got.Status != "rejected" || got.Code != CodeProfileNameTaken {
		t.Fatalf("case-duplicate create = %+v, want rejected %s", got, CodeProfileNameTaken)
	}

	// Rename Alice into Bob's name: taken.
	rename := mkProfileOp(map[string]any{"name": "Bob", "kind": "adult", "familyVisible": true})
	rename.EntityKey = alice.String()
	rename.Intent = "update"
	if got := pushOne(t, svc, account, rename); got.Status != "rejected" || got.Code != CodeProfileNameTaken {
		t.Fatalf("rename into a taken name = %+v, want rejected %s", got, CodeProfileNameTaken)
	}

	// Rename Alice into her OWN name: applied (self excluded).
	selfRename := mkProfileOp(map[string]any{"name": "Alice", "kind": "adult", "familyVisible": true})
	selfRename.EntityKey = alice.String()
	selfRename.Intent = "update"
	if got := pushOne(t, svc, account, selfRename); got.Status != "applied" {
		t.Fatalf("rename into own name = %+v, want applied", got)
	}

	// Delete Bob: his name frees.
	tombstoneProfile(t, svc, account, bob, "Bob")

	// Alice renames into Bob's old name: applied.
	takeover := mkProfileOp(map[string]any{"name": "Bob", "kind": "adult", "familyVisible": true})
	takeover.EntityKey = alice.String()
	takeover.Intent = "update"
	if got := pushOne(t, svc, account, takeover); got.Status != "applied" {
		t.Fatalf("rename into a freed name = %+v, want applied", got)
	}
}

// TestProfileCreateConcurrentLimit: two concurrent creates racing for the
// 8th slot serialize on the per-account advisory lock: exactly one is
// applied and the other rejected PROFILE_LIMIT - never a 500, never a 9th
// profile (spec: up to 8 personal profiles per account).
func TestProfileCreateConcurrentLimit(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	// Seed 7 live profiles: the racers compete for the 8th slot.
	for i := 0; i < MaxPersonalProfiles-1; i++ {
		seedProfile(t, svc, account, map[string]any{"name": fmt.Sprintf("Seed%d", i)})
	}

	ops := []PushOp{
		mkProfileOp(map[string]any{"name": "RacerA", "kind": "adult", "familyVisible": true}),
		mkProfileOp(map[string]any{"name": "RacerB", "kind": "adult", "familyVisible": true}),
	}
	const n = 2
	results := make([]PushResultItem, n)
	errs := make([]error, n)
	var wg sync.WaitGroup
	for i := 0; i < n; i++ {
		wg.Add(1)
		go func(i int) {
			defer wg.Done()
			resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{ops[i]}})
			if err != nil {
				errs[i] = err
				return
			}
			results[i] = resp.Results[0]
		}(i)
	}
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(30 * time.Second):
		t.Fatal("concurrent push did not finish (advisory lock deadlock?)")
	}
	for i := range errs {
		if errs[i] != nil {
			t.Fatalf("push %d: %v", i, errs[i])
		}
	}

	applied, limited := 0, 0
	for _, r := range results {
		switch {
		case r.Status == "applied":
			applied++
		case r.Status == "rejected" && r.Code == CodeProfileLimit:
			limited++
		default:
			t.Fatalf("result = %+v, want applied or rejected %s", r, CodeProfileLimit)
		}
	}
	if applied != 1 || limited != 1 {
		t.Fatalf("results = %+v, want exactly 1 applied and 1 rejected %s", results, CodeProfileLimit)
	}

	// Final state: exactly 8 live profiles, no 9th row.
	var live int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM profiles WHERE account_id = $1 AND deleted = false`, account).
		Scan(&live); err != nil {
		t.Fatal(err)
	}
	if live != MaxPersonalProfiles {
		t.Fatalf("live profiles = %d, want %d", live, MaxPersonalProfiles)
	}
}

// ---- Plan task 4.5 review ruling: the per-account profile limit covers
// REVIVES too. A revive flips a tombstoned row live (deleted=false), so
// gating the limit on creates alone allowed a sequential bypass: fill to 8,
// tombstone one, create a replacement, revive the tombstoned row -> 9 live.

// reviveProfile pushes the explicit profile re-add the shipped clients send:
// intent "add" bound to the tombstone seq (revive gating, spec rules 11-13),
// carrying the full field set - the generic upsert writes EVERY wire field
// (zero-overwrite quirk, registered follow-up #2).
func reviveProfile(t *testing.T, svc *Service, account uuid.UUID,
	profile uuid.UUID, name string, tombSeq int64) PushResultItem {
	t.Helper()
	op := mkProfileOp(map[string]any{"name": name, "kind": "adult", "familyVisible": true})
	op.EntityKey = profile.String()
	op.Intent = "add"
	op.Revive = ptr(true)
	op.BaseSeq = ptr(tombSeq)
	return pushOne(t, svc, account, op)
}

// TestProfileReviveLimit: the limit covers every op that makes a row live -
// create (insert) AND revive (tombstoned row flipped back).
func TestProfileReviveLimit(t *testing.T) {
	t.Run("revive at the limit is rejected", func(t *testing.T) {
		svc := newSvc(t)
		account := newUUID()

		// 8 live profiles P0..P7: the limit is reached.
		profiles := make([]uuid.UUID, 0, MaxPersonalProfiles+1)
		for i := 0; i < MaxPersonalProfiles; i++ {
			_, profile := pushProfileCreate(t, svc, account, fmt.Sprintf("P%d", i))
			profiles = append(profiles, profile)
		}

		// Tombstone P0 (7 live + 1 tombstoned), then fill the freed slot
		// with P8 -> 8 live again, P0 stays tombstoned.
		tomb := tombstoneProfile(t, svc, account, profiles[0], "P0")
		if got, _ := pushProfileCreate(t, svc, account, "P8"); got.Status != "applied" {
			t.Fatalf("P8 create = %+v, want applied", got)
		}

		// Revive P0 bound to its tombstone seq: live would become 9 ->
		// per-op PROFILE_LIMIT; live stays 8 and P0 stays deleted.
		got := reviveProfile(t, svc, account, profiles[0], "P0", tomb.Seq)
		if got.Status != "rejected" || got.Code != CodeProfileLimit {
			t.Fatalf("revive at the limit = %+v, want rejected %s", got, CodeProfileLimit)
		}

		var live int
		if err := testPool.QueryRow(context.Background(),
			`SELECT count(*) FROM profiles WHERE account_id = $1 AND deleted = false`,
			account).Scan(&live); err != nil {
			t.Fatal(err)
		}
		if live != MaxPersonalProfiles {
			t.Fatalf("live profiles = %d, want %d", live, MaxPersonalProfiles)
		}
		var p0Deleted bool
		if err := testPool.QueryRow(context.Background(),
			`SELECT deleted FROM profiles WHERE account_id = $1 AND profile_id = $2`,
			account, profiles[0]).Scan(&p0Deleted); err != nil {
			t.Fatal(err)
		}
		if !p0Deleted {
			t.Fatal("P0 is live after a rejected revive")
		}
	})

	t.Run("revive below the limit is applied", func(t *testing.T) {
		svc := newSvc(t)
		account := newUUID()

		// 8 profiles, tombstone one -> 7 live + 1 tombstoned (below the
		// limit: the revive fits).
		profiles := make([]uuid.UUID, 0, MaxPersonalProfiles)
		for i := 0; i < MaxPersonalProfiles; i++ {
			_, profile := pushProfileCreate(t, svc, account, fmt.Sprintf("P%d", i))
			profiles = append(profiles, profile)
		}
		tomb := tombstoneProfile(t, svc, account, profiles[0], "P0")

		got := reviveProfile(t, svc, account, profiles[0], "P0", tomb.Seq)
		if got.Status != "applied" {
			t.Fatalf("revive below the limit = %+v, want applied", got)
		}

		var live int
		if err := testPool.QueryRow(context.Background(),
			`SELECT count(*) FROM profiles WHERE account_id = $1 AND deleted = false`,
			account).Scan(&live); err != nil {
			t.Fatal(err)
		}
		if live != MaxPersonalProfiles {
			t.Fatalf("live profiles = %d, want %d", live, MaxPersonalProfiles)
		}
	})
}

// ---- Plan task 4.5, task 3: FAMILY_PROFILE_ID end-to-end rejection. The
// virtual family screen (spec «Профили», rule 8) never stores data; commitOp
// guards it twice: the fields.profileId check, and the parsed-owner
// ValidateDataProfileID check (which catches every equivalent UUID spelling
// even when fields.profileId is omitted). The five cases pin both guards
// end-to-end through Push: profile create/update/delete under the family key,
// a progress op whose FIELDS claim the family id, and a progress op whose KEY
// embeds it - the latter carrying a VALID profileDataEpoch, because the
// rule-16 epoch gate runs BEFORE owner validation and would otherwise reject
// the op PROFILE_DATA_EPOCH_REQUIRED first, masking the family branch.
// Fresh account per case; rejected ops never reach the upsert, so the seed
// ops below carry the full field set while the rejected ones would not need
// it (kept full for uniformity).

func TestFamilyProfileOpsRejectedEndToEnd(t *testing.T) {
	ctx := context.Background()

	t.Run("create under the family key", func(t *testing.T) {
		// (a) create: a valid full-field profile op whose entityKey IS the
		// family id -> rejected at the parsed-owner guard (ValidateDataProfileID).
		svc := newSvc(t)
		account := newUUID()

		op := mkProfileOp(map[string]any{"name": "Family", "kind": "adult", "familyVisible": true})
		op.EntityKey = FamilyProfileID.String()
		if got := pushOne(t, svc, account, op); got.Status != "rejected" || got.Code != CodeFamilyReadOnly {
			t.Fatalf("create = %+v, want rejected %s", got, CodeFamilyReadOnly)
		}
	})

	t.Run("update under the family key", func(t *testing.T) {
		// (b) update/rename: first a real profile under a NORMAL key, then an
		// op targeting the family key -> rejected at the parsed-owner guard;
		// the seeded profile stays untouched (the rejected op writes nothing).
		svc := newSvc(t)
		account := newUUID()
		_, profile := seedProfile(t, svc, account, map[string]any{"name": "Original"})

		rename := mkProfileOp(map[string]any{"name": "Renamed", "kind": "adult", "familyVisible": true})
		rename.EntityKey = FamilyProfileID.String()
		rename.Intent = "update"
		if got := pushOne(t, svc, account, rename); got.Status != "rejected" || got.Code != CodeFamilyReadOnly {
			t.Fatalf("rename = %+v, want rejected %s", got, CodeFamilyReadOnly)
		}
		if name, _, _, _ := storedProfile(t, account, profile); name != "Original" {
			t.Fatalf("stored name = %q, want %q - the rejected op must not write", name, "Original")
		}
	})

	t.Run("delete under the family key", func(t *testing.T) {
		// (c) delete: a tombstone op under the family key -> rejected at the
		// parsed-owner guard, which runs BEFORE the tombstone/intent logic:
		// the family screen can never even be tombstoned.
		svc := newSvc(t)
		account := newUUID()

		op := mkProfileOp(map[string]any{"name": "Family", "kind": "adult", "familyVisible": true})
		op.EntityKey = FamilyProfileID.String()
		op.Deleted = ptr(true)
		if got := pushOne(t, svc, account, op); got.Status != "rejected" || got.Code != CodeFamilyReadOnly {
			t.Fatalf("delete = %+v, want rejected %s", got, CodeFamilyReadOnly)
		}
	})

	t.Run("progress fields claim family ownership", func(t *testing.T) {
		// (d) data ownership, FIELDS path: a progress op keyed under a NORMAL
		// profile whose fields.profileId claims the family id -> rejected at
		// the fields check. That check precedes the rule-16 epoch gate, so no
		// epoch is carried here: were the fields guard ever removed, the epoch
		// gate would answer PROFILE_DATA_EPOCH_REQUIRED instead and this case
		// would fail - the pin is specific to the fields branch.
		svc := newSvc(t)
		account := newUUID()

		op := PushOp{
			OpID:      uuid.NewString(),
			Entity:    "progress",
			EntityKey: composite(newUUID().String(), "movie", 5, 0, 0),
			Fields: map[string]any{
				"positionMs": float64(5000), "durationMs": float64(60000), "completed": false,
				"profileId": FamilyProfileID.String(),
			},
		}
		if got := pushOne(t, svc, account, op); got.Status != "rejected" || got.Code != CodeFamilyReadOnly {
			t.Fatalf("fields path = %+v, want rejected %s", got, CodeFamilyReadOnly)
		}
	})

	t.Run("progress key embeds the family id", func(t *testing.T) {
		// (e) data ownership, PARSED-OWNER path: a progress op whose entityKey
		// embeds the family id but WITHOUT fields.profileId, AND a valid
		// profileDataEpoch - the rule-16 epoch gate runs BEFORE owner
		// validation, so without a valid epoch the op would be rejected
		// PROFILE_DATA_EPOCH_REQUIRED first, masking the family branch. With
		// the valid epoch it reaches ValidateDataProfileID -> the guard fires.
		svc := newSvc(t)
		account := newUUID()

		op := PushOp{
			OpID:      uuid.NewString(),
			Entity:    "progress",
			EntityKey: composite(FamilyProfileID.String(), "movie", 5, 0, 0),
			Fields: map[string]any{
				"positionMs": float64(5000), "durationMs": float64(60000), "completed": false,
			},
			ProfileDataEpoch: ptr("1"),
		}
		if got := pushOne(t, svc, account, op); got.Status != "rejected" || got.Code != CodeFamilyReadOnly {
			t.Fatalf("parsed-owner path = %+v, want rejected %s", got, CodeFamilyReadOnly)
		}
	})

	// Final assertion: nothing was EVER committed under the family id - no
	// profiles row (cases a-c) and no progress row (cases d-e; progress data
	// lives in user_progress, so a profiles-only check would not pin it).
	var familyProfiles, familyProgress int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM profiles WHERE profile_id = $1`, FamilyProfileID).Scan(&familyProfiles); err != nil {
		t.Fatal(err)
	}
	if familyProfiles != 0 {
		t.Fatalf("profiles rows under FamilyProfileID = %d, want 0", familyProfiles)
	}
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM user_progress WHERE profile_id = $1`, FamilyProfileID).Scan(&familyProgress); err != nil {
		t.Fatal(err)
	}
	if familyProgress != 0 {
		t.Fatalf("user_progress rows under FamilyProfileID = %d, want 0", familyProgress)
	}
}
