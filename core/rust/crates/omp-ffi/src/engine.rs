//! `EngineBackend` trait and the in-memory `StubEngine` implementation.
//!
//! The trait is the seam for the real engine: the librqbit adapter lands in
//! plan Phase 5 behind the same interface (ADR-026; the FFI surface must not
//! change when the backend is swapped). Sync-first (ADR-025 decision 6 /
//! ADR-026 decision 2): every method is a plain synchronous call.
//!
//! `StubEngine` exists so the FFI contour is testable and the generated
//! bindings exercisable before librqbit integration. It keeps torrents in
//! memory only — nothing is persisted, no network happens. Its rules are
//! pinned by `tests/stub_engine.rs` (plan Task 2):
//! - `initialize`: empty dirs -> `InvalidInput`; success -> `Initializing`;
//!   re-initialize resets the state;
//! - `start`: without `initialize` -> `InvalidInput`; already `Ready` ->
//!   `InvalidInput`; otherwise -> `Ready`;
//! - `stop`: not `Ready` -> `EngineStopped`; otherwise -> `Stopped` (the
//!   config is kept, so `start` can run again);
//! - torrent operations outside `Ready` -> `EngineStopped`;
//! - `add_torrent`: contract validation (`to_contract`) -> `InvalidInput`;
//!   duplicate info-hash -> `InvalidInput`; omitted hash -> deterministic
//!   `format!("{:040x}", counter)` placeholder, skipping identities already
//!   occupied by explicit adds; new torrents start `Queued` with zero
//!   progress/rates/sizes and no files.

use std::sync::{Mutex, MutexGuard};

use crate::error::FfiError;
use crate::types::{
    AddTorrentRequest, EngineConfig, EngineState, EngineStatus, TorrentState, TorrentStatus,
};

/// Synchronous engine operations exposed over FFI.
///
/// Object-safe by design (`&self` methods only) so the UniFFI object can hold
/// a `Box<dyn EngineBackend>`. Implementations must be `Send + Sync`: the
/// TurboModule may call them from several JVM threads (the internal locking
/// is the implementation's responsibility).
pub trait EngineBackend: Send + Sync {
    /// Validates and stores the configuration; moves the engine to
    /// `Initializing`.
    fn initialize(&self, config: EngineConfig) -> Result<(), FfiError>;

    /// Starts the engine (`Initializing`/`Stopped` -> `Ready`). The engine
    /// must have been [`initialize`](EngineBackend::initialize)d at least
    /// once: a freshly created engine reports `Stopped`, but `start` fails
    /// with `InvalidInput` until the first `initialize`.
    fn start(&self) -> Result<(), FfiError>;

    /// Stops the engine (`Ready` -> `Stopped`); the configuration is kept.
    fn stop(&self) -> Result<(), FfiError>;

    /// Adds a torrent; returns its info-hash (the request's own hash when
    /// given; otherwise a deterministic placeholder that skips identities
    /// already occupied by explicit adds).
    fn add_torrent(&self, request: AddTorrentRequest) -> Result<String, FfiError>;

    /// Lists all torrents (empty when none added).
    fn list_torrents(&self) -> Result<Vec<TorrentStatus>, FfiError>;

    /// Returns the status snapshot of one torrent by info-hash.
    fn torrent_status(&self, info_hash: &str) -> Result<TorrentStatus, FfiError>;

    /// Returns the engine status snapshot (never fails).
    fn engine_status(&self) -> EngineStatus;
}

/// Internal mutable state of [`StubEngine`].
struct StubState {
    initialized: bool,
    state: EngineState,
    config: Option<EngineConfig>,
    torrents: Vec<TorrentStatus>,
    /// Counter for deterministic generated info-hashes.
    counter: u64,
}

impl StubState {
    fn new() -> Self {
        Self {
            initialized: false,
            state: EngineState::Stopped,
            config: None,
            torrents: Vec::new(),
            counter: 0,
        }
    }
}

/// In-memory [`EngineBackend`] for tests and pre-librqbit development
/// (plan Phase 4; the real adapter is Phase 5).
pub struct StubEngine {
    inner: Mutex<StubState>,
}

