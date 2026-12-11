//! Serde mirror of `contracts/torrent-engine/schemas/torrent-engine.schema.json`.
//!
//! Rules mirrored from the schema:
//! - `rename_all = "camelCase"` for object fields (TS-side format; the serde
//!   snake_case <-> camelCase mapping is the Phase 2 decision of the plan);
//! - `deny_unknown_fields` for `additionalProperties: false`;
//! - Rust enums for the schema string enums;
//! - patterns serde cannot express (`infoHash`, `EngineId`) are checked by the
//!   hand-written [`Validate::validate`] implementations below.

use serde::{Deserialize, Serialize};

/// Validation failure (joined messages), mirroring the ajv error list on the
/// TS side.
pub type ValidationError = String;

pub trait Validate {
    fn validate(&self) -> Result<(), ValidationError>;
}

/// Mirrors the schema pattern `^[0-9a-fA-F]{40}$` (infoHash).
fn is_hex40(value: &str) -> bool {
    value.len() == 40 && value.chars().all(|c| c.is_ascii_hexdigit())
}

/// Mirrors the schema pattern `^[a-z0-9]+(-[a-z0-9]+)*$` (EngineId).
fn is_engine_id(value: &str) -> bool {
    !value.is_empty()
        && !value.starts_with('-')
        && !value.ends_with('-')
        && !value.contains("--")
        && value
            .chars()
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || c == '-')
}

fn is_unit_interval(value: f64) -> bool {
    value.is_finite() && (0.0..=1.0).contains(&value)
}

fn non_empty(value: &str) -> bool {
    !value.is_empty()
}

fn join_errors(errors: Vec<ValidationError>) -> ValidationError {
    errors.join("; ")
}

/// Deserializes a value that must be PRESENT but may be `null`.
///
/// A plain `Option<T>` maps both *missing* and *null* to `None` (serde fills a
/// missing `Option` field via `MissingFieldDeserializer`, which yields `None`
/// exactly like an explicit `null`), deviating from the schema: required +
/// nullable fields (e.g. `EngineStatus.message`) must reject a MISSING field
/// while accepting `null` — the TS/ajv side does exactly that.
///
/// This helper uses `deserialize_any` with a custom visitor:
/// - missing field -> serde errors (`MissingFieldDeserializer` rejects
///   `deserialize_any`);
/// - explicit `null` -> [`serde::de::Visitor::visit_unit`] -> `None`;
/// - a string -> `Some(value)`.
fn required_nullable_string<'de, D>(deserializer: D) -> Result<Option<String>, D::Error>
where
    D: serde::Deserializer<'de>,
{
    use serde::de::{Error, Visitor};

    struct NullOrString;

    impl<'de> Visitor<'de> for NullOrString {
        type Value = Option<String>;

        fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
            formatter.write_str("a string or null")
        }

        fn visit_unit<E: Error>(self) -> Result<Self::Value, E> {
            Ok(None)
        }

        fn visit_str<E: Error>(self, v: &str) -> Result<Self::Value, E> {
            Ok(Some(v.to_owned()))
        }

        fn visit_string<E: Error>(self, v: String) -> Result<Self::Value, E> {
            Ok(Some(v))
        }
    }

    deserializer.deserialize_any(NullOrString)
}

// ---------------------------------------------------------------------------
// AddTorrentRequest
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AddTorrentOptions {
    pub seed_ratio: f64,
    pub sequential: bool,
    pub initial_seeding: bool,
}

