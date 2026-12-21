// provider_test.go — EmailProvider port + DevEmailProvider tests
// (ADR-005 MVP, task 4).
//
// The dev driver must satisfy the privacy rule: with the default flag the
// plaintext code NEVER reaches the log output (only the SHA-256 email
// locator); the code attr appears only when exposeCodes is explicitly set.

package auth

import (
	"context"
	"fmt"
	"log/slog"
	"strings"
	"testing"
)

// captureHandler collects every log record as one rendered string (message +
// bound attrs + record attrs as "key=value" pairs) so tests can assert on
// the exact log output. Small in-package version of the userdata
// privacy_test.go capture pattern; no mutex needed (no concurrent tests).
type captureHandler struct {
	lines *[]string
	attrs []slog.Attr
	group string // accumulated "g1.g2." key prefix ("" = no group)
}

func newCaptureHandler() *captureHandler {
	return &captureHandler{lines: new([]string)}
}

func (c *captureHandler) Enabled(context.Context, slog.Level) bool { return true }

func (c *captureHandler) Handle(_ context.Context, r slog.Record) error {
	var sb strings.Builder
	sb.WriteString(r.Message)
	write := func(key string, v any) {
		sb.WriteString(" ")
		sb.WriteString(c.group)
		sb.WriteString(key)
		sb.WriteString("=")
		sb.WriteString(fmt.Sprint(v))
	}
	for _, a := range c.attrs {
		write(a.Key, a.Value.Any())
	}
	r.Attrs(func(a slog.Attr) bool {
		write(a.Key, a.Value.Any())
		return true
	})
	*c.lines = append(*c.lines, sb.String())
	return nil
}

func (c *captureHandler) WithAttrs(attrs []slog.Attr) slog.Handler {
	if len(attrs) == 0 {
		return c
	}
	merged := make([]slog.Attr, 0, len(c.attrs)+len(attrs))
	merged = append(merged, c.attrs...)
	merged = append(merged, attrs...)
	return &captureHandler{lines: c.lines, attrs: merged, group: c.group}
}

func (c *captureHandler) WithGroup(name string) slog.Handler {
	if name == "" {
		return c
	}
	return &captureHandler{lines: c.lines, attrs: c.attrs, group: c.group + name + "."}
}

// TestDevEmailProviderHidesCodeByDefault is the privacy guard: with
// exposeCodes=false the plaintext code must NOT appear anywhere in the log
// output (message + all attr values); only the event attr and the
// SHA-256 email locator may.
func TestDevEmailProviderHidesCodeByDefault(t *testing.T) {
	capH := newCaptureHandler()
	p := NewDevEmailProvider(slog.New(capH), false)

	msg := EmailMessage{To: "user@example.com", Code: "123456"}
	if err := p.Send(context.Background(), msg); err != nil {
		t.Fatalf("dev delivery error = %v, want nil (no-op delivery)", err)
	}

	lines := *capH.lines
	if len(lines) != 1 {
		t.Fatalf("captured %d log records, want exactly 1", len(lines))
	}
	out := strings.Join(lines, "\n")
	if strings.Contains(out, msg.Code) {
		t.Fatalf("plaintext code %q leaked into log output: %q", msg.Code, out)
	}
	if want := hashEmail(msg.To); !strings.Contains(out, "email_hash="+want) {
		t.Fatalf("log output lacks email_hash=%q: %q", want, out)
	}
	if !strings.Contains(out, "event=auth_email_code") {
		t.Fatalf("log output lacks event=auth_email_code attr: %q", out)
	}
}

// TestDevEmailProviderExposesCodeWhenFlagged: with exposeCodes=true the
// plaintext code IS logged (explicit local-dev debugging opt-in), alongside
// the email locator.
func TestDevEmailProviderExposesCodeWhenFlagged(t *testing.T) {
	capH := newCaptureHandler()
	p := NewDevEmailProvider(slog.New(capH), true)

	msg := EmailMessage{To: "user@example.com", Code: "123456"}
	if err := p.Send(context.Background(), msg); err != nil {
		t.Fatalf("dev delivery error = %v, want nil (no-op delivery)", err)
	}

	lines := *capH.lines
	if len(lines) != 1 {
		t.Fatalf("captured %d log records, want exactly 1", len(lines))
	}
	out := lines[0]
	if !strings.Contains(out, "code="+msg.Code) {
		t.Fatalf("exposeCodes=true: log output lacks code attr with plaintext: %q", out)
	}
	if want := hashEmail(msg.To); !strings.Contains(out, "email_hash="+want) {
		t.Fatalf("log output lacks email_hash=%q: %q", want, out)
	}
}

// fakeEmailProvider is the in-memory EmailProvider used by the handler tests
// (task 7, same package) to capture exactly what the delivery layer sends.
type fakeEmailProvider struct {
	sent []EmailMessage
}

var _ EmailProvider = (*fakeEmailProvider)(nil)

func (f *fakeEmailProvider) Send(_ context.Context, msg EmailMessage) error {
	f.sent = append(f.sent, msg)
	return nil
}

// TestFakeEmailProviderCaptures pins the fake's contract: every Send is
// captured verbatim, in order, with a nil error.
func TestFakeEmailProviderCaptures(t *testing.T) {
	fake := &fakeEmailProvider{}
	ctx := context.Background()

	first := EmailMessage{To: "a@example.com", Code: "111111"}
	second := EmailMessage{To: "b@example.com", Code: "222222"}
	if err := fake.Send(ctx, first); err != nil {
		t.Fatalf("send first: %v", err)
	}
	if err := fake.Send(ctx, second); err != nil {
		t.Fatalf("send second: %v", err)
	}

	if len(fake.sent) != 2 {
		t.Fatalf("sent = %d messages, want 2", len(fake.sent))
	}
	if fake.sent[0] != first || fake.sent[1] != second {
		t.Fatalf("sent = %+v, want [%+v %+v]", fake.sent, first, second)
	}
}