impl Default for StubEngine {
    fn default() -> Self {
        Self::new()
    }
}

impl StubEngine {
    /// Creates an empty, not-initialized engine.
    #[must_use]
    pub fn new() -> Self {
        Self {
            inner: Mutex::new(StubState::new()),
        }
    }

    fn lock(&self) -> MutexGuard<'_, StubState> {
        // No method panics while holding the lock (all failures are `Err`),
        // so poisoning cannot happen in practice.
        self.inner.lock().expect("StubEngine mutex poisoned")
    }
}

impl EngineBackend for StubEngine {
    fn initialize(&self, config: EngineConfig) -> Result<(), FfiError> {
        if config.data_dir.is_empty() || config.downloads_dir.is_empty() {
            return Err(FfiError::InvalidInput(
                "data_dir and downloads_dir must not be empty".to_string(),
            ));
        }
        let mut state = self.lock();
        state.initialized = true;
        state.state = EngineState::Initializing;
        state.config = Some(config);
        Ok(())
    }

    fn start(&self) -> Result<(), FfiError> {
        let mut state = self.lock();
        if !state.initialized {
            return Err(FfiError::InvalidInput("engine not initialized".to_string()));
        }
        if state.state == EngineState::Ready {
            return Err(FfiError::InvalidInput("engine already started".to_string()));
        }
        state.state = EngineState::Ready;
        Ok(())
    }

    fn stop(&self) -> Result<(), FfiError> {
        let mut state = self.lock();
        if state.state != EngineState::Ready {
            return Err(FfiError::EngineStopped("engine is not running".to_string()));
        }
        state.state = EngineState::Stopped;
        Ok(())
    }

    fn add_torrent(&self, request: AddTorrentRequest) -> Result<String, FfiError> {
        // Validate through the shared contract `Validate` before touching
        // engine state (validation failure -> InvalidInput).
        let contract = request.to_contract()?;

        let mut state = self.lock();
        if state.state != EngineState::Ready {
            return Err(FfiError::EngineStopped("engine is not running".to_string()));
        }

        let info_hash = match request.info_hash {
            Some(hash) => hash,
            None => {
                // Deterministic placeholder, skipping identities already
                // occupied by explicit adds: otherwise an explicit add of
                // the first generated hash would make every subsequent
                // generated add fail as a "duplicate" the caller never
                // caused (CodeRabbit PR #25, thread 10).
                loop {
                    let hash = format!("{:040x}", state.counter);
                    state.counter += 1;
                    if !state.torrents.iter().any(|t| t.info_hash == hash) {
                        break hash;
                    }
                }
            }
        };

        if state.torrents.iter().any(|t| t.info_hash == info_hash) {
            return Err(FfiError::InvalidInput("torrent already exists".to_string()));
        }

        state.torrents.push(TorrentStatus {
            info_hash: info_hash.clone(),
            name: contract.name,
            progress: 0.0,
            state: TorrentState::Queued,
            download_rate_bps: 0,
            upload_rate_bps: 0,
            total_size_bytes: 0,
            progress_bytes: 0,
            files: Vec::new(),
        });

        Ok(info_hash)
    }

    fn list_torrents(&self) -> Result<Vec<TorrentStatus>, FfiError> {
        let state = self.lock();
        if state.state != EngineState::Ready {
            return Err(FfiError::EngineStopped("engine is not running".to_string()));
        }
        Ok(state.torrents.clone())
    }

    fn torrent_status(&self, info_hash: &str) -> Result<TorrentStatus, FfiError> {
        let state = self.lock();
        if state.state != EngineState::Ready {
            return Err(FfiError::EngineStopped("engine is not running".to_string()));
        }
        state
            .torrents
            .iter()
            .find(|t| t.info_hash == info_hash)
            .cloned()
            .ok_or_else(|| FfiError::NotFound(format!("torrent not found: {info_hash}")))
    }

    fn engine_status(&self) -> EngineStatus {
        let state = self.lock();
        EngineStatus {
            state: state.state,
            message: None,
        }
    }
}
