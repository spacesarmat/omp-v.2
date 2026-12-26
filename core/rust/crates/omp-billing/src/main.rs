//! omp-billing — parser registry (Ulov/Jackett) + billing schema skeleton
//! service (design docs/superpowers/specs/2026-12-26-parsers-billing-design.md
//! §5.2; ADR-037).
//!
//! Env-only config (design §5.2; secrets are NEVER logged — errors name the
//! variable, not its value, backend/cmd/README.md precedent):
//! - `DATABASE_URL` (required) — pgrust connection string (internal network,
//!   plaintext per ADR-032/034);
//! - `ADDR` (default `:8091`, matches compose design §5.1);
//! - `BILLING_ADMIN_KEY` (optional; admin endpoints reject while unset);
//! - seed env (design §5.2 senior decision Q3): `ULOV_PUBLIC_BASE_URL`,
//!   `JACKETT_PUBLIC_BASE_URL` (+ builder's call: optional
//!   `ULOV_INTERNAL_BASE_URL` / `JACKETT_INTERNAL_BASE_URL`, defaulting to
//!   the compose service DNS names).
//!
//! Boot order: config → connect pgrust → embedded migrations → first-boot
//! seed → spawn health poller → serve (graceful SIGINT/SIGTERM).

mod domain;
mod http;
mod store;

use std::sync::Arc;

use domain::health::{HealthCache, HealthPoller};
use domain::parsers::SeedConfig;

#[tokio::main]
async fn main() {
    init_tracing();
    if let Err(err) = run().await {
        // Names the failure without secret values.
        tracing::error!(error = %err, "omp-billing failed to start");
        std::process::exit(1);
    }
}

/// Env-only config. `DATABASE_URL` missing is a startup error (named, never
/// echoed). `ADDR` defaults to `:8091` (compose design §5.1).
struct Config {
    database_url: String,
    addr: String,
    admin_key: Option<String>,
    seed: SeedConfig,
}

fn load_config() -> Result<Config, String> {
    let database_url = std::env::var("DATABASE_URL")
        .map_err(|_| "DATABASE_URL is required".to_string())
        .and_then(|value| {
            if value.trim().is_empty() {
                Err("DATABASE_URL is empty".to_string())
            } else {
                Ok(value)
            }
        })?;
    let addr = std::env::var("ADDR").unwrap_or_else(|_| ":8091".to_string());
    let admin_key = std::env::var("BILLING_ADMIN_KEY")
        .ok()
        .map(|value| value.trim().to_string())
        .filter(|value| !value.is_empty());
    let seed = SeedConfig {
        ulov_public: std::env::var("ULOV_PUBLIC_BASE_URL").ok(),
        jackett_public: std::env::var("JACKETT_PUBLIC_BASE_URL").ok(),
        // Builder's call (design §6): internal URLs default to the compose
        // service DNS names (design §5.1 topology); env can override.
        ulov_internal: std::env::var("ULOV_INTERNAL_BASE_URL")
            .unwrap_or_else(|_| "http://ulov:9117".to_string()),
        jackett_internal: std::env::var("JACKETT_INTERNAL_BASE_URL")
            .unwrap_or_else(|_| "http://jackett:9117".to_string()),
    };
    Ok(Config {
        database_url,
        addr,
        admin_key,
        seed,
    })
}

async fn run() -> Result<(), String> {
    let config = load_config()?;

    let mut store = store::postgres::PostgresStore::connect(&config.database_url)
        .await
        .map_err(|err| err.to_string())?;
    store::postgres::migrate(store.client_mut())
        .await
        .map_err(|err| err.to_string())?;
    let store = Arc::new(store);

    // First-boot seed (design §5.2 senior decision Q3): empty registry +
    // seed env → insert ulov/jackett entries. Runtime logic, not static SQL.
    domain::parsers::seed_if_empty(store.as_ref(), &config.seed)
        .await
        .map_err(|err| err.to_string())?;

    // Health poller: never crashes the service (failures log + mark
    // unhealthy, design §5.2).
    let health = Arc::new(HealthCache::new());
    let poller = Arc::new(HealthPoller::new(store.clone(), Arc::clone(&health)));
    let poller_handle = poller.spawn();

    let state = Arc::new(http::AppState {
        store,
        health,
        admin_key: config.admin_key,
    });
    let app = http::router(state);

    let listener = tokio::net::TcpListener::bind(&normalize_addr(&config.addr))
        .await
        .map_err(|err| format!("ADDR bind failed: {err}"))?;
    tracing::info!(addr = %config.addr, "omp-billing listening");

    axum::serve(listener, app)
        .with_graceful_shutdown(shutdown_signal())
        .await
        .map_err(|err| format!("server error: {err}"))?;

    poller_handle.abort();
    tracing::info!("omp-billing stopped");
    Ok(())
}

/// `ADDR` accepts a plain `:PORT` shorthand (design §5.1 uses `ADDR=:8091`);
/// std `ToSocketAddrs` needs a host, so `:PORT` is expanded to `0.0.0.0:PORT`
/// (IPv4 all-interfaces; the container has no IPv6 requirement in MVP).
fn normalize_addr(addr: &str) -> String {
    let addr = addr.trim();
    if addr.starts_with(':') {
        format!("0.0.0.0{addr}")
    } else {
        addr.to_string()
    }
}

/// Graceful shutdown on SIGINT/SIGTERM (design §5.2; ADR-010 healthchecks /
/// compose stop semantics).
async fn shutdown_signal() {
    let ctrl_c = async {
        tokio::signal::ctrl_c()
            .await
            .expect("install Ctrl-C handler");
    };
    #[cfg(unix)]
    let terminate = async {
        tokio::signal::unix::signal(tokio::signal::unix::SignalKind::terminate())
            .expect("install SIGTERM handler")
            .recv()
            .await;
    };
    #[cfg(not(unix))]
    let terminate = std::future::pending::<()>();

    tokio::select! {
        _ = ctrl_c => {},
        _ = terminate => {},
    }
    tracing::info!("shutdown signal received");
}

/// Structured JSON logs (ADR-010; design §5.2). Level via RUST_LOG, default
/// info. Secrets are never logged anywhere in this crate.
fn init_tracing() {
    tracing_subscriber::fmt()
        .json()
        .with_env_filter(
            tracing_subscriber::EnvFilter::try_from_default_env()
                .unwrap_or_else(|_| tracing_subscriber::EnvFilter::new("info")),
        )
        .init();
}
