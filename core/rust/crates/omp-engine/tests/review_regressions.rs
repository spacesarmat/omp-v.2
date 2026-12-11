//! Regression tests for CodeRabbit review findings (PR #23, round 1):
//! - F1: explicit `null` for optional `infoHash` must be rejected (schema:
//!   the field, when present, must be a 40-hex string).
//! - F2: JSON Schema `type: integer` accepts integral-float spelling (`1.0`);
//!   the Rust side must accept it too, while rejecting fractional, negative
//!   and out-of-range values.
//! - F3: schema `type: object` models must reject sequence-shaped input.
//! - F4: internally-tagged event variants must reject unknown fields,
//!   including the unit variant `engine-stopped`.
//!
//! Round 2:
//! - F7: schema string enums must accept only string input; the derived
//!   unit-enum form `{"variant": null}` must be rejected.
//!
//! Round 3:
//! - F9: `EngineEvent::TorrentProgress.downloadRateBps` must accept the
//!   integral-float spelling (schema `type: integer`), like the object
//!   models do through `IntegralU64`.

use omp_engine::models::{
    EngineCapabilities, EngineError, EngineErrorCode, EngineEvent, EngineFallbackPolicy,
    EngineHealth, EngineHealthStatus, EngineKind, EngineManagerConfig, EngineState, EngineStatus,
    TorrentState, TorrentStatus, Validate,
};
use serde_json::json;

fn valid_request() -> serde_json::Value {
    json!({
        "uri": "magnet:?xt=urn:btih:0000000000000000000000000000000000000000",
        "name": "x",
        "savePath": "/tmp",
        "options": { "seedRatio": 1.0, "sequential": false, "initialSeeding": false }
    })
}

fn parse_request(v: serde_json::Value) -> Result<(), String> {
    let req: omp_engine::models::AddTorrentRequest =
        serde_json::from_value(v).map_err(|e| e.to_string())?;
    req.validate()
}

// --- F1: infoHash omission vs null vs valid -------------------------------

#[test]
fn f1_info_hash_omitted_is_valid() {
    assert!(parse_request(valid_request()).is_ok());
}

#[test]
fn f1_info_hash_explicit_null_is_rejected() {
    let mut v = valid_request();
    v["infoHash"] = serde_json::Value::Null;
    assert!(
        parse_request(v).is_err(),
        "explicit null infoHash must be rejected (schema requires a string when present)"
    );
}

#[test]
fn f1_info_hash_valid_string_is_accepted() {
    let mut v = valid_request();
    v["infoHash"] = json!("0123456789abcdef0123456789abcdef01234567");
    assert!(parse_request(v).is_ok());
}

// --- F2: integral-float spelling of integer fields ------------------------

fn valid_status() -> serde_json::Value {
    json!({
        "infoHash": "0123456789abcdef0123456789abcdef01234567",
        "name": "x",
        "progress": 0.5,
        "state": "downloading",
        "downloadRateBps": 100,
        "uploadRateBps": 0,
        "totalSizeBytes": 1000,
        "progressBytes": 500,
        "files": []
    })
}

fn parse_status(v: serde_json::Value) -> Result<(), String> {
    let status: TorrentStatus = serde_json::from_value(v).map_err(|e| e.to_string())?;
    status.validate()
}

#[test]
fn f2_integral_float_spelling_is_accepted() {
    let mut v = valid_status();
    v["downloadRateBps"] = json!(100.0);
    v["uploadRateBps"] = json!(0.0);
    v["totalSizeBytes"] = json!(1000.0);
    v["progressBytes"] = json!(500.0);
    assert!(parse_status(v).is_ok());
}

#[test]
fn f2_fractional_and_negative_and_out_of_range_are_rejected() {
    let mut v = valid_status();
    v["downloadRateBps"] = json!(100.5);
    assert!(
        parse_status(v).is_err(),
        "fractional value must be rejected"
    );

    let mut v = valid_status();
    v["uploadRateBps"] = json!(-1);
    assert!(parse_status(v).is_err(), "negative value must be rejected");

    let mut v = valid_status();
    v["totalSizeBytes"] = json!(1e300);
    assert!(
        parse_status(v).is_err(),
        "out-of-range value must be rejected"
    );
}

