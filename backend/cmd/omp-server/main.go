// Command omp-server is the backend composition root: it loads env config,
// connects PostgreSQL, applies the embedded migrations, wires the auth and
// userdata domains onto one mux behind security timeouts, runs the janitor
// ticker (expired login codes + expired sessions, follow-up F7), and shuts
// down gracefully on SIGINT/SIGTERM.
//
// Secret hygiene: DATABASE_URL and PAIRING_TOKEN_KEY values are never logged.
package main

import (
	"context"
	"errors"
	"fmt"
	"log/slog"
	"net/http"
	"os"
	"os/signal"
	"syscall"
	"time"

	"github.com/jackc/pgx/v5/pgxpool"
	"github.com/spacesarmat/omp-v.2/backend/internal/auth"
	"github.com/spacesarmat/omp-v.2/backend/internal/db"
	"github.com/spacesarmat/omp-v.2/backend/internal/mdnsbridge"
	"github.com/spacesarmat/omp-v.2/backend/internal/userdata"
	"github.com/spacesarmat/omp-v.2/backend/migrations"
)

func main() {
	if err := run(); err != nil {
		slog.Error("server fatal", "err", err)
		os.Exit(1)
	}
}

func run() error {
	cfg, err := LoadConfig(os.Getenv)
	if err != nil {
		return err
	}

	// ParseConfig errors can embed the (best-effort-redacted) DSN, so the
	// error text is deliberately NOT included here.
	poolCfg, err := pgxpool.ParseConfig(cfg.DatabaseURL)
	if err != nil {
		return errors.New("DATABASE_URL is not a valid PostgreSQL connection URL")
	}
	pool, err := pgxpool.NewWithConfig(context.Background(), poolCfg)
	if err != nil {
		return fmt.Errorf("create connection pool: %w", err)
	}
	defer pool.Close()

	// The signal context is declared AFTER the pool defer so LIFO unwinding
	// runs stop() before pool.Close(): the janitor goroutine observes the
	// cancelled ctx (its in-flight sweep aborts via ctx) before pool.Close
	// waits for borrowed connections.
	ctx, stop := signal.NotifyContext(context.Background(), os.Interrupt, syscall.SIGTERM)
	defer stop()

	if err := pool.Ping(ctx); err != nil {
		return fmt.Errorf("ping database: %w", err)
	}

	if err := db.Migrate(ctx, pool, migrations.FS); err != nil {
		return err
	}
	slog.Info("database migrations applied")

	// ---- auth domain ----
	authStore := auth.NewStore(pool)
	authAuditor := auth.NewAuditor(pool)

	var provider auth.EmailProvider
	if cfg.DevEmailProvider {
		// Log-only provider: no email is sent. Login codes are neither
		// emailed nor logged unless DEV_EMAIL_EXPOSE_CODES explicitly opts
		// in (local debugging only). Must never run in production
		// (ADR-005 follow-up).
		provider = auth.NewDevEmailProvider(slog.Default(), cfg.DevEmailExposeCodes)
		slog.Warn("DEV_EMAIL_PROVIDER is enabled: login codes are neither emailed nor logged; never use in production")
		if cfg.DevEmailExposeCodes {
			slog.Warn("DEV_EMAIL_EXPOSE_CODES is enabled: plaintext login codes WILL appear in the server log; local debugging only, never production")
		}
	} else {
		return errors.New("production email provider is not wired yet (follow-up: ADR-005)")
	}

	// Auth limiters per the approved spec (rate-limit budget table):
	// code request 3 per 15 min per email; code + verify 5 per min per IP.
	authHandler := auth.NewHandler(authStore, pool, provider,
		userdata.NewIPLimiter(3, 15*time.Minute),
		userdata.NewIPLimiter(5, time.Minute),
		userdata.NewIPLimiter(5, time.Minute),
		authAuditor)

	// ---- userdata domain ----
	svc := userdata.NewService(pool)
	svc.SetDeletionAuditor(userdata.NewPGDeletionAuditor(pool))
	pairingSvc, err := userdata.NewPairingService(pool, cfg.PairingTokenKey, time.Now)
	if err != nil {
		return fmt.Errorf("pairing service: %w", err)
	}
	hub := userdata.NewHub()
	devices := userdata.NewDeviceRegistry(pool)

	// Limiter budgets mirror the approved test wiring (userdata/handler_test.go)
	// and the ADR-030 rate-limit decisions.
	udHandler := userdata.NewHandler(svc, authStore,
		userdata.NewPushLimiter(userdata.DefaultPushLimitPerMin, time.Minute),
		userdata.NewPushLimiter(userdata.DefaultBootstrapLimitPerMin, time.Minute),
		userdata.NewPushLimiter(userdata.DefaultWipeLimitPerMin, time.Minute),
		userdata.NewPushLimiter(10, time.Minute), // device register: 10/min per account
		hub, pairingSvc,
		userdata.NewIPLimiter(5, time.Minute),  // pairing start
		userdata.NewIPLimiter(10, time.Minute), // pairing preview
		userdata.NewIPLimiter(10, time.Minute), // pairing approve
		userdata.NewIPLimiter(userdata.DefaultPollLimitPerIP, time.Minute),
		userdata.NewIPLimiter(userdata.DefaultCancelLimitPerIP, time.Minute),
		devices)

	// ADR-033: opt-in backend mDNS discovery bridge (TORRSERVER_MDNS). Off
	// by default; when on, instances (metadata only) are served via
	// GET /v1/torrserver/instances. The bridge goroutine ends with ctx.
	if cfg.TorrServerMDNS {
		bridge := mdnsbridge.NewBridge()
		udHandler.SetMDNS(bridge,
			userdata.NewPushLimiter(10, time.Minute)) // instances: 10/min per account
		go bridge.Run(ctx, mdnsBrowse, mdnsbridge.DefaultProber())
		slog.Info("torrserver mDNS bridge enabled", "service", mdnsbridge.ServiceType)
	}

	// Root mux: auth owns /v1/auth/*, userdata owns everything else. The two
	// route sets do not overlap (auth 404s its own unknowns).
	mux := http.NewServeMux()
	mux.Handle("/v1/auth/", authHandler)
	mux.Handle("/", udHandler)

	// withHijackCleaner clears the conn deadlines on hijack so the /v1/events
	// WebSocket survives the Write/ReadTimeout marks below (net/http skips its
	// own deadline clearing on the hijacked path, server.go:2140-2145).
	srv := &http.Server{
		Addr: cfg.Addr,
		// withCORS (ADR-032 prerequisite) answers the OPTIONS preflight and
		// marks responses CORS-allowed for the LAN web apps; auth stays
		// Bearer-in-header, so the wildcard origin grants nothing extra.
		Handler:           withHijackCleaner(withCORS(mux)),
		ReadHeaderTimeout: 5 * time.Second,
		ReadTimeout:       30 * time.Second,
		WriteTimeout:      30 * time.Second,
		IdleTimeout:       120 * time.Second,
	}

	// Janitor (closes follow-up F7): sweep expired login codes and sessions
	// every 5 minutes. Failures are logged, never fatal.
	go janitorLoop(ctx, authStore, pool, 5*time.Minute)
	// ADR-039 retention purge: physically remove expired tombstones through
	// deletion_audit and raise retained_seq. Failures are logged, never fatal.
	go retentionLoop(ctx, svc, time.Hour)
	srvErr := make(chan error, 1)
	// Plaintext HTTP by design: this MVP binary has no TLS listener; production
	// deployments must terminate TLS at a reverse proxy (see cmd/README.md).
	go func() { srvErr <- srv.ListenAndServe() }()
	slog.Info("server starting", "addr", cfg.Addr, "dev_email_provider", cfg.DevEmailProvider)

	select {
	case err := <-srvErr:
		if err != nil && !errors.Is(err, http.ErrServerClosed) {
			return fmt.Errorf("listen and serve: %w", err)
		}
		return nil
	case <-ctx.Done():
		slog.Info("shutdown signal received, draining")
		// KNOWN MVP CAVEAT: http.Server.Shutdown does not wait for hijacked
		// connections (server.go:3241), so live /v1/events WebSocket sockets
		// are cut abruptly and in-flight WS queries may error against the
		// closing pool. Accepted for the MVP because no client app is wired
		// yet (ADR-030 app-wiring is the follow-up); WS drain support is a
		// follow-up task.
		shutdownCtx, cancel := context.WithTimeout(context.Background(), 10*time.Second)
		defer cancel()
		if err := srv.Shutdown(shutdownCtx); err != nil {
			// Grace period expired: force-close the active connections so
			// in-flight handlers' request contexts cancel and the deferred
			// pool.Close() cannot hang on connections borrowed by stuck
			// requests (e.g. a query waiting on a database lock).
			slog.Warn("graceful shutdown timed out, forcing connection close", "err", err)
			_ = srv.Close()
			return fmt.Errorf("graceful shutdown: %w", err)
		}
		slog.Info("server stopped")
		return nil
	}
}
