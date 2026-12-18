package userdata

import (
	"crypto/rand"
	"crypto/sha256"
	"encoding/hex"
	"errors"
	"net/url"
)

// ---- pairing crypto helpers (task 4.8) ----

// ErrPairingSourceURLInvalid reports that an approve sourceUrl failed the
// SSRF gate (scheme not http/https, or no host). The HTTP transport maps it
// to 422 + "pairing_source_url_invalid" (lowercase wire-code convention).
var ErrPairingSourceURLInvalid = errors.New("userdata: pairing sourceUrl invalid")

// userCodeLength is the length of the pairing user code. The spec allows
// 6-8 digits (ADR-021); the plan fixes 8 - the full short CSPRNG space.
const userCodeLength = 8

// generateUserCode returns a userCode of userCodeLength random digits.
// Bytes come from crypto/rand (math/rand is forbidden) with rejection
// sampling (b < 250) against modulo bias.
func generateUserCode() (string, error) {
	var out [userCodeLength]byte
	buf := make([]byte, 64)
	filled := 0
	for filled < userCodeLength {
		if _, err := rand.Read(buf); err != nil {
			return "", err
		}
		for _, b := range buf {
			if filled >= userCodeLength {
				break
			}
			if b < 250 { // rejection sampling: 250 is the largest multiple of 10 <= 256
				out[filled] = '0' + b%10
				filled++
			}
		}
	}
	return string(out[:]), nil
}

// generatePollSecret returns the TV-only poll secret and the value to store:
// 32 CSPRNG bytes, hex-encoded for the ONE-TIME start response (secret), and
// the SHA-256 hex digest of that hex string for storage (hash) - the
// plaintext is never persisted. Convention (fixed by the plan): the stored
// hash is SHA-256 over the hex STRING of the secret, so verification hashes
// the presented hex string the same way.
func generatePollSecret() (secret string, hash string, err error) {
	buf := make([]byte, 32)
	if _, err := rand.Read(buf); err != nil {
		return "", "", err
	}
	secret = hex.EncodeToString(buf)
	sum := sha256.Sum256([]byte(secret))
	return secret, hex.EncodeToString(sum[:]), nil
}

// validateSourceURL is the SSRF gate for the approve sourceUrl (spec pairing
// rule 2, ADR-021 CWE-287 family): only http/https schemes (url.Parse
// normalizes case) with a non-empty host pass. LAN/private candidates are
// DELIBERATELY allowed - the media-server candidate lives on the user's local
// network (spec pairing rule 2). Known limitation: the filter checks
// scheme+host, not resolved IPs; DNS-resolution/IP gates are out of scope
// for task 4.8.
func validateSourceURL(raw string) error {
	u, err := url.Parse(raw)
	if err != nil {
		return ErrPairingSourceURLInvalid
	}
	if u.Scheme != "http" && u.Scheme != "https" {
		return ErrPairingSourceURLInvalid
	}
	if u.Hostname() == "" {
		return ErrPairingSourceURLInvalid
	}
	return nil
}