impl Validate for AddTorrentOptions {
    fn validate(&self) -> Result<(), ValidationError> {
        let mut errors = Vec::new();
        if !self.seed_ratio.is_finite() || self.seed_ratio < 0.0 {
            errors.push("seedRatio must be a finite number >= 0".to_string());
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(join_errors(errors))
        }
    }
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct AddTorrentRequest {
    #[serde(default, skip_serializing_if = "Option::is_none")]
    pub info_hash: Option<String>,
    pub uri: String,
    pub name: String,
    pub save_path: String,
    pub options: AddTorrentOptions,
}

impl Validate for AddTorrentRequest {
    fn validate(&self) -> Result<(), ValidationError> {
        let mut errors = Vec::new();
        if !non_empty(&self.uri) {
            errors.push("uri must not be empty".to_string());
        }
        if !non_empty(&self.name) {
            errors.push("name must not be empty".to_string());
        }
        if !non_empty(&self.save_path) {
            errors.push("savePath must not be empty".to_string());
        }
        if let Some(hash) = &self.info_hash
            && !is_hex40(hash)
        {
            errors.push("infoHash must be 40 hex characters".to_string());
        }
        if let Err(e) = self.options.validate() {
            errors.push(format!("options.{e}"));
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(join_errors(errors))
        }
    }
}

// ---------------------------------------------------------------------------
// TorrentStatus
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TorrentFile {
    pub index: u32,
    pub path: String,
    pub size_bytes: u64,
    pub progress: f64,
}

impl Validate for TorrentFile {
    fn validate(&self) -> Result<(), ValidationError> {
        let mut errors = Vec::new();
        if !non_empty(&self.path) {
            errors.push("path must not be empty".to_string());
        }
        if !is_unit_interval(self.progress) {
            errors.push("progress must be within 0..=1".to_string());
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(join_errors(errors))
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum TorrentState {
    Queued,
    Metadata,
    Downloading,
    Seeding,
    Paused,
    Checking,
    Error,
    Removed,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct TorrentStatus {
    pub info_hash: String,
    pub name: String,
    pub progress: f64,
    pub state: TorrentState,
    pub download_rate_bps: u64,
    pub upload_rate_bps: u64,
    pub total_size_bytes: u64,
    pub progress_bytes: u64,
    pub files: Vec<TorrentFile>,
}

impl Validate for TorrentStatus {
    fn validate(&self) -> Result<(), ValidationError> {
        let mut errors = Vec::new();
        if !is_hex40(&self.info_hash) {
            errors.push("infoHash must be 40 hex characters".to_string());
        }
        if !non_empty(&self.name) {
            errors.push("name must not be empty".to_string());
        }
        if !is_unit_interval(self.progress) {
            errors.push("progress must be within 0..=1".to_string());
        }
        for (i, file) in self.files.iter().enumerate() {
            if let Err(e) = file.validate() {
                errors.push(format!("files[{i}].{e}"));
            }
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(join_errors(errors))
        }
    }
}

// ---------------------------------------------------------------------------
// EngineError
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum EngineErrorCode {
    NotFound,
    InvalidInput,
    IoError,
    NetworkError,
    EngineStopped,
    Unknown,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct EngineError {
    pub code: EngineErrorCode,
    pub retryable: bool,
    pub message: String,
}

impl Validate for EngineError {
    fn validate(&self) -> Result<(), ValidationError> {
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// EngineEvent (discriminated union on "type")
// ---------------------------------------------------------------------------

/// Note: `deny_unknown_fields` does not apply to internally tagged enums; the
/// schema's per-branch `additionalProperties: false` is therefore enforced only
/// for the discriminated variants' required fields here. Fixture tests cover
/// the unknown-discriminator case.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case")]
pub enum EngineEvent {
    #[serde(rename_all = "camelCase")]
    TorrentAdded {
        info_hash: String,
        name: String,
    },
    #[serde(rename_all = "camelCase")]
    TorrentCompleted {
        info_hash: String,
        name: String,
    },
    #[serde(rename_all = "camelCase")]
    TorrentProgress {
        info_hash: String,
        progress: f64,
        download_rate_bps: u64,
    },
    EngineStopped,
}

impl Validate for EngineEvent {
    fn validate(&self) -> Result<(), ValidationError> {
        match self {
            Self::TorrentAdded { info_hash, name } | Self::TorrentCompleted { info_hash, name } => {
                let mut errors = Vec::new();
                if !is_hex40(info_hash) {
                    errors.push("infoHash must be 40 hex characters".to_string());
                }
                if !non_empty(name) {
                    errors.push("name must not be empty".to_string());
                }
                if errors.is_empty() {
                    Ok(())
                } else {
                    Err(join_errors(errors))
                }
            }
            Self::TorrentProgress {
                info_hash,
                progress,
                ..
            } => {
                let mut errors = Vec::new();
                if !is_hex40(info_hash) {
                    errors.push("infoHash must be 40 hex characters".to_string());
                }
                if !is_unit_interval(*progress) {
                    errors.push("progress must be within 0..=1".to_string());
                }
                if errors.is_empty() {
                    Ok(())
                } else {
                    Err(join_errors(errors))
                }
            }
            Self::EngineStopped => Ok(()),
        }
    }
}

// ---------------------------------------------------------------------------
// EngineStatus
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EngineState {
    Stopped,
    Initializing,
    Ready,
    Error,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct EngineStatus {
    pub state: EngineState,
    /// Schema requires the field; `null` is a valid value.
    pub message: Option<String>,
}

/// Manual `Deserialize`: the schema REQUIRES `message` to be present
/// (nullable). See [`required_nullable_string`] for the missing-vs-null handling.
impl<'de> Deserialize<'de> for EngineStatus {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields)]
        struct Wire {
            state: EngineState,
            #[serde(deserialize_with = "required_nullable_string")]
            message: Option<String>,
        }
        let wire = Wire::deserialize(deserializer)?;
        Ok(Self {
            state: wire.state,
            message: wire.message,
        })
    }
}

impl Validate for EngineStatus {
    fn validate(&self) -> Result<(), ValidationError> {
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Engine Manager (TOR-005, plan Phase 1)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
pub enum EngineKind {
    #[serde(rename = "network-torrserver")]
    NetworkTorrserver,
    #[serde(rename = "rust-local")]
    RustLocal,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct EngineCapabilities {
    pub kind: EngineKind,
    pub can_add_torrent: bool,
    pub can_remove: bool,
    pub can_pause_resume: bool,
    pub can_stream: bool,
    pub can_seed: bool,
    pub requires_network: bool,
    /// 0 means unlimited (schema minimum 0; u32 covers it).
    pub max_concurrent_torrents: u32,
}

impl Validate for EngineCapabilities {
    fn validate(&self) -> Result<(), ValidationError> {
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum EngineHealthStatus {
    Healthy,
    Degraded,
    Unavailable,
}

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineHealth {
    pub engine_id: String,
    pub status: EngineHealthStatus,
    /// Schema requires the field; `null` is a valid value. See the
    /// `EngineStatus` manual `Deserialize` for the missing-vs-null handling.
    pub message: Option<String>,
}

impl<'de> Deserialize<'de> for EngineHealth {
    fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
    where
        D: serde::Deserializer<'de>,
    {
        #[derive(Deserialize)]
        #[serde(deny_unknown_fields, rename_all = "camelCase")]
        struct Wire {
            engine_id: String,
            status: EngineHealthStatus,
            #[serde(deserialize_with = "required_nullable_string")]
            message: Option<String>,
        }
        let wire = Wire::deserialize(deserializer)?;
        Ok(Self {
            engine_id: wire.engine_id,
            status: wire.status,
            message: wire.message,
        })
    }
}

impl Validate for EngineHealth {
    fn validate(&self) -> Result<(), ValidationError> {
        if is_engine_id(&self.engine_id) {
            Ok(())
        } else {
            Err("engineId must match ^[a-z0-9]+(-[a-z0-9]+)*$".to_string())
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "kebab-case")]
pub enum EngineFallbackPolicy {
    PreferNetwork,
    PreferLocal,
    NetworkOnly,
    LocalOnly,
}

#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(deny_unknown_fields, rename_all = "camelCase")]
pub struct EngineManagerConfig {
    pub preferred_engine: String,
    pub fallback_engine: String,
    pub fallback_policy: EngineFallbackPolicy,
}

impl Validate for EngineManagerConfig {
    fn validate(&self) -> Result<(), ValidationError> {
        let mut errors = Vec::new();
        if !is_engine_id(&self.preferred_engine) {
            errors.push("preferredEngine must match ^[a-z0-9]+(-[a-z0-9]+)*$".to_string());
        }
        if !is_engine_id(&self.fallback_engine) {
            errors.push("fallbackEngine must match ^[a-z0-9]+(-[a-z0-9]+)*$".to_string());
        }
        if errors.is_empty() {
            Ok(())
        } else {
            Err(join_errors(errors))
        }
    }
}
