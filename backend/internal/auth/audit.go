// audit.go — append-only audit sink for sensitive auth operations
// (ADR-005 MVP; 0010_auth.sql auth_audit table).
//
// Privacy rule (0003 deletion_audit precedent): callers pass the SHA-256
// email locator (hashEmail), never the plaintext address. The audit trail is
// observability, NOT a security gate - record errors are the caller's to
// degrade (the HTTP handler logs and continues).

package auth

import (
	"context"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

// Auditor writes auth_audit rows against a Postgres pool.
type Auditor struct {
	pool *pgxpool.Pool
}

// NewAuditor wires the auditor to the pool holding the auth schema.
func NewAuditor(pool *pgxpool.Pool) *Auditor {
	return &Auditor{pool: pool}
}

// record appends one audit row. emailHash and accountID are optional
// (nil when the event has no subject yet - e.g. an IP rate-limit hit
// before the body is trusted). ip is the peer address as extracted by
// clientIP.
func (a *Auditor) record(ctx context.Context, event string, emailHash *string, accountID *uuid.UUID, ip string) error {
	_, err := a.pool.Exec(ctx,
		`INSERT INTO auth_audit (id, event, email_hash, account_id, ip)
		 VALUES ($1, $2, $3, $4, $5)`,
		uuid.New(), event, emailHash, accountID, ip)
	return err
}
