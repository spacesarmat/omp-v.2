package main

import (
	"encoding/hex"
	"errors"
	"strings"
)

// Config is the server's startup configuration, resolved from the process
// environment. Secret values (DATABASE_URL, PAIRING_TOKEN_KEY) are validated
// but never echoed back in error messages: errors name the variable only.
type Config struct {
	// DatabaseURL is the PostgreSQL connection string (pgx format).
	DatabaseURL string
	// Addr is the listen address for the HTTP server (default ":8080").
	Addr string
	// DevEmailProvider enables the log-only email provider. It must stay
	// false in production until a real provider is wired (ADR-005 follow-up).
	DevEmailProvider bool
	// DevEmailExposeCodes additionally logs the plaintext login code through
	// DevEmailProvider (local debugging only). It has no effect unless
	// DevEmailProvider is true, and must never be enabled in production.
	DevEmailExposeCodes bool
	// PairingTokenKey is the 32-byte symmetric key for pairing-token HMAC.
	PairingTokenKey []byte
	// TorrServerMDNS opts into the backend mDNS discovery bridge (ADR-033):
	// omp-server browses _torrserver._tcp on its own LAN and serves the
	// found instances (metadata only) via GET /v1/torrserver/instances.
	// Off by default: cloud deploys get no surface and no network noise.
	TorrServerMDNS bool
}

// LoadConfig reads configuration via getenv (os.Getenv in production;
// injectable for tests). It fails fast on missing or malformed values.
//
// Env contract:
//
//	DATABASE_URL          (required) non-empty PostgreSQL connection URL
//	ADDR                  (optional, default ":8080")
//	DEV_EMAIL_PROVIDER    (optional; "1"/"true" case-insensitively enable the
//	                      log-only dev email provider; anything else, incl.
//	                      unset, leaves it disabled)
//	DEV_EMAIL_EXPOSE_CODES (optional; "1"/"true" additionally log the
//	                      plaintext login code via the dev provider; local
//	                      debugging only, no effect without DEV_EMAIL_PROVIDER)
//	PAIRING_TOKEN_KEY     (required) exactly 64 hex chars = 32 raw bytes
//	TORRSERVER_MDNS       (optional; "1"/"true" enable the mDNS discovery
//	                      bridge per ADR-033; off by default)
//
// Secret hygiene: no error ever contains a value read from the environment.
func LoadConfig(getenv func(string) string) (Config, error) {
	cfg := Config{}

	databaseURL := strings.TrimSpace(getenv("DATABASE_URL"))
	if databaseURL == "" {
		return Config{}, errors.New("DATABASE_URL is required (PostgreSQL connection URL)")
	}
	cfg.DatabaseURL = databaseURL

	addr := strings.TrimSpace(getenv("ADDR"))
	if addr == "" {
		addr = ":8080"
	}
	cfg.Addr = addr

	switch strings.ToLower(strings.TrimSpace(getenv("DEV_EMAIL_PROVIDER"))) {
	case "1", "true":
		cfg.DevEmailProvider = true
	}

	switch strings.ToLower(strings.TrimSpace(getenv("DEV_EMAIL_EXPOSE_CODES"))) {
	case "1", "true":
		cfg.DevEmailExposeCodes = true
	}

	switch strings.ToLower(strings.TrimSpace(getenv("TORRSERVER_MDNS"))) {
	case "1", "true":
		cfg.TorrServerMDNS = true
	}

	keyHex := strings.TrimSpace(getenv("PAIRING_TOKEN_KEY"))
	if keyHex == "" {
		return Config{}, errors.New("PAIRING_TOKEN_KEY is required (64 hex characters = 32 bytes)")
	}
	if len(keyHex) != 64 {
		return Config{}, errors.New("PAIRING_TOKEN_KEY must be exactly 64 hex characters (32 bytes)")
	}
	key, err := hex.DecodeString(keyHex)
	if err != nil {
		// hex.DecodeString errors embed the offending value; replace with a
		// generic message so the secret never reaches the log.
		return Config{}, errors.New("PAIRING_TOKEN_KEY must be hexadecimal (0-9, a-f)")
	}
	cfg.PairingTokenKey = key

	return cfg, nil
}