#[test]
fn f2_integral_float_u32_and_file_fields() {
    // maxConcurrentTorrents (u32) and TorrentFile fields (u32 index, u64 size).
    let caps: EngineCapabilities = serde_json::from_value(json!({
        "kind": "rust-local",
        "canAddTorrent": true,
        "canRemove": true,
        "canPauseResume": true,
        "canStream": true,
        "canSeed": true,
        "requiresNetwork": false,
        "maxConcurrentTorrents": 5.0
    }))
    .expect("integral float accepted for u32 field");
    assert_eq!(caps.max_concurrent_torrents, 5);

    let status: TorrentStatus = serde_json::from_value(json!({
        "infoHash": "0123456789abcdef0123456789abcdef01234567",
        "name": "x",
        "progress": 0.0,
        "state": "queued",
        "downloadRateBps": 0,
        "uploadRateBps": 0,
        "totalSizeBytes": 0,
        "progressBytes": 0,
        "files": [
            { "index": 0.0, "path": "a", "sizeBytes": 10.0, "progress": 0.0 }
        ]
    }))
    .expect("integral floats accepted for file fields");
    assert_eq!(status.files[0].index, 0);
    assert_eq!(status.files[0].size_bytes, 10);

    // u32 range boundary: above u32::MAX must be rejected for a u32 field.
    let bad: Result<EngineCapabilities, _> = serde_json::from_value(json!({
        "kind": "rust-local",
        "canAddTorrent": true,
        "canRemove": true,
        "canPauseResume": true,
        "canStream": true,
        "canSeed": true,
        "requiresNetwork": false,
        "maxConcurrentTorrents": 4294967296.0
    }));
    assert!(bad.is_err(), "above-u32 value must be rejected");
}

// --- F3: sequence-shaped input rejected for object models -----------------

#[test]
fn f3_array_input_rejected_for_object_models() {
    assert!(serde_json::from_value::<EngineError>(json!(["not_found", true, "x"])).is_err());
    assert!(serde_json::from_value::<EngineStatus>(json!(["ready", null])).is_err());
    assert!(
        serde_json::from_value::<EngineManagerConfig>(json!(["a", "b", "prefer-network"])).is_err()
    );
    assert!(
        serde_json::from_value::<EngineHealth>(json!(["network-torrserver", "healthy", null]))
            .is_err()
    );
    assert!(serde_json::from_value::<TorrentStatus>(json!([])).is_err());
    assert!(serde_json::from_value::<omp_engine::models::AddTorrentRequest>(json!([])).is_err());
    assert!(serde_json::from_value::<EngineCapabilities>(json!([])).is_err());
    assert!(serde_json::from_value::<omp_engine::models::AddTorrentOptions>(json!([])).is_err());
}

#[test]
fn f3_valid_objects_still_accepted() {
    let err: EngineError =
        serde_json::from_value(json!({ "code": "not_found", "retryable": false, "message": "x" }))
            .expect("object input accepted");
    assert_eq!(err.code, omp_engine::models::EngineErrorCode::NotFound);
}

// --- F4: unknown fields in event variants ---------------------------------

#[test]
fn f4_struct_variant_rejects_unknown_field() {
    let bad = json!({
        "type": "torrent-added",
        "infoHash": "0123456789abcdef0123456789abcdef01234567",
        "name": "x",
        "extra": 1
    });
    assert!(
        serde_json::from_value::<EngineEvent>(bad).is_err(),
        "torrent-added with extra field must be rejected (schema: additionalProperties false)"
    );
}

#[test]
fn f4_unit_variant_rejects_unknown_field() {
    let bad = json!({ "type": "engine-stopped", "extra": 1 });
    assert!(
        serde_json::from_value::<EngineEvent>(bad).is_err(),
        "engine-stopped with extra field must be rejected"
    );
}

