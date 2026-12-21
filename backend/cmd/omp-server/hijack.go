package main

import (
	"bufio"
	"errors"
	"log/slog"
	"net"
	"net/http"
	"time"
)

// hijackCleaner wraps an http.ResponseWriter and clears the underlying
// connection's read/write deadlines after a hijack.
//
// Why: net/http sets an absolute WriteDeadline before the handler runs
// (ReadTimeout/WriteTimeout, server.go:1042-1046) and a ReadDeadline for the
// request head (server.go:1103). For hijacked connections the deadline-clearing
// at server.go:2145 is skipped (early return at 2140-2143), and
// coder/websocket v1.8.16 never clears raw-socket deadlines (accept.go:160;
// netconn.go:207-229 uses internal timers only). Without this wrapper every
// long-lived /v1/events WebSocket would die at the WriteTimeout mark. Clearing
// deadlines on hijack keeps the security timeouts for ordinary HTTP while
// letting WebSocket connections live indefinitely.
type hijackCleaner struct {
	http.ResponseWriter
}

var errNoHijack = errors.New("hijack: underlying ResponseWriter does not implement http.Hijacker")

// Unwrap exposes the wrapped ResponseWriter so callers that probe for
// optional interfaces (http.Flusher, io.ReaderFrom, ...) through an
// Unwrap chain still reach the concrete server writer (repo convention:
// userdata/responsecontroller.go).
func (c hijackCleaner) Unwrap() http.ResponseWriter { return c.ResponseWriter }

// Hijack delegates to the inner writer, then clears the connection's read and
// write deadlines so the hijacked (WebSocket) connection is not bound by the
// http.Server timeouts.
func (c hijackCleaner) Hijack() (net.Conn, *bufio.ReadWriter, error) {
	hj, ok := c.ResponseWriter.(http.Hijacker)
	if !ok {
		return nil, nil, errNoHijack
	}
	conn, rw, err := hj.Hijack()
	if err != nil {
		return nil, nil, err
	}
	if conn != nil {
		if derr := conn.SetReadDeadline(time.Time{}); derr != nil {
			slog.Debug("hijack: clear read deadline", "err", derr)
		}
		if derr := conn.SetWriteDeadline(time.Time{}); derr != nil {
			slog.Debug("hijack: clear write deadline", "err", derr)
		}
	}
	return conn, rw, nil
}

// withHijackCleaner returns a middleware that serves every request through a
// hijackCleaner ResponseWriter. The deadline clear happens only on actual
// hijack, so plain HTTP responses are unaffected.
func withHijackCleaner(next http.Handler) http.Handler {
	return http.HandlerFunc(func(w http.ResponseWriter, r *http.Request) {
		next.ServeHTTP(hijackCleaner{w}, r)
	})
}
