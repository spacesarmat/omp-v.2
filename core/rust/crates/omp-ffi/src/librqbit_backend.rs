//! `LibrqbitBackend`: the thin FFI wrapper around the librqbit adapter
//! (plan Phase 5, task 7).
//!
//! Design: the owner's variant (b) decision (Engine Manager lives in the
//! TypeScript layer; Rust gets a clean librqbit adapter without
//! manager-logic); the thin wrapper described at
//! `docs/superpowers/specs/2026-12-11-rust-local-adapter-design.md:90`:
//! a wrapper in `omp-ffi` implementing [`EngineBackend`] through the
//! existing conversions (`AddTorrentRequest::to_contract` / the
//! `From<contract>` impls), behind the same `librqbit` cargo feature
//! (off by default; passthrough to `omp-engine/librqbit`).
//!
//! Sync-first (ADR-025 decision 6 / ADR-026 decision 2): every method is a
//! plain synchronous call; the librqbit futures are driven by
//! [`LibrqbitEngine`]'s internal tokio runtime. The FFI surface does not
//! change when the backend is swapped (ADR-026).
//!
//! The wrapper adds no logic of its own: `initialize` delegates to
//! [`LibrqbitEngine::initialize`], which carries the StubEngine-parity
//! validation (empty dirs -> `InvalidInput`); the lifecycle and
//! ready-guard rules are pinned by the omp-engine tests. Contract options
//! (`seedRatio` / `sequential` / `initialSeeding`) and the `name` mapping
//! deviations (D-2/D-3) have no per-torrent analogue in librqbit 9.1.0 -
//! they are documented at the engine layer
//! ([`LibrqbitEngine::add_torrent`] docs), not here.

use crate::engine::EngineBackend;
use crate::error::FfiError;
use crate::types::{AddTorrentRequest, EngineConfig, EngineStatus, TorrentStatus};
use omp_engine::librqbit::error::EngineFailure;
use omp_engine::librqbit::{LibrqbitEngine, LibrqbitEngineConfig};
use omp_engine::models::EngineErrorCode;

/// The librqbit-backed [`EngineBackend`] (plan Phase 5, task 7).
///
/// Thin wrapper: all state and rules live in [`LibrqbitEngine`]; the
/// composition root (`api.rs`, task 8) constructs it via [`Default`]
/// (derived: delegates to `LibrqbitEngine::default()`).
#[derive(Default)]
pub struct LibrqbitBackend(LibrqbitEngine);

impl EngineBackend for LibrqbitBackend {
    /// Validates and stores the configuration via
    /// [`LibrqbitEngine::initialize`] (empty dirs -> `InvalidInput`,
    /// StubEngine-parity message; `create_dir_all` errors -> `IoError`).
    /// No session is created here (D-1 deviation, engine layer).
    fn initialize(&self, config: EngineConfig) -> Result<(), FfiError> {
        // FFI EngineConfig -> engine config; the engine carries the
        // StubEngine-parity validation (empty dirs -> InvalidInput) and
        // the create_dir_all side effects - no check is duplicated here.
        self.0
            .initialize(LibrqbitEngineConfig {
                data_dir: config.data_dir,
                downloads_dir: config.downloads_dir,
            })
            .map_err(ffi_error)
    }

    /// Starts the engine (creates the librqbit session; `Initializing`/
    /// `Stopped` -> `Ready`); never initialized or already `Ready` ->
    /// `InvalidInput` (engine-layer rules).
    fn start(&self) -> Result<(), FfiError> {
        self.0.start().map_err(ffi_error)
    }

    /// Stops the engine (`Ready` -> `Stopped`); the configuration is kept,
    /// so `start` can run again; not `Ready` -> `EngineStopped`.
    fn stop(&self) -> Result<(), FfiError> {
        self.0.stop().map_err(ffi_error)
    }

    /// Converts through the shared contract validation (`to_contract` ->
    /// `InvalidInput` on failure), then adds via
    /// [`LibrqbitEngine::add_torrent`]; returns the real info-hash.
    fn add_torrent(&self, request: AddTorrentRequest) -> Result<String, FfiError> {
        // Contract validation first (shared `Validate`; failure ->
        // InvalidInput), then the engine add (real info-hash; deviations
        // D-2/D-3 documented at the engine layer).
        let contract = request.to_contract()?;
        self.0.add_torrent(&contract).map_err(ffi_error)
    }

