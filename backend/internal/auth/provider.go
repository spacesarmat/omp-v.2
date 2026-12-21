// provider.go — email-delivery port (ADR-005 MVP).
//
// The domain layer (codes.go) mints the PLAINTEXT login code and hands it
// to the delivery layer; EmailProvider is that port, so production
// providers (a later task) plug in behind the same interface. DevEmailProvider
// is the development driver: it LOGS the delivery event instead of sending
// real email.
//
// Privacy (Security Principles): the plaintext code is never logged unless
// the explicit exposeCodes opt-in is set (local debugging only), and the
// email itself is logged only as its SHA-256 locator (hashEmail,
// accounts.go — never the plaintext address).

package auth

import (
	"context"
	"log/slog"
)

// EmailMessage is one login-code delivery. To is the already-normalized
// email (trim + lowercase, caller's job); Code is the PLAINTEXT code, for
// delivery ONLY — it must never be persisted or logged (DevEmailProvider
// obeys this unless exposeCodes is explicitly enabled).
type EmailMessage struct {
	To   string
	Code string
}

// EmailProvider delivers a login code to the user. Implementations:
// DevEmailProvider (logs instead of sending) and, later, a production
// provider (out of scope for the MVP).
type EmailProvider interface {
	Send(ctx context.Context, msg EmailMessage) error
}

// DevEmailProvider is the development driver: Send logs one structured
// event and returns nil (dev delivery is a no-op). exposeCodes=true adds
// the plaintext code to the log event for local debugging; the default
// false keeps it out of the logs entirely.
type DevEmailProvider struct {
	logger      *slog.Logger
	exposeCodes bool
}

// compile-time check that the dev driver satisfies the port.
var _ EmailProvider = (*DevEmailProvider)(nil)

// NewDevEmailProvider builds the dev driver. logger must be non-nil and
// receives the delivery events; exposeCodes=false (production-safe default)
// logs only the SHA-256 email locator, never the plaintext code.
func NewDevEmailProvider(logger *slog.Logger, exposeCodes bool) *DevEmailProvider {
	return &DevEmailProvider{logger: logger, exposeCodes: exposeCodes}
}

// Send logs the delivery event and returns nil: dev delivery never fails
// and never sends email. The event carries event="auth_email_code" and the
// hashEmail locator of the recipient; the plaintext code is appended only
// when exposeCodes was enabled at construction.
func (p *DevEmailProvider) Send(_ context.Context, msg EmailMessage) error {
	attrs := []any{
		slog.String("event", "auth_email_code"),
		slog.String("email_hash", hashEmail(msg.To)),
	}
	if p.exposeCodes {
		attrs = append(attrs, slog.String("code", msg.Code))
	}
	p.logger.Info("dev email delivery", attrs...)
	return nil
}
