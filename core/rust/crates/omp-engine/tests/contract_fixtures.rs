//! Cross-language contract tests (serde side).
//!
//! Runs the SHARED fixture set from `contracts/torrent-engine/fixtures/` — the
//! same set the TS/ajv side runs (`contracts/torrent-engine/src/validate.test.ts`).
//! Plan Phase 2 (R0) exit criterion: "cross-language contract tests green in CI
//! (ajv + cargo test on the common fixture set)".
//!
//! Semantics mirror the TS side: a valid fixture must parse AND validate against
//! its named model; an invalid fixture must be rejected by EVERY model parser.

use std::fs;
use std::path::PathBuf;

use omp_engine::models::{
    AddTorrentRequest, EngineCapabilities, EngineError, EngineEvent, EngineHealth,
    EngineManagerConfig, EngineStatus, TorrentStatus, Validate,
};

type Parse = fn(serde_json::Value) -> Result<(), String>;

fn fixtures_dir() -> PathBuf {
    // core/rust/crates/omp-engine -> repository root is four levels up.
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("..")
        .join("..")
        .join("..")
        .join("..")
        .join("contracts")
        .join("torrent-engine")
        .join("fixtures")
}

fn load(dir: &str, name: &str) -> serde_json::Value {
    let path = fixtures_dir().join(dir).join(name);
    let raw =
        fs::read_to_string(&path).unwrap_or_else(|e| panic!("reading {}: {e}", path.display()));
    serde_json::from_str(&raw).unwrap_or_else(|e| panic!("{}: invalid JSON: {e}", path.display()))
}

fn fixture_names(dir: &str) -> Vec<String> {
    let mut names: Vec<String> = fs::read_dir(fixtures_dir().join(dir))
        .unwrap_or_else(|e| panic!("listing fixtures/{dir}: {e}"))
        .filter_map(|entry| {
            let entry = entry.expect("readable fixture entry");
            let name = entry.file_name().to_string_lossy().into_owned();
            name.ends_with(".json").then_some(name)
        })
        .collect();
    names.sort();
    names
}

// One parser per model: deserialize + validate (the TS validators combine the
// same two steps into one result).

fn parse_add_torrent_request(v: serde_json::Value) -> Result<(), String> {
    let req: AddTorrentRequest = serde_json::from_value(v).map_err(|e| e.to_string())?;
    req.validate()
}

fn parse_torrent_status(v: serde_json::Value) -> Result<(), String> {
    let status: TorrentStatus = serde_json::from_value(v).map_err(|e| e.to_string())?;
    status.validate()
}

fn parse_engine_error(v: serde_json::Value) -> Result<(), String> {
    let err: EngineError = serde_json::from_value(v).map_err(|e| e.to_string())?;
    err.validate()
}

fn parse_engine_event(v: serde_json::Value) -> Result<(), String> {
    let event: EngineEvent = serde_json::from_value(v).map_err(|e| e.to_string())?;
    event.validate()
}

fn parse_engine_status(v: serde_json::Value) -> Result<(), String> {
    let status: EngineStatus = serde_json::from_value(v).map_err(|e| e.to_string())?;
    status.validate()
}

fn parse_engine_manager_config(v: serde_json::Value) -> Result<(), String> {
    let config: EngineManagerConfig = serde_json::from_value(v).map_err(|e| e.to_string())?;
    config.validate()
}

fn parse_engine_capabilities(v: serde_json::Value) -> Result<(), String> {
    let caps: EngineCapabilities = serde_json::from_value(v).map_err(|e| e.to_string())?;
    caps.validate()
}

fn parse_engine_health(v: serde_json::Value) -> Result<(), String> {
    let health: EngineHealth = serde_json::from_value(v).map_err(|e| e.to_string())?;
    health.validate()
}

fn all_parsers() -> Vec<(&'static str, Parse)> {
    vec![
        ("AddTorrentRequest", parse_add_torrent_request),
        ("TorrentStatus", parse_torrent_status),
        ("EngineError", parse_engine_error),
        ("EngineEvent", parse_engine_event),
        ("EngineStatus", parse_engine_status),
        ("EngineManagerConfig", parse_engine_manager_config),
        ("EngineCapabilities", parse_engine_capabilities),
        ("EngineHealth", parse_engine_health),
    ]
}

/// Fixture file name -> the model it must be valid against (mirrors the TS
/// test's byModel map; adding a fixture without updating this map fails the
/// test by design).
fn named_model(name: &str) -> &'static str {
    match name {
        "add-torrent-request.json" => "AddTorrentRequest",
        "torrent-status.json" => "TorrentStatus",
        "engine-error.json" => "EngineError",
        "engine-event-torrent-added.json" => "EngineEvent",
        "engine-status.json" => "EngineStatus",
        "engine-manager-config.json" => "EngineManagerConfig",
        "engine-capabilities.json" => "EngineCapabilities",
        "engine-health.json" => "EngineHealth",
        other => panic!("unknown valid fixture: {other}"),
    }
}

#[test]
fn valid_fixtures_parse_and_validate() {
    for name in fixture_names("valid") {
        let value = load("valid", &name);
        let model = named_model(&name);
        let (_, parser) = all_parsers()
            .into_iter()
            .find(|(m, _)| *m == model)
            .expect("parser registered for the named model");
        parser(value.clone())
            .unwrap_or_else(|e| panic!("fixture {name} must be valid for {model}: {e}"));
    }
}

#[test]
fn invalid_fixtures_are_rejected_by_every_model() {
    for name in fixture_names("invalid") {
        let value = load("invalid", &name);
        for (model, parser) in all_parsers() {
            assert!(
                parser(value.clone()).is_err(),
                "fixture {name} must be rejected, but {model} accepted it"
            );
        }
    }
}
