//! omp-ffi: the OMP Rust FFI contour (UniFFI proc-macros, sync-first).
//!
//! Source of truth for the mirrored types: `contracts/torrent-engine/schemas/
//! torrent-engine.schema.json` via `omp_engine::models` (Schema-first,
//! ADR-011 D2). The FFI contour follows ADR-026: UniFFI 0.33.0 proc-macros
//! generate the bindings; a hand-written TurboModule wrapper (Kotlin/JNA) sits
//! on top because generated bindings are not TurboModules (R-1). Sync-first
//! FFI (ADR-025 decision 6 / ADR-026 decision 2): no async/callback surface in
//! the minimal contract. See `docs/superpowers/plans/2026-12-11-rust-ffi-phase4.md`.
//!
//! This crate depends on `omp-engine` (contract models) but never re-exports
//! UniFFI types from it, keeping `omp-engine` free of the UniFFI dependency
//! (license/dependency separation, ADR-025 decision 1).

pub mod api;
pub mod engine;
pub mod error;
pub mod types;

#[cfg(feature = "librqbit")]
pub mod librqbit_backend;

// UniFFI scaffolding (generates `UniFfiTag` and the FFI machinery the derives
// reference). Pulled forward from plan Task 3: every `uniffi::Record`/`Enum`/
// `Error` derive in Tasks 1-2 needs the tag to compile. Exported functions and
// objects land in Task 3 (`src/api.rs`).
uniffi::setup_scaffolding!();
