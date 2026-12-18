package userdata

import (
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"testing"
)

// ---- pairing crypto helpers (task 4.8) ----

// The user code is 8 random digits from crypto/rand (rejection sampling, no
// modulo bias), and two generations do not collide in practice.
func TestGenerateUserCode(t *testing.T) {
	for i := 0; i < 50; i++ {
		code, err := generateUserCode()
		if err != nil {
			t.Fatalf("generateUserCode: %v", err)
		}
		if len(code) != 8 {
			t.Fatalf("code = %q, want 8 chars", code)
		}
		for _, r := range code {
			if r < '0' || r > '9' {
				t.Fatalf("code %q contains non-digit %q", code, r)
			}
		}
	}
	a, err := generateUserCode()
	if err != nil {
		t.Fatalf("generateUserCode: %v", err)
	}
	b, err := generateUserCode()
	if err != nil {
		t.Fatalf("generateUserCode: %v", err)
	}
	if a == b {
		t.Fatalf("two generated codes are equal: %q", a)
	}
}

// The poll secret is 32 CSPRNG bytes: the hex string goes to the TV once
// (start response), the stored hash is the SHA-256 hex digest OF THE HEX
// STRING of the secret (convention fixed by the plan - verification hashes
// the presented hex string the same way).
func TestGeneratePollSecret(t *testing.T) {
	secret, hash, err := generatePollSecret()
	if err != nil {
		t.Fatalf("generatePollSecret: %v", err)
	}
	if len(secret) != 64 || !isHex(secret) {
		t.Fatalf("secret = %q, want 64 hex chars", secret)
	}
	if len(hash) != 64 || !isHex(hash) {
		t.Fatalf("hash = %q, want 64 hex chars", hash)
	}
	sum := sha256.Sum256([]byte(secret))
	if got := hex.EncodeToString(sum[:]); got != hash {
		t.Fatalf("hash = %q, want SHA-256 hex of the secret string (%q)", hash, got)
	}
	secret2, hash2, err := generatePollSecret()
	if err != nil {
		t.Fatalf("generatePollSecret: %v", err)
	}
	if secret2 == secret || hash2 == hash {
		t.Fatalf("two generated secrets collide: %q / %q", secret2, hash2)
	}
}

// The SSRF gate for the approve sourceUrl (spec pairing rule 2): http/https
// with a non-empty host only; LAN/private candidates are deliberately
// allowed (TorrServer lives on the user's local network).
func TestValidateSourceURL(t *testing.T) {
	cases := []struct {
		raw   string
		valid bool
	}{
		{"http://192.168.1.5:8090", true},
		{"https://example.com/torrserver", true},
		{"http://127.0.0.1:8090", true},   // LAN candidate allowed
		{"HTTP://192.168.1.5:8090", true}, // scheme is case-insensitive
		{"file:///etc/passwd", false},
		{"javascript:alert(1)", false},
		{"data:text/html,x", false},
		{"ftp://x", false},
		{"http://", false}, // no host
		{"not a url", false},
	}
	for _, c := range cases {
		err := validateSourceURL(c.raw)
		if c.valid {
			if err != nil {
				t.Errorf("validateSourceURL(%q) = %v, want nil", c.raw, err)
			}
			continue
		}
		if err == nil {
			t.Errorf("validateSourceURL(%q) = nil, want error", c.raw)
			continue
		}
		if !errors.Is(err, ErrPairingSourceURLInvalid) {
			t.Errorf("validateSourceURL(%q) = %v, want ErrPairingSourceURLInvalid", c.raw, err)
		}
	}
}
