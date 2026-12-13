//! The UniFFI surface: the `RustEngine` object.
//!
//! Sync-first contract (ADR-025 decision 6 / ADR-026 decision 2): every
//! method is a plain synchronous call; no async, no callbacks, no events in
//! the minimal contract. The object holds a `Box<dyn EngineBackend>`; the
//! default backend is selected by the `librqbit` cargo feature (off by
//! default): feature on — `LibrqbitBackend`, the librqbit adapter (plan
//! Phase 5, task 8); feature off — the in-memory `StubEngine`. The UniFFI
//! surface (this object's signature, the records, the errors) is identical
//! in both configurations, pinned by the ADR-026 bindings checksum-guard.
//!
//! Method names carry the `get_` prefix on the two status accessors so the
//! generated Kotlin API reads naturally (`getTorrentStatus`,
//! `getEngineStatus`) and cannot collide with record field accessors.

use std::sync::Arc;

use crate::engine::EngineBackend;
#[cfg(not(feature = "librqbit"))]
use crate::engine::StubEngine;
use crate::error::FfiError;
#[cfg(feature = "librqbit")]
use crate::librqbit_backend::LibrqbitBackend;
use crate::types::{AddTorrentRequest, EngineConfig, EngineStatus, TorrentStatus};

/// UniFFI object exposing the torrent-engine contract to foreign languages.
#[derive(uniffi::Object)]
pub struct RustEngine {
    backend: Box<dyn EngineBackend>,
}

#[cfg(feature = "librqbit")]
#[uniffi::export]
impl RustEngine {
    /// Creates the engine wired to the default backend, which the
    /// `librqbit` cargo feature selects (off by default): feature on —
    /// `LibrqbitBackend`, the librqbit adapter (plan Phase 5, task 8);
    /// feature off — the in-memory `StubEngine`. The UniFFI surface (this
    /// signature, records, errors) is identical in both configurations
    /// (ADR-026; bindings checksum-guard).
    #[uniffi::constructor]
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            backend: Box::new(LibrqbitBackend::default()),
        })
    }
}

#[cfg(not(feature = "librqbit"))]
#[uniffi::export]
impl RustEngine {
    /// Creates the engine wired to the default backend, which the
    /// `librqbit` cargo feature selects (off by default): feature on —
    /// `LibrqbitBackend`, the librqbit adapter (plan Phase 5, task 8);
    /// feature off — the in-memory `StubEngine`. The UniFFI surface (this
    /// signature, records, errors) is identical in both configurations
    /// (ADR-026; bindings checksum-guard).
    #[uniffi::constructor]
    pub fn new() -> Arc<Self> {
        Arc::new(Self {
            backend: Box::new(StubEngine::new()),
        })
    }
}

#[uniffi::export]
impl RustEngine {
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