    /// Lists every torrent as FFI statuses (contract -> FFI `From`
    /// conversions); outside `Ready` -> `EngineStopped`.
    fn list_torrents(&self) -> Result<Vec<TorrentStatus>, FfiError> {
        self.0
            .list_torrents()
            .map_err(ffi_error)
            .map(|statuses| statuses.into_iter().map(Into::into).collect())
    }

    /// Status snapshot of one torrent by info-hash; unknown hash ->
    /// `NotFound`; outside `Ready` -> `EngineStopped`.
    fn torrent_status(&self, info_hash: &str) -> Result<TorrentStatus, FfiError> {
        self.0
            .torrent_status(info_hash)
            .map_err(ffi_error)
            .map(Into::into)
    }

    /// Engine status snapshot (never fails; contract -> FFI conversion).
    fn engine_status(&self) -> EngineStatus {
        self.0.engine_status().into()
    }
}

/// Maps an adapter-internal [`EngineFailure`] onto the FFI [`FfiError`].
///
/// Full match over all six [`EngineErrorCode`] variants (no wildcard): a
/// new contract code must fail to compile here instead of silently mapping
/// to `Unknown`. The message is carried over verbatim.
fn ffi_error(e: EngineFailure) -> FfiError {
    match e.code {
        EngineErrorCode::NotFound => FfiError::NotFound(e.message),
        EngineErrorCode::InvalidInput => FfiError::InvalidInput(e.message),
        EngineErrorCode::IoError => FfiError::IoError(e.message),
        EngineErrorCode::NetworkError => FfiError::NetworkError(e.message),
        EngineErrorCode::EngineStopped => FfiError::EngineStopped(e.message),
        EngineErrorCode::Unknown => FfiError::Unknown(e.message),
    }
}

#[cfg(test)]
mod tests {
    use std::path::PathBuf;
    use std::sync::atomic::{AtomicUsize, Ordering};

    use super::{LibrqbitBackend, ffi_error};
    use crate::engine::EngineBackend;
    use crate::error::FfiError;
    use crate::types::{AddTorrentOptions, AddTorrentRequest, EngineConfig, EngineState};
    use omp_engine::librqbit::error::EngineFailure;
    use omp_engine::models::EngineErrorCode;

    /// Per-test unique temp dirs (same pattern as the omp-engine librqbit
    /// engine tests: `std::env::temp_dir()` + unique suffix, no new
    /// dependencies; removed on drop, best effort).
    struct TempDirs {
        base: PathBuf,
    }

    static NEXT_ID: AtomicUsize = AtomicUsize::new(0);

    impl TempDirs {
        fn new(tag: &str) -> Self {
            let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
            let base = std::env::temp_dir()
                .join(format!("omp-ffi-task7-{tag}-{}-{id}", std::process::id()));
            Self { base }
        }

        fn config(&self) -> EngineConfig {
            EngineConfig {
                data_dir: self.base.join("data").to_string_lossy().into_owned(),
                downloads_dir: self.base.join("downloads").to_string_lossy().into_owned(),
            }
        }
    }

    impl Drop for TempDirs {
        fn drop(&mut self) {
            let _ = std::fs::remove_dir_all(&self.base);
        }
    }

    /// A valid add-torrent request (passes the contract `Validate`); the
    /// tests never reach the network with it (the ready-guard fires first).
    fn valid_request() -> AddTorrentRequest {
        AddTorrentRequest {
            info_hash: None,
            uri: "magnet:?xt=urn:btih:0123456789abcdef0123456789abcdef01234567".to_string(),
            name: "task-7".to_string(),
            save_path: "downloads".to_string(),
            options: AddTorrentOptions {
                seed_ratio: 0.0,
                sequential: false,
                initial_seeding: false,
            },
        }
    }

    /// Mapping table (brief line 21): every `EngineErrorCode` -> its
    /// `FfiError` variant, message preserved verbatim.
    #[test]
    fn error_mapping_table_maps_every_code_and_preserves_message() {
        let cases = [
            (
                EngineFailure::not_found("m"),
                FfiError::NotFound("m".to_string()),
            ),
            (
                EngineFailure::invalid_input("m"),
                FfiError::InvalidInput("m".to_string()),
            ),
            (EngineFailure::io("m"), FfiError::IoError("m".to_string())),
            (
                EngineFailure::network("m"),
                FfiError::NetworkError("m".to_string()),
            ),
            (
                EngineFailure::engine_stopped("m"),
                FfiError::EngineStopped("m".to_string()),
            ),
            (
                EngineFailure::unknown("m"),
                FfiError::Unknown("m".to_string()),
            ),
        ];
        for (failure, expected) in cases {
            assert_eq!(ffi_error(failure), expected);
        }
    }

