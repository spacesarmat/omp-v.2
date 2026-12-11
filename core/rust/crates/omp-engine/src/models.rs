//! Serde mirror of `contracts/torrent-engine/schemas/torrent-engine.schema.json`.
//!
//! Rules mirrored from the schema:
//! - `rename_all = "camelCase"` for object fields (TS-side format; the serde
//!   snake_case <-> camelCase mapping is the Phase 2 decision of the plan);
//! - the exact property set of every model (`additionalProperties: false` +
//!   `required` lists) enforced at deserialization;
//! - Rust enums for the schema string enums;
//! - patterns serde cannot express (`infoHash`, `EngineId`) are checked by the
//!   hand-written [`Validate::validate`] implementations below.
//!
//! Deserialization is hand-written (map-only) instead of derived, because the
//! derived struct impls deviate from the schema in three ways (CodeRabbit PR
//! #23 round 1):
//! 1. they also accept sequence-shaped input (positional fields), while every
//!    schema model is `type: object`;
//! 2. a plain `Option<T>` field cannot distinguish an omitted field from an
//!    explicit `null` (the schema distinguishes them: optional fields may be
//!    omitted, and when present `infoHash` must be a string);
//! 3. u64/u32 fields reject the integral-float spelling (`1.0`) of JSON
//!    Schema `type: integer`, while the TS/ajv side accepts it.
//!
//! The [`contract_struct`] macro generates the map-only impls uniformly.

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

// ---------------------------------------------------------------------------
// Integer parse types (JSON Schema `type: integer`)
// ---------------------------------------------------------------------------

/// Accepts both integer (`1`) and integral-float (`1.0`) spellings — the
/// schema treats both as integers and the TS/ajv side accepts both — while
/// rejecting fractional, negative and out-of-range values.
struct IntegralU64(u64);

/// Like [`IntegralU64`], bounded by `u32::MAX` (schema `maximum` where the
/// contract declares u32 fields, e.g. `maxConcurrentTorrents`, `index`).
struct IntegralU32(u32);

macro_rules! integral_deserialize {
    ($newtype:ident, $int:ty, $expecting:literal) => {
        impl<'de> Deserialize<'de> for $newtype {
            fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
            where
                D: serde::Deserializer<'de>,
            {
                struct IntegralVisitor;

                impl<'de> serde::de::Visitor<'de> for IntegralVisitor {
                    type Value = $newtype;

                    fn expecting(&self, formatter: &mut std::fmt::Formatter) -> std::fmt::Result {
                        formatter.write_str($expecting)
                    }

                    fn visit_u64<E>(self, v: u64) -> Result<Self::Value, E>
                    where
                        E: serde::de::Error,
                    {
                        <$int>::try_from(v)
                            .map($newtype)
                            .map_err(|_| E::custom("integer out of range"))
                    }

                    fn visit_i64<E>(self, v: i64) -> Result<Self::Value, E>
                    where
                        E: serde::de::Error,
                    {
                        <$int>::try_from(v)
                            .map($newtype)
                            .map_err(|_| E::custom("integer must not be negative or out of range"))
                    }

                    fn visit_f64<E>(self, v: f64) -> Result<Self::Value, E>
                    where
                        E: serde::de::Error,
                    {
                        if !v.is_finite() || v.fract() != 0.0 {
                            return Err(E::custom(
                                "expected an integer (fractional numbers rejected)",
                            ));
                        }
                        // v is a finite integral f64; convert through i128 to
                        // keep the range check exact on both platforms.
                        let as_i128 = v as i128;
                        if (as_i128 as f64) != v {
                            return Err(E::custom("integer out of range"));
                        }
                        <$int>::try_from(as_i128)
                            .map($newtype)
                            .map_err(|_| E::custom("integer out of range"))
                    }
                }

                deserializer.deserialize_any(IntegralVisitor)
            }
        }
    };
}

integral_deserialize!(IntegralU64, u64, "an integer within the u64 range");
integral_deserialize!(IntegralU32, u32, "an integer within the u32 range");

