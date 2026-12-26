//! Parser registry domain: persisted records, API view (record + cached
//! health status), seed-from-env logic (senior decision Q3) and the
//! constant-time admin-key comparison (senior decision: admin guard via
//! `X-Billing-Admin-Key`).

use serde::{Deserialize, Serialize};
use subtle::ConstantTimeEq;
use tracing::{info, warn};

/// Parser type. Wire values are lowercase (`ulov` / `jackett`), matching the
/// `billing_parsers.kind` CHECK constraint.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ParserKind {
    Ulov,
    Jackett,
}

impl ParserKind {
    pub fn as_str(self) -> &'static str {
        match self {
            ParserKind::Ulov => "ulov",
            ParserKind::Jackett => "jackett",
        }
    }
}

/// Cached health status reported by the open registry endpoint.
/// `Unknown` = never polled yet or the cached result expired (TTL).
#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum ParserStatus {
    Healthy,
    Unhealthy,
    Unknown,
}

/// Persisted registry row (no secrets — design §5.2 senior decision Q2:
/// there is NO api_key anywhere in the registry).
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParserRecord {
    pub id: String,
    pub kind: ParserKind,
    pub name: String,
    pub internal_base_url: String,
    pub public_base_url: String,
    pub enabled: bool,
    /// Unix epoch milliseconds.
    pub created_at: i64,
    /// Unix epoch milliseconds.
    pub updated_at: i64,
}

/// API view: the PUBLIC fields of a record + cached health status (design
/// §5.2: open endpoint returns "registry + cached health status"). Field
/// names are camelCase to mirror the mobile `ParserEntry` contract
/// (design §5.4). Explicit field list — NOT a flatten of ParserRecord:
/// `internal_base_url` (compose service DNS names/ports) must never leak
/// through the open, unauthenticated endpoint (Greptile PR #86); the mobile
/// contract only consumes `publicBaseUrl`.
#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ParserView {
    pub id: String,
    pub kind: ParserKind,
    pub name: String,
    pub public_base_url: String,
    pub enabled: bool,
    /// Unix epoch milliseconds.
    pub created_at: i64,
    /// Unix epoch milliseconds.
    pub updated_at: i64,
    pub status: ParserStatus,
}

impl ParserView {
    /// Build the public view from a persisted record + cached status.
    pub fn from_record(record: &ParserRecord, status: ParserStatus) -> Self {
        Self {
            id: record.id.clone(),
            kind: record.kind,
            name: record.name.clone(),
            public_base_url: record.public_base_url.clone(),
            enabled: record.enabled,
            created_at: record.created_at,
            updated_at: record.updated_at,
            status,
        }
    }
}

/// Admin create payload (`POST /v1/billing/admin/parsers`).
#[derive(Debug, Clone, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct NewParser {
    pub id: String,
    pub kind: ParserKind,
    pub name: String,
    pub internal_base_url: String,
    pub public_base_url: String,
    #[serde(default = "default_true")]
    pub enabled: bool,
}

/// Admin update payload (`PATCH /v1/billing/admin/parsers/{id}`): only the
/// provided fields change. An empty patch is a no-op (validated at the
/// handler).
#[derive(Debug, Clone, Default, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct ParserPatch {
    #[serde(default)]
    pub name: Option<String>,
    #[serde(default)]
    pub internal_base_url: Option<String>,
    #[serde(default)]
    pub public_base_url: Option<String>,
    #[serde(default)]
    pub enabled: Option<bool>,
}

fn default_true() -> bool {
    true
}

/// Current wall-clock time in Unix epoch milliseconds.
pub fn now_ms() -> i64 {
    std::time::SystemTime::now()
        .duration_since(std::time::UNIX_EPOCH)
        .map(|d| i64::try_from(d.as_millis()).unwrap_or(i64::MAX))
        .unwrap_or(0)
}

/// Seed configuration read from env at boot (design §5.2 senior decision Q3:
/// first-boot seed so a fresh deploy serves a non-empty registry without
/// manual admin registration). Internal URLs default to the compose service
/// DNS names (builder's call, design §6); public URLs MUST come from env
/// because they depend on the proxy topology.
#[derive(Debug, Clone, Default)]
pub struct SeedConfig {
    pub ulov_public: Option<String>,
    pub jackett_public: Option<String>,
    pub ulov_internal: String,
    pub jackett_internal: String,
}

