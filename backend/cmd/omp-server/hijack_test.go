package main

import (
	"bufio"
	"errors"
	"net"
	"net/http"
	"net/http/httptest"
	"testing"
	"time"
)

// deadlineRecordingConn is a fake net.Conn that records deadline clears.
type deadlineRecordingConn struct {
	readCalls  []time.Time
	writeCalls []time.Time
}

func (c *deadlineRecordingConn) SetReadDeadline(t time.Time) error {
	c.readCalls = append(c.readCalls, t)
	return nil
}

func (c *deadlineRecordingConn) SetWriteDeadline(t time.Time) error {
	c.writeCalls = append(c.writeCalls, t)
	return nil
}

func (c *deadlineRecordingConn) Read([]byte) (int, error)      { return 0, nil }
func (c *deadlineRecordingConn) Write(b []byte) (int, error)   { return len(b), nil }
func (c *deadlineRecordingConn) Close() error                  { return nil }
func (c *deadlineRecordingConn) LocalAddr() net.Addr           { return nil }
func (c *deadlineRecordingConn) RemoteAddr() net.Addr          { return nil }
func (c *deadlineRecordingConn) SetDeadline(t time.Time) error { return nil }

// fakeHijackWriter is a minimal http.ResponseWriter that implements
// http.Hijacker and returns a deadlineRecordingConn.
type fakeHijackWriter struct {
	header http.Header
	conn   *deadlineRecordingConn
	err    error
}

func (w *fakeHijackWriter) Header() http.Header {
	if w.header == nil {
		w.header = make(http.Header)
	}
	return w.header
}
func (w *fakeHijackWriter) Write(b []byte) (int, error) { return len(b), nil }
func (w *fakeHijackWriter) WriteHeader(int)             {}
func (w *fakeHijackWriter) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	if w.err != nil {
		return nil, nil, w.err
	}
	return w.conn, bufio.NewReadWriter(bufio.NewReader(w.conn), bufio.NewWriter(w.conn)), nil
}

// TestHijackCleanerClearsDeadlines: after a successful hijack both the read
// and write deadlines of the returned conn are cleared (zero time), and the
// original conn/ReadWriter are delegated through unchanged.
func TestHijackCleanerClearsDeadlines(t *testing.T) {
	conn := &deadlineRecordingConn{}
	inner := &fakeHijackWriter{conn: conn}
	wrapper := hijackCleaner{inner}

	gotConn, rw, err := wrapper.Hijack()
	if err != nil {
		t.Fatalf("Hijack: %v", err)
	}
	if gotConn != net.Conn(conn) {
		t.Error("Hijack did not return the underlying conn")
	}
	if rw == nil || rw.Reader == nil || rw.Writer == nil {
		t.Error("Hijack did not return a usable ReadWriter")
	}
	if len(conn.readCalls) != 1 || !conn.readCalls[0].IsZero() {
		t.Errorf("read deadline not cleared with zero time: calls=%v", conn.readCalls)
	}
	if len(conn.writeCalls) != 1 || !conn.writeCalls[0].IsZero() {
		t.Errorf("write deadline not cleared with zero time: calls=%v", conn.writeCalls)
	}
}

// TestHijackCleanerPropagatesError: when the inner Hijack fails, the error
// propagates and no deadline calls are made.
func TestHijackCleanerPropagatesError(t *testing.T) {
	conn := &deadlineRecordingConn{}
	boom := errors.New("hijack boom")
	inner := &fakeHijackWriter{conn: conn, err: boom}
	wrapper := hijackCleaner{inner}

	_, _, err := wrapper.Hijack()
	if !errors.Is(err, boom) {
		t.Fatalf("Hijack error = %v, want %v", err, boom)
	}
	if len(conn.readCalls) != 0 || len(conn.writeCalls) != 0 {
		t.Error("deadline calls made despite hijack failure")
	}
}

// TestWithHijackCleanerPassthrough: a plain (non-hijacking) handler served
// through the middleware is unaffected — headers and body pass through.
func TestWithHijackCleanerPassthrough(t *testing.T) {
	handler := withHijackCleaner(http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		w.Header().Set("X-Test", "passthrough")
		w.WriteHeader(http.StatusTeapot)
		_, _ = w.Write([]byte("hello"))
	}))

	rec := httptest.NewRecorder()
	handler.ServeHTTP(rec, httptest.NewRequest(http.MethodGet, "/", nil))

	if rec.Code != http.StatusTeapot {
		t.Errorf("status = %d, want %d", rec.Code, http.StatusTeapot)
	}
	if got := rec.Header().Get("X-Test"); got != "passthrough" {
		t.Errorf("X-Test = %q, want passthrough", got)
	}
	if rec.Body.String() != "hello" {
		t.Errorf("body = %q, want hello", rec.Body.String())
	}
}
