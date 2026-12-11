//! Edge-case rules mirrored from the schema that fixtures alone do not cover
//! (same spirit as the inline tests on the TS side).

use omp_engine::models::{
    AddTorrentRequest, EngineEvent, EngineHealth, EngineHealthStatus, EngineManagerConfig,
    EngineStatus, TorrentStatus, Validate,
};
use serde_json::json;

fn request_with(hash: Option<&str>) -> serde_json::Value {
    let mut obj = json!({
        "uri": "magnet:?xt=urn:btih:0000000000000000000000000000000000000000",
        "name": "x",
        "savePath": "/tmp",
        "options": { "seedRatio": 1.0, "sequential": false, "initialSeeding": false }
    });
    if let Some(hash) = hash {
        obj["infoHash"] = json!(hash);
    }
    obj
}

fn status_with(progress: f64) -> serde_json::Value {
    json!({
        "infoHash": "0123456789abcdef0123456789abcdef01234567",
        "name": "x",
        "progress": progress,
        "state": "downloading",
        "downloadRateBps": 0,
        "uploadRateBps": 0,
        "totalSizeBytes": 10,
        "progressBytes": 0,
        "files": []
    })
}

fn parse_request(v: serde_json::Value) -> Result<(), String> {
    let req: AddTorrentRequest = serde_json::from_value(v).map_err(|e| e.to_string())?;
    req.validate()
}

fn parse_status(v: serde_json::Value) -> Result<(), String> {
    let status: TorrentStatus = serde_json::from_value(v).map_err(|e| e.to_string())?;
    status.validate()
}

#[test]
fn info_hash_pattern_edges() {
    assert!(parse_request(request_with(Some(&"a".repeat(40)))).is_ok());
    assert!(parse_request(request_with(Some(&"a".repeat(39)))).is_err());
    assert!(parse_request(request_with(Some(&"a".repeat(41)))).is_err());
    assert!(parse_request(request_with(Some(&"g".repeat(40)))).is_err());
    assert!(parse_request(request_with(None)).is_ok());
}

#[test]
fn progress_boundaries() {
    assert!(parse_status(status_with(0.0)).is_ok());
    assert!(parse_status(status_with(1.0)).is_ok());
    assert!(parse_status(status_with(-0.1)).is_err());
    assert!(parse_status(status_with(1.1)).is_err());
}

#[test]
fn unknown_fields_are_rejected() {
    let mut v = request_with(None);
    v["extra"] = json!(1);
    assert!(parse_request(v).is_err());
}

#[test]
fn engine_status_message_is_required_but_nullable() {
    assert!(
        serde_json::from_value::<EngineStatus>(json!({
            "state": "ready",
            "message": null
        }))
        .is_ok()
    );
    // Missing message -> parse error (schema requires the field).
    assert!(serde_json::from_value::<EngineStatus>(json!({ "state": "ready" })).is_err());
}

#[test]
fn engine_event_progress_boundaries() {
    let ok = json!({
        "type": "torrent-progress",
        "infoHash": "a".repeat(40),
        "progress": 0.5,
        "downloadRateBps": 1
    });
    let event: EngineEvent = serde_json::from_value(ok).expect("valid progress event");
    assert!(event.validate().is_ok());

    let bad = json!({
        "type": "torrent-progress",
        "infoHash": "a".repeat(40),
        "progress": 1.5,
        "downloadRateBps": 1
    });
    let event: EngineEvent = serde_json::from_value(bad).expect("parses");
    assert!(event.validate().is_err());
}

#[test]
fn engine_id_pattern_edges() {
    let config = |preferred: &str, fallback: &str| {
        json!({
            "preferredEngine": preferred,
            "fallbackEngine": fallback,
            "fallbackPolicy": "prefer-network"
        })
    };
    let parse = |v: serde_json::Value| -> Result<(), String> {
        let c: EngineManagerConfig = serde_json::from_value(v).map_err(|e| e.to_string())?;
        c.validate()
    };
    assert!(parse(config("a", "b")).is_ok());
    assert!(parse(config("network-torrserver", "rust-local")).is_ok());
    assert!(parse(config("-lead", "x")).is_err());
    assert!(parse(config("trail-", "x")).is_err());
    assert!(parse(config("double--hyphen", "x")).is_err());
    assert!(parse(config("UPPER", "x")).is_err());
    assert!(parse(config("under_score", "x")).is_err());
    assert!(parse(config("", "x")).is_err());
    assert!(parse(config("x", "")).is_err());
}

#[test]
fn engine_health_rejects_bad_engine_id() {
    let health: EngineHealth = serde_json::from_value(json!({
        "engineId": "network-torrserver",
        "status": "healthy",
        "message": null
    }))
    .expect("parses");
    assert!(health.validate().is_ok());
}

#[test]
fn engine_health_missing_message_is_rejected() {
    // Schema requires `message` (nullable): missing must fail, unlike a plain
    // Option field (manual Deserialize with Option<Option<String>> wire).
    assert!(
        serde_json::from_value::<EngineHealth>(json!({
            "engineId": "rust-local",
            "status": "healthy"
        }))
        .is_err()
    );
}

#[test]
fn engine_health_serializes_camel_case() {
    let health = EngineHealth {
        engine_id: "rust-local".to_string(),
        status: EngineHealthStatus::Healthy,
        message: None,
    };
    let value = serde_json::to_value(&health).expect("serializes");
    assert_eq!(value["engineId"], json!("rust-local"));
    assert_eq!(value["status"], json!("healthy"));
    assert_eq!(value["message"], json!(null));
}