/// Seed rows for the two parsers the design knows about, for every parser
/// whose PUBLIC base URL is present in env. Returns entries in fixed order
/// (ulov, jackett). Pure function — testable without env mutation.
pub fn seed_records(seed: &SeedConfig) -> Vec<NewParser> {
    let mut out = Vec::new();
    if let Some(public) = seed
        .ulov_public
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        out.push(NewParser {
            id: "ulov".to_string(),
            kind: ParserKind::Ulov,
            name: "Ulov".to_string(),
            internal_base_url: seed.ulov_internal.clone(),
            public_base_url: public.to_string(),
            enabled: true,
        });
    }
    if let Some(public) = seed
        .jackett_public
        .as_deref()
        .map(str::trim)
        .filter(|s| !s.is_empty())
    {
        out.push(NewParser {
            id: "jackett".to_string(),
            kind: ParserKind::Jackett,
            name: "Jackett".to_string(),
            internal_base_url: seed.jackett_internal.clone(),
            public_base_url: public.to_string(),
            enabled: true,
        });
    }
    out
}

/// First-boot seed (design §5.2 senior decision Q3): when the registry is
/// EMPTY and seed env is present, insert the ulov + jackett entries. Runtime
/// logic, not static SQL (builder's call — documented). Runs AFTER migrations.
///
/// `count` is the current registry size; `insert` persists one entry. Any
/// insert failure is logged (with the parser id only — no secrets) and the
/// service keeps booting: the admin endpoints can register parsers manually.
pub async fn seed_if_empty<S: crate::store::ParserStore>(
    store: &S,
    seed: &SeedConfig,
) -> Result<(), String> {
    let count = store.count_parsers().await.map_err(|e| e.to_string())?;
    if count > 0 {
        return Ok(());
    }
    let records = seed_records(seed);
    if records.is_empty() {
        warn!(
            "registry empty; no seed env (ULOV_PUBLIC_BASE_URL / JACKETT_PUBLIC_BASE_URL) — registry stays empty"
        );
        return Ok(());
    }
    for record in records {
        match store.insert_parser(&record).await {
            Ok(_) => info!(parser_id = %record.id, "parser registry seeded from env"),
            Err(e) => warn!(parser_id = %record.id, error = %e, "seed insert failed"),
        }
    }
    Ok(())
}

/// Constant-time check of the supplied admin key against the configured one
/// (design §5.2 admin guard; 08-Security: constant-time compare). When no
/// key is configured, the check FAILS (admin endpoints reject while unset).
pub fn admin_key_matches(configured: Option<&str>, supplied: Option<&str>) -> bool {
    match (
        configured.and_then(|s| non_empty(s)),
        supplied.and_then(|s| non_empty(s)),
    ) {
        (Some(expected), Some(got)) => expected.as_bytes().ct_eq(got.as_bytes()).into(),
        _ => false,
    }
}

fn non_empty(s: &str) -> Option<&str> {
    if s.is_empty() { None } else { Some(s) }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seed_records_full_env() {
        let seed = SeedConfig {
            ulov_public: Some("http://proxy.example/v1/parsers/ulov".to_string()),
            jackett_public: Some("http://proxy.example/v1/parsers/jackett".to_string()),
            ulov_internal: "http://ulov:9117".to_string(),
            jackett_internal: "http://jackett:9117".to_string(),
        };
        let records = seed_records(&seed);
        assert_eq!(records.len(), 2);
        assert_eq!(records[0].id, "ulov");
        assert_eq!(records[0].kind, ParserKind::Ulov);
        assert_eq!(records[0].internal_base_url, "http://ulov:9117");
        assert_eq!(records[1].id, "jackett");
        assert_eq!(records[1].kind, ParserKind::Jackett);
        assert!(records.iter().all(|r| r.enabled));
    }

    #[test]
    fn seed_records_partial_env() {
        let seed = SeedConfig {
            ulov_public: Some("http://proxy.example/v1/parsers/ulov".to_string()),
            jackett_public: None,
            ulov_internal: "http://ulov:9117".to_string(),
            jackett_internal: "http://jackett:9117".to_string(),
        };
        let records = seed_records(&seed);
        assert_eq!(records.len(), 1);
        assert_eq!(records[0].id, "ulov");
    }

    #[test]
    fn seed_records_blank_env_is_skipped() {
        let seed = SeedConfig {
            ulov_public: Some("   ".to_string()),
            jackett_public: Some(String::new()),
            ulov_internal: "http://ulov:9117".to_string(),
            jackett_internal: "http://jackett:9117".to_string(),
        };
        assert!(seed_records(&seed).is_empty());
    }

    #[test]
    fn admin_key_matches_constant_time() {
        assert!(admin_key_matches(Some("secret"), Some("secret")));
        assert!(!admin_key_matches(Some("secret"), Some("Secret")));
        assert!(!admin_key_matches(Some("secret"), Some("secrt")));
        assert!(!admin_key_matches(Some("secret"), None));
        assert!(!admin_key_matches(Some("secret"), Some("")));
        // Unconfigured key: admin endpoints must reject.
        assert!(!admin_key_matches(None, Some("secret")));
        assert!(!admin_key_matches(None, None));
        assert!(!admin_key_matches(Some(""), Some("secret")));
    }
}