/// `deserialize_with` helper for derived-enum fields: parses a `u64` through
/// [`IntegralU64`], accepting the integer and integral-float spellings of
/// JSON Schema `type: integer` (CodeRabbit PR #23 round 3: the internally
/// tagged `EngineEvent::TorrentProgress` variant buffered its `u64` field,
/// where the derived parser rejected `1.0`).
pub fn deserialize_integral_u64<'de, D>(deserializer: D) -> Result<u64, D::Error>
where
    D: serde::Deserializer<'de>,
{
    IntegralU64::deserialize(deserializer).map(|v| v.0)
}

// ---------------------------------------------------------------------------
// Contract-object deserialization (map-only, exact property set)
// ---------------------------------------------------------------------------

/// Emits the struct-field value for one parsed field, per the declared shape:
/// - `required`: the field must be present (missing -> error);
/// - `optional`: the field may be omitted (`Option<$parse>` passes through);
///   when present it must deserialize as `$parse` (an explicit `null` is
///   rejected, matching the schema's string-typed optional `infoHash`);
/// - `int64`/`int32`: like `required`, parsed through [`IntegralU64`] /
///   [`IntegralU32`] and projected to the plain integer.
macro_rules! contract_field_out {
    ($opt:expr, $wire:literal, required) => {
        $opt.ok_or_else(|| serde::de::Error::missing_field($wire))?
    };
    ($opt:expr, $wire:literal, optional) => {
        $opt
    };
    ($opt:expr, $wire:literal, int64) => {
        $opt.ok_or_else(|| serde::de::Error::missing_field($wire))?
            .0
    };
    ($opt:expr, $wire:literal, int32) => {
        $opt.ok_or_else(|| serde::de::Error::missing_field($wire))?
            .0
    };
}

/// Generates a schema-faithful `Deserialize` for a `type: object` model:
/// - map-shaped input only (sequence-shaped input is rejected);
/// - the exact property set: unknown fields rejected (mirrors
///   `additionalProperties: false`), duplicates rejected, `required` fields
///   missing-rejected;
/// - per-field parse type and shape declared in the invocation.
///
/// Field spec: `$field: $parse => $wire : $shape`, where `$parse` is the type
/// the wire value deserializes through (for required-nullable fields such as
/// `message`, write `Option<String>` and shape `required`: an explicit `null`
/// then parses to `None` while an omitted field still errors).
macro_rules! contract_struct {
    (
        $name:ident {
            $($field:ident : $parse:ty => $wire:literal : $shape:ident),+ $(,)?
        }
    ) => {
        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
            where
                D: serde::Deserializer<'de>,
            {
                struct ContractObject;

                impl<'de> serde::de::Visitor<'de> for ContractObject {
                    type Value = $name;

                    fn expecting(
                        &self,
                        formatter: &mut std::fmt::Formatter,
                    ) -> std::fmt::Result {
                        formatter.write_str(
                            "an object with the contract's property set (schema type: object)",
                        )
                    }

                    fn visit_map<M>(self, mut map: M) -> Result<Self::Value, M::Error>
                    where
                        M: serde::de::MapAccess<'de>,
                    {
                        use serde::de::{Error, MapAccess};

                        $(
                            let mut $field: Option<$parse> = None;
                        )+

                        while let Some(key) = map.next_key::<String>()? {
                            match key.as_str() {
                                $(
                                    $wire => {
                                        if $field.is_some() {
                                            return Err(Error::duplicate_field($wire));
                                        }
                                        $field = Some(MapAccess::next_value(&mut map)?);
                                    }
                                )+
                                _ => {
                                    return Err(Error::unknown_field(
                                        &key,
                                        &[$($wire),+],
                                    ));
                                }
                            }
                        }

                        Ok($name {
                            $(
                                $field: contract_field_out!($field, $wire, $shape)
                            ),+
                        })
                    }
                }

                deserializer.deserialize_map(ContractObject)
            }
        }
    };
}

// ---------------------------------------------------------------------------
// String enum deserialization (schema `type: string`)
// ---------------------------------------------------------------------------

