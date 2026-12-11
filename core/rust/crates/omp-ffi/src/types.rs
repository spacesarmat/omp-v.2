//! FFI mirror types: 1:1 copies of the contract models
//! (`contracts/torrent-engine` via `omp_engine::models`) expressed as
//! `uniffi::Record` / `uniffi::Enum`.
//!
//! Why mirrors instead of re-exporting `omp_engine` types: `omp-engine` must
//! stay free of the UniFFI dependency (license/dependency separation,
//! ADR-025 decision 1; plan Global Constraints). The mirror is verified by
//! conversions in both directions:
//! - input (`AddTorrentRequest::to_contract`): converts + validates through
//!   the shared `Validate` impl; validation failure becomes
//!   [`FfiError::InvalidInput`];
//! - output (`From<omp_engine::models::X>`): copies every field.
//!
//! Naming: Rust snake_case fields are rendered camelCase by the generated
//! Kotlin bindings (UniFFI convention), matching the contract's wire format.
//! Enum variants keep their PascalCase names on the Kotlin side; mapping to
//! the contract's lowercase wire strings is the RN-side (TurboModule/JS)
//! concern, not the FFI surface's.
//!
//! Numeric trap: `u64` fields (rates, sizes) cross the boundary as Kotlin
//! `kotlin.ULong` (verified in the generated bindings, uniffi 0.33.0), but
//! React Native's JS bridge loses precision above 2^53. This is documented
//! in the R1 doc (plan Task 7); tests cannot catch it.

use crate::error::FfiError;
use omp_engine::models::Validate;

/// Engine configuration.
///
/// FFI-only type: the contract schema has no engine-config model (it is a
/// deployment concern). Fields are validated by the backend
/// (`EngineBackend::initialize`), not here.
#[derive(uniffi::Record, Debug, Clone, PartialEq, Eq)]
pub struct EngineConfig {
    /// Directory for engine state/metadata (must not be empty).
    pub data_dir: String,
    /// Directory for downloaded content (must not be empty).
    pub downloads_dir: String,
}

/// Per-torrent options (mirror of `omp_engine::models::AddTorrentOptions`).
#[derive(uniffi::Record, Debug, Clone, PartialEq)]
pub struct AddTorrentOptions {
    /// Seed ratio target (finite, >= 0; validated on conversion).
    pub seed_ratio: f64,
    /// Download files sequentially.
    pub sequential: bool,
    /// Start seeding immediately after completion.
    pub initial_seeding: bool,
}

impl AddTorrentOptions {
    /// Converts to the contract model (no validation here; the parent
    /// [`AddTorrentRequest::to_contract`] validates the whole request).
    pub fn to_contract(&self) -> omp_engine::models::AddTorrentOptions {
        omp_engine::models::AddTorrentOptions {
            seed_ratio: self.seed_ratio,
            sequential: self.sequential,
            initial_seeding: self.initial_seeding,
        }
    }
}

/// Add-torrent request (mirror of `omp_engine::models::AddTorrentRequest`).
#[derive(uniffi::Record, Debug, Clone, PartialEq)]
pub struct AddTorrentRequest {
    /// Optional info-hash (40 hex chars when present; validated on conversion).
    pub info_hash: Option<String>,
    /// Magnet URI or .torrent file location (non-empty; validated).
    pub uri: String,
    /// Display name (non-empty; validated).
    pub name: String,
    /// Target directory (non-empty; validated).
    pub save_path: String,
    /// Per-torrent options.
    pub options: AddTorrentOptions,
}

impl AddTorrentRequest {
    /// Converts to the contract model and validates it (shared
    /// `omp_engine::models::Validate`). The first validation failure is
    /// reported as [`FfiError::InvalidInput`].
    pub fn to_contract(&self) -> Result<omp_engine::models::AddTorrentRequest, FfiError> {
        let contract = omp_engine::models::AddTorrentRequest {
            info_hash: self.info_hash.clone(),
            uri: self.uri.clone(),
            name: self.name.clone(),
            save_path: self.save_path.clone(),
            options: self.options.to_contract(),
        };
        contract.validate().map_err(FfiError::InvalidInput)?;
        Ok(contract)
    }
}

