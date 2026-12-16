package userdata

// Profile field format validation (plan task 4.5, task 1): name/kind/
// maturityRating/pinHash rules on the push path. Spec «Профили»: the server
// validates field formats per-op (rejection codes), never via a PostgreSQL
// batch-rollback error.

import (
	"context"
	"database/sql"
	"strings"
	"testing"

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
// back (pre-existing latent quirk, registered follow-up #3 - not fixed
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
		// fields (test helper contract, follow-up #3); the pin for this case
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
