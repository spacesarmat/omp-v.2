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

/// Cache key: parser id + the target (`internal_base_url`) the status was
/// probed against (CodeRabbit PR #86). Keying by id alone let a PATCH that
/// changes `internal_base_url` (or a delete+recreate of the same id) report
/// the OLD target's cached status for the new one; keying by identity makes
/// a stale entry unreachable — including from an in-flight probe for the old
/// target, which repopulates only its own (old) key. Trailing slashes are
/// normalized so `/host:9117` and `/host:9117/` share one entry.
fn cache_key(id: &str, target: &str) -> String {
    format!("{id}\n{}", target.trim_end_matches('/'))
}

/// Cached health status per (parser id, target): `(status, updated_at_ms)`.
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

    pub fn set(&self, id: &str, target: &str, status: ParserStatus) {
        let at = (self.clock)();
        match self.entries.lock() {
            Ok(mut entries) => {
                entries.insert(cache_key(id, target), (status, at));
            }
            Err(err) => warn!(error = %err, "health cache lock poisoned"),
        }
    }

    pub fn get(&self, id: &str, target: &str) -> ParserStatus {
        let now = (self.clock)();
        match self.entries.lock() {
            Ok(entries) => match entries.get(&cache_key(id, target)) {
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

    /// One poll pass over all enabled parsers. Probes run CONCURRENTLY
    /// (CodeRabbit PR #86): sequentially, seven parsers hitting the 5 s
    /// timeout push a responsive parser's refresh ~35 s out — beyond the
    /// 30 s cache TTL, so the registry would report `unknown` between
    /// successful probes. Concurrently a pass takes ~REQUEST_TIMEOUT
    /// regardless of parser count. Public for tests.
    pub async fn poll_once(&self) {
        let parsers = match self.store.list_parsers().await {
            Ok(parsers) => parsers,
            Err(err) => {
                warn!(error = %err, "health poll: registry read failed");
                return;
            }
        };
        let mut probes = tokio::task::JoinSet::new();
        for parser in parsers {
            if !parser.enabled {
                continue;
            }
            let http = self.http.clone();
            let cache = Arc::clone(&self.cache);
            probes.spawn(async move {
                let target = parser.internal_base_url.trim_end_matches('/').to_string();
                let url = format!("{target}/health");
                match http.get(&url).send().await {
                    Ok(response) if response.status().is_success() => {
                        cache.set(&parser.id, &target, ParserStatus::Healthy);
                    }
                    Ok(response) => {
                        warn!(
                            parser_id = %parser.id,
                            status = response.status().as_u16(),
                            "health poll: non-success status"
                        );
                        cache.set(&parser.id, &target, ParserStatus::Unhealthy);
                    }
                    Err(err) => {
                        warn!(parser_id = %parser.id, error = %err, "health poll failed");
                        cache.set(&parser.id, &target, ParserStatus::Unhealthy);
                    }
                }
            });
        }
        // Probe bodies never panic (all branches handled); a cancelled/failed
        // task is logged so a silent status loss cannot go unnoticed.
        while let Some(joined) = probes.join_next().await {
            if let Err(err) = joined {
                warn!(error = %err, "health probe task failed");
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
        cache.set("ulov", "http://ulov:9117", ParserStatus::Healthy);
        // Missing id → Unknown.
        assert_eq!(
            cache.get("missing", "http://ulov:9117"),
            ParserStatus::Unknown
        );
        // Within TTL → cached status.
        now.store(CACHE_TTL_MS, Ordering::SeqCst);
        assert_eq!(cache.get("ulov", "http://ulov:9117"), ParserStatus::Healthy);
        // Beyond TTL → Unknown until the next poll refreshes it.
        now.store(CACHE_TTL_MS + 1, Ordering::SeqCst);
        assert_eq!(cache.get("ulov", "http://ulov:9117"), ParserStatus::Unknown);
        // A refresh inside the TTL restores a fresh status.
        cache.set("ulov", "http://ulov:9117", ParserStatus::Unhealthy);
        assert_eq!(
            cache.get("ulov", "http://ulov:9117"),
            ParserStatus::Unhealthy
        );
    }

    #[test]
    fn cache_is_scoped_to_the_target_identity() {
        // CodeRabbit PR #86: a status cached for one target must NOT be
        // reported for another target of the same parser id (PATCH that
        // changes internal_base_url, or delete+recreate of the same id).
        let cache = HealthCache::new();
        cache.set("ulov", "http://ulov:9117", ParserStatus::Healthy);
        assert_eq!(cache.get("ulov", "http://ulov:9117"), ParserStatus::Healthy);
        // New target for the same id → Unknown until probed.
        assert_eq!(
            cache.get("ulov", "http://other:9117"),
            ParserStatus::Unknown
        );
        // Trailing slash is the same target (normalized key).
        assert_eq!(
            cache.get("ulov", "http://ulov:9117/"),
            ParserStatus::Healthy
        );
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
        assert_eq!(cache.get("ulov", &base), ParserStatus::Healthy);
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
        assert_eq!(
            cache.get("jackett", "http://127.0.0.1:1"),
            ParserStatus::Unhealthy
        );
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
                internal_base_url: base.clone(),
                public_base_url: "http://proxy.example/ulov".to_string(),
                enabled: true,
            })
            .await
            .expect("insert");
        let cache = Arc::new(HealthCache::new());
        let poller = HealthPoller::new(Arc::new(store), Arc::clone(&cache));
        poller.poll_once().await;
        assert_eq!(cache.get("ulov", &base), ParserStatus::Unhealthy);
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
                internal_base_url: base.clone(),
                public_base_url: "http://proxy.example/ulov".to_string(),
                enabled: false,
            })
            .await
            .expect("insert");
        let cache = Arc::new(HealthCache::new());
        let poller = HealthPoller::new(Arc::new(store), Arc::clone(&cache));
        poller.poll_once().await;
        assert_eq!(cache.get("ulov", &base), ParserStatus::Unknown);
    }
}
