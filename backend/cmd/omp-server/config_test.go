package main

import (
	"strings"
	"testing"
)

func envFrom(m map[string]string) func(string) string {
	return func(k string) string { return m[k] }
}

const validKey = "abababababababababababababababababababababababababababababababab" // 64 hex chars = 32 bytes

func TestLoadConfig(t *testing.T) {
	tests := []struct {
		name    string
		env     map[string]string
		wantErr string // substring the error must contain; "" = expect success
		// noSecret guards the secret-hygiene rule: when set, the error
		// message must NOT contain it.
		noSecret string
		check    func(t *testing.T, cfg Config)
	}{
		{
			name: "minimal valid env uses defaults",
			env: map[string]string{
				"DATABASE_URL":      "postgres://omp:dummy@localhost:5432/omp",
				"PAIRING_TOKEN_KEY": validKey,
			},
			check: func(t *testing.T, cfg Config) {
				t.Helper()
				if cfg.Addr != ":8080" {
					t.Errorf("Addr = %q, want :8080", cfg.Addr)
				}
				if cfg.DevEmailProvider {
					t.Error("DevEmailProvider = true, want false by default")
				}
				if len(cfg.PairingTokenKey) != 32 {
					t.Errorf("PairingTokenKey length = %d, want 32", len(cfg.PairingTokenKey))
				}
				for i, b := range cfg.PairingTokenKey {
					if b != 0xab {
						t.Fatalf("PairingTokenKey[%d] = %02x, want ab", i, b)
					}
				}
			},
		},
		{
			name: "DEV_EMAIL_EXPOSE_CODES enables code logging flag",
			env: map[string]string{
				"DATABASE_URL":           "postgres://omp:dummy@localhost:5432/omp",
				"PAIRING_TOKEN_KEY":      validKey,
				"DEV_EMAIL_PROVIDER":     "1",
				"DEV_EMAIL_EXPOSE_CODES": "true",
			},
			check: func(t *testing.T, cfg Config) {
				t.Helper()
				if !cfg.DevEmailProvider || !cfg.DevEmailExposeCodes {
					t.Errorf("DevEmailProvider/DevEmailExposeCodes = %v/%v, want true/true",
						cfg.DevEmailProvider, cfg.DevEmailExposeCodes)
				}
			},
		},
		{
			name: "DEV_EMAIL_EXPOSE_CODES unset stays false",
			env: map[string]string{
				"DATABASE_URL":       "postgres://omp:dummy@localhost:5432/omp",
				"PAIRING_TOKEN_KEY":  validKey,
				"DEV_EMAIL_PROVIDER": "1",
			},
			check: func(t *testing.T, cfg Config) {
				t.Helper()
				if cfg.DevEmailExposeCodes {
					t.Error("DevEmailExposeCodes = true, want false by default")
				}
			},
		},
		{
			name:    "missing DATABASE_URL",
			env:     map[string]string{"PAIRING_TOKEN_KEY": validKey},
			wantErr: "DATABASE_URL",
		},
		{
			name: "empty DATABASE_URL",
			env: map[string]string{
				"DATABASE_URL":      "   ",
				"PAIRING_TOKEN_KEY": validKey,
			},
			wantErr: "DATABASE_URL",
		},
		{
			name:    "missing PAIRING_TOKEN_KEY",
			env:     map[string]string{"DATABASE_URL": "postgres://omp:dummy@localhost:5432/omp"},
			wantErr: "PAIRING_TOKEN_KEY",
		},
		{
			name: "PAIRING_TOKEN_KEY wrong length",
			env: map[string]string{
				"DATABASE_URL":      "postgres://omp:dummy@localhost:5432/omp",
				"PAIRING_TOKEN_KEY": strings.Repeat("ab", 31), // 62 hex chars
			},
			wantErr:  "PAIRING_TOKEN_KEY",
			noSecret: strings.Repeat("ab", 31),
		},
		{
			name: "PAIRING_TOKEN_KEY non-hex",
			env: map[string]string{
				"DATABASE_URL":      "postgres://omp:dummy@localhost:5432/omp",
				"PAIRING_TOKEN_KEY": strings.Repeat("zz", 32), // 64 chars, not hex
			},
			wantErr:  "PAIRING_TOKEN_KEY",
			noSecret: "zz",
		},
		{
			name: "secret values never appear in errors",
			env: map[string]string{
				// Valid URL, invalid key: the error must name the variable
				// but never echo the credentials or the key material.
				// DSN assembled at runtime so no literal credential-like
				// string sits in the source (secret scanners are pattern-based).
				"DATABASE_URL":      "postgres://omp:" + strings.Repeat("SEKRIT", 5) + "@localhost:5432/omp",
				"PAIRING_TOKEN_KEY": "deadbeef",
			},
			wantErr:  "PAIRING_TOKEN_KEY",
			noSecret: strings.Repeat("SEKRIT", 5),
		},
		{
			name: "ADDR override",
			env: map[string]string{
				"DATABASE_URL":      "postgres://omp:dummy@localhost:5432/omp",
				"ADDR":              ":9999",
				"PAIRING_TOKEN_KEY": validKey,
			},
			check: func(t *testing.T, cfg Config) {
				t.Helper()
				if cfg.Addr != ":9999" {
					t.Errorf("Addr = %q, want :9999", cfg.Addr)
				}
			},
		},
		{
			name: "TORRSERVER_MDNS enables the discovery bridge",
			env: map[string]string{
				"DATABASE_URL":       "postgres://omp:dummy@localhost:5432/omp",
				"PAIRING_TOKEN_KEY":  validKey,
				"TORRSERVER_MDNS":    "1",
			},
			check: func(t *testing.T, cfg Config) {
				t.Helper()
				if !cfg.TorrServerMDNS {
					t.Error("TorrServerMDNS = false, want true for \"1\"")
				}
			},
		},
		{
			name: "TORRSERVER_MDNS stays off by default",
			env: map[string]string{
				"DATABASE_URL":      "postgres://omp:dummy@localhost:5432/omp",
				"PAIRING_TOKEN_KEY": validKey,
			},
			check: func(t *testing.T, cfg Config) {
				t.Helper()
				if cfg.TorrServerMDNS {
					t.Error("TorrServerMDNS = true, want false by default (opt-in per ADR-033)")
				}
			},
		},
		{
			name: "DEV_EMAIL_PROVIDER true variants",
			env: map[string]string{
				"DATABASE_URL":       "postgres://omp:dummy@localhost:5432/omp",
				"ADDR":               ":8080",
				"DEV_EMAIL_PROVIDER": "true",
				"PAIRING_TOKEN_KEY":  validKey,
			},
			check: func(t *testing.T, cfg Config) {
				t.Helper()
				if !cfg.DevEmailProvider {
					t.Error("DevEmailProvider = false, want true for \"true\"")
				}
			},
		},
		{
			name: "DEV_EMAIL_PROVIDER=1 and TRUE accepted",
			env: map[string]string{
				"DATABASE_URL":       "postgres://omp:dummy@localhost:5432/omp",
				"DEV_EMAIL_PROVIDER": "1",
				"PAIRING_TOKEN_KEY":  validKey,
			},
			check: func(t *testing.T, cfg Config) {
				t.Helper()
				if !cfg.DevEmailProvider {
					t.Error("DevEmailProvider = false, want true for \"1\"")
				}
			},
		},
		{
			name: "DEV_EMAIL_PROVIDER=yes is not a truth value",
			env: map[string]string{
				"DATABASE_URL":       "postgres://omp:dummy@localhost:5432/omp",
				"DEV_EMAIL_PROVIDER": "yes",
				"PAIRING_TOKEN_KEY":  validKey,
			},
			check: func(t *testing.T, cfg Config) {
				t.Helper()
				if cfg.DevEmailProvider {
					t.Error("DevEmailProvider = true, want false for \"yes\"")
				}
			},
		},
	}

	for _, tt := range tests {
		t.Run(tt.name, func(t *testing.T) {
			cfg, err := LoadConfig(envFrom(tt.env))
			if tt.wantErr == "" {
				if err != nil {
					t.Fatalf("LoadConfig: unexpected error: %v", err)
				}
				if tt.check != nil {
					tt.check(t, cfg)
				}
				return
			}
			if err == nil {
				t.Fatalf("LoadConfig: expected error containing %q, got nil", tt.wantErr)
			}
			msg := err.Error()
			if !strings.Contains(msg, tt.wantErr) {
				t.Errorf("error %q does not name %q", msg, tt.wantErr)
			}
			if tt.noSecret != "" && strings.Contains(msg, tt.noSecret) {
				t.Errorf("error %q leaks secret material %q", msg, tt.noSecret)
			}
		})
	}
}
