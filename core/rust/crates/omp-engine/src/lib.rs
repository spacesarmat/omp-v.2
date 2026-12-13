//! omp-engine: serde mirror of the `TorrentEngine` contract.
//!
//! Source of truth: `contracts/torrent-engine/schemas/torrent-engine.schema.json`
//! (Schema-first, ADR-011 D2). The structs in [`models`] mirror the schema 1:1
//! (camelCase JSON, `deny_unknown_fields` for `additionalProperties: false`,
//! enums for the schema enums) and are guarded by the shared fixture contract
//! tests in `tests/contract_fixtures.rs`, which run the SAME fixture set as the
//! TS/ajv side (`contracts/torrent-engine/src/validate.test.ts`).
//!
//! Drift detection: a schema change must update the schema, the TS codegen, the
//! fixtures, and these structs together — the fixture tests fail otherwise.
//! Schema patterns that serde cannot express (`infoHash` 40-hex, `EngineId`)
//! are enforced by hand-written checks in `models::validate` (no extra
//! dependency; license position: ADR-025 decision 5).

pub mod models;

#[cfg(feature = "librqbit")]
pub mod librqbit;
