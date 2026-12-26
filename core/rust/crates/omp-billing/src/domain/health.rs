//! Health polling (design 2026-12-26 §5.2): periodically
//! `GET {internal_base_url}/health` per enabled parser (ulov/jackett health
//! endpoints are anonymous), cache status with TTL, poll failure →
//! `unhealthy`, never crash the service. Intervals/TTL are builder's call
//! (design §6): 15 s poll, 30 s TTL, 5 s request timeout.

use std::collections::HashMap;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use reqwest::Client;
use tracing::warn;

use crate::domain::parsers::{ParserStatus, now_ms};
use crate::store::ParserStore;

/// Cache TTL: a cached status older than this is reported as `Unknown`
/// until the next poll refreshes it (builder's call, design §6).
pub const CACHE_TTL_MS: i64 = 30_000;
/// Poll interval (builder's call, design §6).
pub const POLL_INTERVAL: Duration = Duration::from_secs(15);
/// Per-request timeout for a single health probe.
const REQUEST_TIMEOUT: Duration = Duration::from_secs(5);

type Clock = Arc<dyn Fn() -> i64 + Send + Sync>;

/// Cached health status per parser id: `(status, updated_at_ms)`.
/// `get` returns `Unknown` when the entry is missing or older than the TTL.
pub struct HealthCache {
    entries: Mutex<HashMap<String, (ParserStatus, i64)>>,
    clock: Clock,
}

impl HealthCache {
    pub fn new() -> Self {
        Self::with_clock(Arc::new(now_ms))
    }

    /// Test seam: inject a manual clock.
    pub fn with_clock(clock: Clock) -> Self {
        Self {
            entries: Mutex::new(HashMap::new()),
            clock,
        }
    }

    pub fn set(&self, id: &str, status: ParserStatus) {
        let at = (self.clock)();
        match self.entries.lock() {
            Ok(mut entries) => {
                entries.insert(id.to_string(), (status, at));
            }
            Err(err) => warn!(error = %err, "health cache lock poisoned"),
        }
    }

    pub fn get(&self, id: &str) -> ParserStatus {
        let now = (self.clock)();
        match self.entries.lock() {
            Ok(entries) => match entries.get(id) {
                Some((status, at)) if now.saturating_sub(*at) <= CACHE_TTL_MS => *status,
                _ => ParserStatus::Unknown,
            },
            Err(err) => {
                warn!(error = %err, "health cache lock poisoned");
                ParserStatus::Unknown
            }
        }
    }
}

/// Periodic health poller. Every failure path logs and continues — the poll
/// task must never crash the service (design §5.2).
pub struct HealthPoller<S: ParserStore> {
    store: Arc<S>,
    cache: Arc<HealthCache>,
    http: Client,
}