    /// Round-trip: `ffi_error(...).code()` returns the original contract
    /// code for all six variants (full match, no wildcard).
    #[test]
    fn mapped_error_round_trips_to_contract_code() {
        for code in [
            EngineErrorCode::NotFound,
            EngineErrorCode::InvalidInput,
            EngineErrorCode::IoError,
            EngineErrorCode::NetworkError,
            EngineErrorCode::EngineStopped,
            EngineErrorCode::Unknown,
        ] {
            let failure = match code {
                EngineErrorCode::NotFound => EngineFailure::not_found("m"),
                EngineErrorCode::InvalidInput => EngineFailure::invalid_input("m"),
                EngineErrorCode::IoError => EngineFailure::io("m"),
                EngineErrorCode::NetworkError => EngineFailure::network("m"),
                EngineErrorCode::EngineStopped => EngineFailure::engine_stopped("m"),
                EngineErrorCode::Unknown => EngineFailure::unknown("m"),
            };
            assert_eq!(ffi_error(failure).code(), code);
        }
    }

    /// Wrapper: `initialize` with an empty `data_dir` / `downloads_dir` ->
    /// `InvalidInput` (delegated validation, StubEngine-parity message).
    #[test]
    fn initialize_with_empty_dirs_is_invalid_input() {
        let backend = LibrqbitBackend::default();
        let err = backend
            .initialize(EngineConfig {
                data_dir: String::new(),
                downloads_dir: "downloads".to_string(),
            })
            .expect_err("empty data_dir must be rejected");
        assert_eq!(
            err,
            FfiError::InvalidInput("data_dir and downloads_dir must not be empty".to_string()),
            "StubEngine-parity message must survive the mapping"
        );
        assert_eq!(err.code(), EngineErrorCode::InvalidInput);

        let err = backend
            .initialize(EngineConfig {
                data_dir: "data".to_string(),
                downloads_dir: String::new(),
            })
            .expect_err("empty downloads_dir must be rejected");
        assert_eq!(
            err,
            FfiError::InvalidInput("data_dir and downloads_dir must not be empty".to_string())
        );
    }

    /// A fresh wrapper (before `initialize`) reports `Stopped`.
    #[test]
    fn fresh_wrapper_reports_stopped() {
        let backend = LibrqbitBackend::default();
        let status = backend.engine_status();
        assert_eq!(status.state, EngineState::Stopped);
        assert_eq!(status.message, None);
    }

    /// Optional offline-safe extra: `initialize` with valid temp dirs ->
    /// `Ok` + `Initializing` (initialize only does `create_dir_all`; no
    /// session is created - D-1).
    #[test]
    fn initialize_with_valid_dirs_succeeds_and_reports_initializing() {
        let dirs = TempDirs::new("init-ok");
        let backend = LibrqbitBackend::default();
        backend
            .initialize(dirs.config())
            .expect("initialize with valid dirs");
        let status = backend.engine_status();
        assert_eq!(status.state, EngineState::Initializing);
        assert!(status.message.is_none());
        assert!(dirs.base.join("data").is_dir());
        assert!(dirs.base.join("downloads").is_dir());
    }

    /// Optional offline-safe extra: torrent operations before `start` hit
    /// the engine ready-guard -> `EngineStopped` (no network: the guard
    /// fires before any librqbit activity).
    #[test]
    fn torrent_operations_before_start_are_engine_stopped() {
        let backend = LibrqbitBackend::default();
        let err = backend
            .add_torrent(valid_request())
            .expect_err("add before start must fail");
        assert!(matches!(err, FfiError::EngineStopped(_)));

        let err = backend
            .list_torrents()
            .expect_err("list before start must fail");
        assert!(matches!(err, FfiError::EngineStopped(_)));

        let err = backend
            .torrent_status("0123456789abcdef0123456789abcdef01234567")
            .expect_err("status before start must fail");
        assert!(matches!(err, FfiError::EngineStopped(_)));
    }
}
