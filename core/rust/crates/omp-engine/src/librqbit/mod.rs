//! librqbit adapter (plan Phase 5): bridges librqbit's runtime types and the
//! TorrentEngine contract.
//!
//! Modules: [`error`] (the adapter-internal `EngineFailure`), [`state_map`]
//! (librqbit stats/details -> contract `TorrentStatus`), [`events`] (contract
//! `EngineEvent` derivation from consecutive snapshot pairs), [`registry`]
//! (info-hash -> librqbit torrent-id mapping) and [`engine`] (the
//! `LibrqbitEngine` lifecycle: initialize/start/stop, status and the
//! ready-guard for torrent operations). The FFI mapping (task 7, omp-ffi
//! side) builds on these.

pub mod engine;
pub mod error;
pub mod events;
pub mod registry;
pub mod state_map;

pub use engine::{LibrqbitEngine, LibrqbitEngineConfig, RunningSession};