impl<S: ParserStore + 'static> HealthPoller<S> {
    pub fn new(store: Arc<S>, cache: Arc<HealthCache>) -> Self {
        let http = Client::builder()
            .timeout(REQUEST_TIMEOUT)
            .build()
            // Build failure here is a startup-time programming error (no
            // TLS backend configured is impossible for an http-only client);
            // plaintext-only per ADR-032.
            .expect("health poller HTTP client");
        Self { store, cache, http }
    }

    /// Spawn the polling loop. The first tick fires immediately, so a fresh
    /// boot gets statuses right away.
    pub fn spawn(self: Arc<Self>) -> tokio::task::JoinHandle<()> {
        tokio::spawn(async move {
            let mut ticker = tokio::time::interval(POLL_INTERVAL);
            ticker.set_missed_tick_behavior(tokio::time::MissedTickBehavior::Delay);
            loop {
                ticker.tick().await;
                self.poll_once().await;
            }
        })
    }

    /// One poll pass over all enabled parsers. Public for tests.
    pub async fn poll_once(&self) {
        let parsers = match self.store.list_parsers().await {
            Ok(parsers) => parsers,
            Err(err) => {
                warn!(error = %err, "health poll: registry read failed");
                return;
            }
        };
        for parser in parsers {
            if !parser.enabled {
                continue;
            }
            let url = format!("{}/health", parser.internal_base_url.trim_end_matches('/'));
            match self.http.get(&url).send().await {
                Ok(response) if response.status().is_success() => {
                    self.cache.set(&parser.id, ParserStatus::Healthy);
                }
                Ok(response) => {
                    warn!(
                        parser_id = %parser.id,
                        status = response.status().as_u16(),
                        "health poll: non-success status"
                    );
                    self.cache.set(&parser.id, ParserStatus::Unhealthy);
                }
                Err(err) => {
                    warn!(parser_id = %parser.id, error = %err, "health poll failed");
                    self.cache.set(&parser.id, ParserStatus::Unhealthy);
                }
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::domain::parsers::{NewParser, ParserKind};
    use crate::store::memory::MemoryStore;

    #[test]
    fn cache_ttl_expires_to_unknown() {
        use std::sync::atomic::{AtomicI64, Ordering};
        let now = Arc::new(AtomicI64::new(0));
        let clock: Clock = {
            let reader = Arc::clone(&now);
            Arc::new(move || reader.load(Ordering::SeqCst))
        };
        let cache = HealthCache::with_clock(clock);
        cache.set("ulov", ParserStatus::Healthy);
        // Missing id → Unknown.
        assert_eq!(cache.get("missing"), ParserStatus::Unknown);
        // Within TTL → cached status.
        now.store(CACHE_TTL_MS, Ordering::SeqCst);
        assert_eq!(cache.get("ulov"), ParserStatus::Healthy);
        // Beyond TTL → Unknown until the next poll refreshes it.
        now.store(CACHE_TTL_MS + 1, Ordering::SeqCst);
        assert_eq!(cache.get("ulov"), ParserStatus::Unknown);
        // A refresh inside the TTL restores a fresh status.
        cache.set("ulov", ParserStatus::Unhealthy);
        assert_eq!(cache.get("ulov"), ParserStatus::Unhealthy);
    }

    /// One-shot HTTP server on an ephemeral port: answers every request with
    /// the given status line. Used to drive the poller without mocks.
    async fn one_shot_server(status: u16) -> String {
        let listener = tokio::net::TcpListener::bind("127.0.0.1:0")
            .await
            .expect("bind test server");
        let addr = listener.local_addr().expect("local addr");
        tokio::spawn(async move {
            if let Ok((mut stream, _)) = listener.accept().await {
                use tokio::io::{AsyncReadExt, AsyncWriteExt};
                let mut buf = [0u8; 4096];
                let _ = stream.read(&mut buf).await;
                let _ = stream
                    .write_all(
                        format!(
                            "HTTP/1.1 {status} X\r\nContent-Length: 0\r\nConnection: close\r\n\r\n"
                        )
                        .as_bytes(),
                    )
                    .await;
            }
        });
        format!("http://{addr}")
    }

    #[tokio::test]
    async fn poll_success_marks_healthy() {
        let base = one_shot_server(200).await;
        let store = MemoryStore::new();
        store
            .insert_parser(&NewParser {
                id: "ulov".to_string(),
                kind: ParserKind::Ulov,
                name: "Ulov".to_string(),
                internal_base_url: base.clone(),
                public_base_url: "http://proxy.example/ulov".to_string(),
                enabled: true,
            })
            .await
            .expect("insert");
        let cache = Arc::new(HealthCache::new());
        let poller = HealthPoller::new(Arc::new(store), Arc::clone(&cache));
        poller.poll_once().await;
        assert_eq!(cache.get("ulov"), ParserStatus::Healthy);
    }

    #[tokio::test]
    async fn poll_failure_marks_unhealthy_and_does_not_panic() {
        // Nothing listening on this port → connection refused.
        let store = MemoryStore::new();
        store
            .insert_parser(&NewParser {
                id: "jackett".to_string(),
                kind: ParserKind::Jackett,
                name: "Jackett".to_string(),
                internal_base_url: "http://127.0.0.1:1".to_string(),
                public_base_url: "http://proxy.example/jackett".to_string(),
                enabled: true,
            })
            .await
            .expect("insert");
        let cache = Arc::new(HealthCache::new());
        let poller = HealthPoller::new(Arc::new(store), Arc::clone(&cache));
        poller.poll_once().await;
        assert_eq!(cache.get("jackett"), ParserStatus::Unhealthy);
    }

    #[tokio::test]
    async fn poll_non_success_marks_unhealthy() {
        let base = one_shot_server(500).await;
        let store = MemoryStore::new();
        store
            .insert_parser(&NewParser {
                id: "ulov".to_string(),
                kind: ParserKind::Ulov,
                name: "Ulov".to_string(),
                internal_base_url: base,
                public_base_url: "http://proxy.example/ulov".to_string(),
                enabled: true,
            })
            .await
            .expect("insert");
        let cache = Arc::new(HealthCache::new());
        let poller = HealthPoller::new(Arc::new(store), Arc::clone(&cache));
        poller.poll_once().await;
        assert_eq!(cache.get("ulov"), ParserStatus::Unhealthy);
    }

    #[tokio::test]
    async fn disabled_parsers_are_not_polled() {
        let base = one_shot_server(200).await;
        let store = MemoryStore::new();
        store
            .insert_parser(&NewParser {
                id: "ulov".to_string(),
                kind: ParserKind::Ulov,
                name: "Ulov".to_string(),
                internal_base_url: base,
                public_base_url: "http://proxy.example/ulov".to_string(),
                enabled: false,
            })
            .await
            .expect("insert");
        let cache = Arc::new(HealthCache::new());
        let poller = HealthPoller::new(Arc::new(store), Arc::clone(&cache));
        poller.poll_once().await;
        assert_eq!(cache.get("ulov"), ParserStatus::Unknown);
    }
}