/// Generates a string-only `Deserialize` for a schema string enum. The
/// derived impls for unit-only enums also accept the externally-tagged
/// object form `{"variant": null}` (verified on serde 1.0.230), which the
/// schema's `type: string` forbids (CodeRabbit PR #23 round 2). The manual
/// visitor implements only [`serde::de::Visitor::visit_str`], so every
/// non-string input is rejected by the deserializer itself.
macro_rules! string_enum {
    ($name:ident { $($wire:literal => $variant:ident),+ $(,)? }) => {
        impl<'de> Deserialize<'de> for $name {
            fn deserialize<D>(deserializer: D) -> Result<Self, D::Error>
            where
                D: serde::Deserializer<'de>,
            {
                struct StringEnumVisitor;

                impl<'de> serde::de::Visitor<'de> for StringEnumVisitor {
                    type Value = $name;

                    fn expecting(
                        &self,
                        formatter: &mut std::fmt::Formatter,
                    ) -> std::fmt::Result {
                        formatter.write_str(
                            "a contract string enum (schema type: string)",
                        )
                    }

                    fn visit_str<E>(self, v: &str) -> Result<Self::Value, E>
                    where
                        E: serde::de::Error,
                    {
                        match v {
                            $($wire => Ok($name::$variant),)+
                            _ => Err(E::unknown_variant(v, &[$($wire),+])),
                        }
                    }
                }

                deserializer.deserialize_str(StringEnumVisitor)
            }
        }
    };
}

// ---------------------------------------------------------------------------
// AddTorrentRequest
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddTorrentOptions {
    pub seed_ratio: f64,
    pub sequential: bool,
    pub initial_seeding: bool,
}

contract_struct!(AddTorrentOptions {
    seed_ratio: f64 => "seedRatio": required,
    sequential: bool => "sequential": required,
    initial_seeding: bool => "initialSeeding": required,
});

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

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AddTorrentRequest {
    #[serde(skip_serializing_if = "Option::is_none")]
    pub info_hash: Option<String>,
    pub uri: String,
    pub name: String,
    pub save_path: String,
    pub options: AddTorrentOptions,
}

contract_struct!(AddTorrentRequest {
    info_hash: String => "infoHash": optional,
    uri: String => "uri": required,
    name: String => "name": required,
    save_path: String => "savePath": required,
    options: AddTorrentOptions => "options": required,
});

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

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct TorrentFile {
    pub index: u32,
    pub path: String,
    pub size_bytes: u64,
    pub progress: f64,
}

contract_struct!(TorrentFile {
    index: IntegralU32 => "index": int32,
    path: String => "path": required,
    size_bytes: IntegralU64 => "sizeBytes": int64,
    progress: f64 => "progress": required,
});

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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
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

string_enum!(TorrentState {
    "queued" => Queued,
    "metadata" => Metadata,
    "downloading" => Downloading,
    "seeding" => Seeding,
    "paused" => Paused,
    "checking" => Checking,
    "error" => Error,
    "removed" => Removed,
});

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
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

contract_struct!(TorrentStatus {
    info_hash: String => "infoHash": required,
    name: String => "name": required,
    progress: f64 => "progress": required,
    state: TorrentState => "state": required,
    download_rate_bps: IntegralU64 => "downloadRateBps": int64,
    upload_rate_bps: IntegralU64 => "uploadRateBps": int64,
    total_size_bytes: IntegralU64 => "totalSizeBytes": int64,
    progress_bytes: IntegralU64 => "progressBytes": int64,
    files: Vec<TorrentFile> => "files": required,
});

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

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum EngineErrorCode {
    NotFound,
    InvalidInput,
    IoError,
    NetworkError,
    EngineStopped,
    Unknown,
}

string_enum!(EngineErrorCode {
    "not_found" => NotFound,
    "invalid_input" => InvalidInput,
    "io_error" => IoError,
    "network_error" => NetworkError,
    "engine_stopped" => EngineStopped,
    "unknown" => Unknown,
});

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct EngineError {
    pub code: EngineErrorCode,
    pub retryable: bool,
    pub message: String,
}

contract_struct!(EngineError {
    code: EngineErrorCode => "code": required,
    retryable: bool => "retryable": required,
    message: String => "message": required,
});

