//! librqbit adapter (plan Phase 5): bridges librqbit's runtime types and the
//! TorrentEngine contract.
//!
//! Task 2 scope: [`state_map`] (librqbit stats/details -> contract
//! `TorrentStatus`) and [`error`] (the adapter-internal `EngineFailure`).
//! The session runtime (task 5) and the FFI mapping (task 7, omp-ffi side)
//! build on these.

pub mod error;
pub mod events;
pub mod registry;
pub mod state_map;