/// One file inside a torrent (mirror of `omp_engine::models::TorrentFile`).
#[derive(uniffi::Record, Debug, Clone, PartialEq)]
pub struct TorrentFile {
    /// File index within the torrent.
    pub index: u32,
    /// File path relative to the save path.
    pub path: String,
    /// Total file size in bytes (see the u64/JS precision note above).
    pub size_bytes: u64,
    /// Download progress within 0..=1.
    pub progress: f64,
}

impl From<omp_engine::models::TorrentFile> for TorrentFile {
    fn from(f: omp_engine::models::TorrentFile) -> Self {
        Self {
            index: f.index,
            path: f.path,
            size_bytes: f.size_bytes,
            progress: f.progress,
        }
    }
}

/// Torrent lifecycle state (mirror of `omp_engine::models::TorrentState`;
/// contract wire strings are the lowercase forms).
#[derive(uniffi::Enum, Debug, Clone, Copy, PartialEq, Eq)]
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

impl From<omp_engine::models::TorrentState> for TorrentState {
    fn from(s: omp_engine::models::TorrentState) -> Self {
        match s {
            omp_engine::models::TorrentState::Queued => Self::Queued,
            omp_engine::models::TorrentState::Metadata => Self::Metadata,
            omp_engine::models::TorrentState::Downloading => Self::Downloading,
            omp_engine::models::TorrentState::Seeding => Self::Seeding,
            omp_engine::models::TorrentState::Paused => Self::Paused,
            omp_engine::models::TorrentState::Checking => Self::Checking,
            omp_engine::models::TorrentState::Error => Self::Error,
            omp_engine::models::TorrentState::Removed => Self::Removed,
        }
    }
}

/// Torrent status snapshot (mirror of `omp_engine::models::TorrentStatus`).
#[derive(uniffi::Record, Debug, Clone, PartialEq)]
pub struct TorrentStatus {
    /// 40-hex info-hash identifying the torrent.
    pub info_hash: String,
    /// Display name.
    pub name: String,
    /// Overall progress within 0..=1.
    pub progress: f64,
    /// Lifecycle state.
    pub state: TorrentState,
    /// Current download rate in bytes per second (u64; see the JS note above).
    pub download_rate_bps: u64,
    /// Current upload rate in bytes per second (u64; see the JS note above).
    pub upload_rate_bps: u64,
    /// Total size in bytes (u64; see the JS note above).
    pub total_size_bytes: u64,
    /// Downloaded bytes so far (u64; see the JS note above).
    pub progress_bytes: u64,
    /// Per-file statuses.
    pub files: Vec<TorrentFile>,
}

impl From<omp_engine::models::TorrentStatus> for TorrentStatus {
    fn from(s: omp_engine::models::TorrentStatus) -> Self {
        Self {
            info_hash: s.info_hash,
            name: s.name,
            progress: s.progress,
            state: s.state.into(),
            download_rate_bps: s.download_rate_bps,
            upload_rate_bps: s.upload_rate_bps,
            total_size_bytes: s.total_size_bytes,
            progress_bytes: s.progress_bytes,
            files: s.files.into_iter().map(Into::into).collect(),
        }
    }
}

/// Engine lifecycle state (mirror of `omp_engine::models::EngineState`).
#[derive(uniffi::Enum, Debug, Clone, Copy, PartialEq, Eq)]
pub enum EngineState {
    Stopped,
    Initializing,
    Ready,
    Error,
}

impl From<omp_engine::models::EngineState> for EngineState {
    fn from(s: omp_engine::models::EngineState) -> Self {
        match s {
            omp_engine::models::EngineState::Stopped => Self::Stopped,
            omp_engine::models::EngineState::Initializing => Self::Initializing,
            omp_engine::models::EngineState::Ready => Self::Ready,
            omp_engine::models::EngineState::Error => Self::Error,
        }
    }
}

/// Engine status snapshot (mirror of `omp_engine::models::EngineStatus`).
#[derive(uniffi::Record, Debug, Clone, PartialEq)]
pub struct EngineStatus {
    /// Lifecycle state.
    pub state: EngineState,
    /// Optional human-readable message (contract: required field, nullable).
    pub message: Option<String>,
}

impl From<omp_engine::models::EngineStatus> for EngineStatus {
    fn from(s: omp_engine::models::EngineStatus) -> Self {
        Self {
            state: s.state.into(),
            message: s.message,
        }
    }
}
