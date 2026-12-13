//! Task 3 tests: the UniFFI `RustEngine` object surface, exercised from the
//! Rust side (plan `docs/superpowers/plans/2026-12-11-rust-ffi-phase4.md`,
//! Task 3). The foreign-language path (Kotlin/JNA through the generated
//! bindings) is verified in plan Task 5; these tests pin the contract the
//! scaffolding exposes: every method delegates 1:1 to the backend.

#![cfg(not(feature = "librqbit"))]

// These tests pin StubEngine-specific behavior through RustEngine::new()
// (Android absolute paths, Queued state, placeholder-hash echo). After the
// Phase 5 task 8 swap, the feature-ON configuration constructs
// LibrqbitBackend, where these expectations do not hold (and start() would
// create a real session = network). Feature-OFF keeps the full Phase 4
// surface pin; feature-ON surface coverage lives in tests/librqbit_engine.rs
// (task 9) + the wrapper unit tests in librqbit_backend.rs.

use omp_ffi::api::RustEngine;
use omp_ffi::error::FfiError;
use omp_ffi::types::{
    AddTorrentOptions, AddTorrentRequest, EngineConfig, EngineState, TorrentState,
};

fn config() -> EngineConfig {
    EngineConfig {
        data_dir: "/data/user/0/omp/files/engine".to_string(),
        downloads_dir: "/storage/emulated/0/Download/omp".to_string(),
    }
}

fn request(name: &str) -> AddTorrentRequest {
    AddTorrentRequest {
        info_hash: None,
        uri: format!("magnet:?xt=urn:btih:&dn={name}"),
        name: name.to_string(),
        save_path: "/storage/emulated/0/Download/omp".to_string(),
        options: AddTorrentOptions {
            seed_ratio: 1.0,
            sequential: false,
            initial_seeding: false,
        },
    }
}

#[test]
fn lifecycle_through_ffi_object() {
    let engine = RustEngine::new();
    assert_eq!(engine.get_engine_status().state, EngineState::Stopped);

    engine.initialize(config()).expect("initialize");
    assert_eq!(engine.get_engine_status().state, EngineState::Initializing);

    engine.start().expect("start");
    assert_eq!(engine.get_engine_status().state, EngineState::Ready);

    engine.stop().expect("stop");
    assert_eq!(engine.get_engine_status().state, EngineState::Stopped);
}

#[test]
fn add_and_status_through_ffi_object() {
    let engine = RustEngine::new();
    engine.initialize(config()).expect("initialize");
    engine.start().expect("start");

    let hash = "c".repeat(40);
    let mut req = request("gamma");
    req.info_hash = Some(hash.clone());
    let returned = engine.add_torrent(req).expect("add");
    assert_eq!(returned, hash);

    let status = engine.get_torrent_status(hash.clone()).expect("status");
    assert_eq!(status.info_hash, hash);
    assert_eq!(status.state, TorrentState::Queued);
    assert_eq!(engine.list_torrents().expect("list").len(), 1);
}

#[test]
fn errors_through_ffi_object() {
    // Torrent operations before initialize -> EngineStopped (backend guard).
    let engine = RustEngine::new();
    assert!(matches!(
        engine.list_torrents(),
        Err(FfiError::EngineStopped(_))
    ));
    assert!(matches!(
        engine.get_torrent_status("d".repeat(40)),
        Err(FfiError::EngineStopped(_))
    ));

    engine.initialize(config()).expect("initialize");
    engine.start().expect("start");

    // Unknown hash on a running engine -> NotFound.
    let err = engine
        .get_torrent_status("d".repeat(40))
        .expect_err("unknown hash must fail");
    assert!(matches!(err, FfiError::NotFound(_)), "got {err:?}");

    // Invalid request -> InvalidInput (contract validation).
    let mut bad = request("broken");
    bad.name = String::new();
    assert!(matches!(
        engine.add_torrent(bad),
        Err(FfiError::InvalidInput(_))
    ));
}