#[test]
fn f4_valid_events_still_accepted() {
    let ok: serde_json::Value = json!({
        "type": "torrent-progress",
        "infoHash": "0123456789abcdef0123456789abcdef01234567",
        "progress": 0.5,
        "downloadRateBps": 1
    });
    assert!(serde_json::from_value::<EngineEvent>(ok).is_ok());
    assert!(serde_json::from_value::<EngineEvent>(json!({ "type": "engine-stopped" })).is_ok());
    assert!(
        serde_json::from_value::<EngineEvent>(json!({
            "type": "torrent-completed",
            "infoHash": "0123456789abcdef0123456789abcdef01234567",
            "name": "x"
        }))
        .is_ok()
    );
}

// --- F7: string enums accept only string form ------------------------------

#[test]
fn f7_string_enum_object_form_is_rejected() {
    // Schema: enum fields are `type: string`; a single-key map with a null
    // value (serde's externally-tagged unit-variant form) must be rejected.
    let bad = json!({
        "code": { "not_found": null },
        "retryable": false,
        "message": "x"
    });
    assert!(
        serde_json::from_value::<EngineError>(bad).is_err(),
        "object form of a string enum must be rejected"
    );

    let bad_status = json!({
        "infoHash": "0123456789abcdef0123456789abcdef01234567",
        "name": "x",
        "progress": 0.0,
        "state": { "downloading": null },
        "downloadRateBps": 0,
        "uploadRateBps": 0,
        "totalSizeBytes": 0,
        "progressBytes": 0,
        "files": []
    });
    assert!(serde_json::from_value::<TorrentStatus>(bad_status).is_err());

    let bad_engine_status = json!({ "state": { "ready": null }, "message": null });
    assert!(serde_json::from_value::<EngineStatus>(bad_engine_status).is_err());

    let bad_caps = json!({
        "kind": { "rust-local": null },
        "canAddTorrent": true,
        "canRemove": true,
        "canPauseResume": true,
        "canStream": true,
        "canSeed": true,
        "requiresNetwork": false,
        "maxConcurrentTorrents": 0
    });
    assert!(serde_json::from_value::<EngineCapabilities>(bad_caps).is_err());
}

#[test]
fn f7_string_forms_still_accepted() {
    let err: EngineError = serde_json::from_value(json!({
        "code": "not_found",
        "retryable": false,
        "message": "x"
    }))
    .expect("string form accepted");
    assert_eq!(err.code, EngineErrorCode::NotFound);

    let state: TorrentState = serde_json::from_value(json!("downloading")).unwrap();
    assert_eq!(state, TorrentState::Downloading);

    let engine_state: EngineState = serde_json::from_value(json!("ready")).unwrap();
    assert_eq!(engine_state, EngineState::Ready);

    let health: EngineHealthStatus = serde_json::from_value(json!("degraded")).unwrap();
    assert_eq!(health, EngineHealthStatus::Degraded);

    let policy: EngineFallbackPolicy = serde_json::from_value(json!("network-only")).unwrap();
    assert_eq!(policy, EngineFallbackPolicy::NetworkOnly);

    let kind: EngineKind = serde_json::from_value(json!("rust-local")).unwrap();
    assert_eq!(kind, EngineKind::RustLocal);

    // Unknown strings are still rejected.
    assert!(serde_json::from_value::<EngineState>(json!("nope")).is_err());
}

// --- F9: integral-float downloadRateBps in EngineEvent ----------------------

#[test]
fn f9_event_integral_float_download_rate() {
    let ok: serde_json::Value = json!({
        "type": "torrent-progress",
        "infoHash": "0123456789abcdef0123456789abcdef01234567",
        "progress": 0.5,
        "downloadRateBps": 1.0
    });
    let ev: EngineEvent =
        serde_json::from_value(ok).expect("integral float accepted for event u64 field");
    match ev {
        EngineEvent::TorrentProgress {
            download_rate_bps, ..
        } => assert_eq!(download_rate_bps, 1),
        other => panic!("unexpected variant: {other:?}"),
    }

    let bad: serde_json::Value = json!({
        "type": "torrent-progress",
        "infoHash": "0123456789abcdef0123456789abcdef01234567",
        "progress": 0.5,
        "downloadRateBps": 1.5
    });
    assert!(
        serde_json::from_value::<EngineEvent>(bad).is_err(),
        "fractional value must be rejected"
    );
}