impl Validate for EngineError {
    fn validate(&self) -> Result<(), ValidationError> {
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// EngineEvent (discriminated union on "type")
// ---------------------------------------------------------------------------

/// Internally tagged union. `deny_unknown_fields` at the enum level reaches
/// the struct variants (verified against the locked serde 1.0.230); the
/// previously unit-shaped `EngineStopped` is a zero-field struct variant for
/// the same reason (a unit variant would silently discard extra fields,
/// violating the schema branch's `additionalProperties: false`). The wire
/// format is unchanged: `{"type": "engine-stopped"}`.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
#[serde(tag = "type", rename_all = "kebab-case", deny_unknown_fields)]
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
        #[serde(deserialize_with = "deserialize_integral_u64")]
        download_rate_bps: u64,
    },
    EngineStopped {},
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
            Self::EngineStopped {} => Ok(()),
        }
    }
}

// ---------------------------------------------------------------------------
// EngineStatus
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EngineState {
    Stopped,
    Initializing,
    Ready,
    Error,
}

string_enum!(EngineState {
    "stopped" => Stopped,
    "initializing" => Initializing,
    "ready" => Ready,
    "error" => Error,
});

#[derive(Debug, Clone, PartialEq, Serialize)]
pub struct EngineStatus {
    pub state: EngineState,
    /// Schema requires the field; `null` is a valid value. The `required`
    /// shape with parse type `Option<String>` keeps that distinction: an
    /// explicit `null` parses to `None`, an omitted field errors.
    pub message: Option<String>,
}

contract_struct!(EngineStatus {
    state: EngineState => "state": required,
    message: Option<String> => "message": required,
});

impl Validate for EngineStatus {
    fn validate(&self) -> Result<(), ValidationError> {
        Ok(())
    }
}

// ---------------------------------------------------------------------------
// Engine Manager (TOR-005, plan Phase 1)
// ---------------------------------------------------------------------------

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
pub enum EngineKind {
    #[serde(rename = "network-torrserver")]
    NetworkTorrserver,
    #[serde(rename = "rust-local")]
    RustLocal,
}

string_enum!(EngineKind {
    "network-torrserver" => NetworkTorrserver,
    "rust-local" => RustLocal,
});

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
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

contract_struct!(EngineCapabilities {
    kind: EngineKind => "kind": required,
    can_add_torrent: bool => "canAddTorrent": required,
    can_remove: bool => "canRemove": required,
    can_pause_resume: bool => "canPauseResume": required,
    can_stream: bool => "canStream": required,
    can_seed: bool => "canSeed": required,
    requires_network: bool => "requiresNetwork": required,
    max_concurrent_torrents: IntegralU32 => "maxConcurrentTorrents": int32,
});

impl Validate for EngineCapabilities {
    fn validate(&self) -> Result<(), ValidationError> {
        Ok(())
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum EngineHealthStatus {
    Healthy,
    Degraded,
    Unavailable,
}

string_enum!(EngineHealthStatus {
    "healthy" => Healthy,
    "degraded" => Degraded,
    "unavailable" => Unavailable,
});

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineHealth {
    pub engine_id: String,
    pub status: EngineHealthStatus,
    /// Schema requires the field; `null` is a valid value (see [`EngineStatus`]).
    pub message: Option<String>,
}

contract_struct!(EngineHealth {
    engine_id: String => "engineId": required,
    status: EngineHealthStatus => "status": required,
    message: Option<String> => "message": required,
});

impl Validate for EngineHealth {
    fn validate(&self) -> Result<(), ValidationError> {
        if is_engine_id(&self.engine_id) {
            Ok(())
        } else {
            Err("engineId must match ^[a-z0-9]+(-[a-z0-9]+)*$".to_string())
        }
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize)]
#[serde(rename_all = "kebab-case")]
pub enum EngineFallbackPolicy {
    PreferNetwork,
    PreferLocal,
    NetworkOnly,
    LocalOnly,
}

string_enum!(EngineFallbackPolicy {
    "prefer-network" => PreferNetwork,
    "prefer-local" => PreferLocal,
    "network-only" => NetworkOnly,
    "local-only" => LocalOnly,
});

#[derive(Debug, Clone, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EngineManagerConfig {
    pub preferred_engine: String,
    pub fallback_engine: String,
    pub fallback_policy: EngineFallbackPolicy,
}

contract_struct!(EngineManagerConfig {
    preferred_engine: String => "preferredEngine": required,
    fallback_engine: String => "fallbackEngine": required,
    fallback_policy: EngineFallbackPolicy => "fallbackPolicy": required,
});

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
