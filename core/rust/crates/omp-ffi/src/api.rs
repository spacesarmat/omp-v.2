//! The UniFFI surface: the `RustEngine` object.
//!
//! Sync-first contract (ADR-025 decision 6 / ADR-026 decision 2): every
//! method is a plain synchronous call; no async, no callbacks, no events in
//! the minimal contract. The object holds a `Box<dyn EngineBackend>`; today
//! that is the in-memory [`StubEngine`], and the librqbit adapter swaps in
//! behind the same trait in plan Phase 5 without touching this surface.
//!
//! Method names carry the `get_` prefix on the two status accessors so the
//! generated Kotlin API reads naturally (`getTorrentStatus`,
//! `getEngineStatus`) and cannot collide with record field accessors.

use std::sync::Arc;

use crate::engine::{EngineBackend, StubEngine};
use crate::error::FfiError;
use crate::types::{AddTorrentRequest, EngineConfig, EngineStatus, TorrentStatus};

/// UniFFI object exposing the torrent-engine contract to foreign languages.
#[derive(uniffi::Object)]
pub struct RustEngine {
    backend: Box<dyn EngineBackend>,
}

#[uniffi::export]
impl RustEngine {
    /// Creates the engine wired to the default backend (the in-memory
    /// [`StubEngine`] until the librqbit adapter lands in plan Phase 5).
    #[uniffi::constructor]
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            backend: Box::new(StubEngine::new()),
        })
    }

    /// Validates and stores the configuration; moves the engine to
    /// `Initializing`.
    pub fn initialize(&self, config: EngineConfig) -> Result<(), FfiError> {
        self.backend.initialize(config)
    }

    /// Starts the engine (`Initializing`/`Stopped` -> `Ready`). Requires a
    /// prior `initialize`: a fresh engine reports `Stopped`, but `start`
    /// fails with `InvalidInput` until the first `initialize`.
    pub fn start(&self) -> Result<(), FfiError> {
        self.backend.start()
    }

    /// Stops the engine (`Ready` -> `Stopped`).
    pub fn stop(&self) -> Result<(), FfiError> {
        self.backend.stop()
    }

    /// Adds a torrent; returns its info-hash (the request's own hash when
    /// given; otherwise a deterministic placeholder that skips identities
    /// already occupied by explicit adds).
    pub fn add_torrent(&self, request: AddTorrentRequest) -> Result<String, FfiError> {
        self.backend.add_torrent(request)
    }

    /// Lists all torrents.
    pub fn list_torrents(&self) -> Result<Vec<TorrentStatus>, FfiError> {
        self.backend.list_torrents()
    }

    /// Returns the status snapshot of one torrent by info-hash.
    pub fn get_torrent_status(&self, info_hash: String) -> Result<TorrentStatus, FfiError> {
        self.backend.torrent_status(&info_hash)
    }

    /// Returns the engine status snapshot (never fails).
    pub fn get_engine_status(&self) -> EngineStatus {
        self.backend.engine_status()
    }
}
