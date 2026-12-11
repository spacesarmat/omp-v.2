//! Task 2 tests: EngineBackend trait + in-memory StubEngine (plan
//! `docs/superpowers/plans/2026-12-11-rust-ffi-phase4.md`, Task 2).
//!
//! Pins the StubEngine rules from the plan: config validation, lifecycle
//! transitions (Stopped -> Initializing -> Ready -> Stopped), the
//! not-running guard on torrent operations, duplicate/unknown-hash errors
//! and deterministic generated info-hashes.

use omp_ffi::engine::{EngineBackend, StubEngine};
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

fn running_engine() -> StubEngine {
    let engine = StubEngine::new();
    engine.initialize(config()).expect("initialize");
    engine.start().expect("start");
    engine
}

#[test]
fn lifecycle_init_start_ready() {
    let engine = StubEngine::new();
    // Before anything: not initialized -> Stopped.
    assert_eq!(engine.engine_status().state, EngineState::Stopped);

    engine.initialize(config()).expect("initialize");
    assert_eq!(engine.engine_status().state, EngineState::Initializing);

    engine.start().expect("start");
    let status = engine.engine_status();
    assert_eq!(status.state, EngineState::Ready);
    assert!(status.message.is_none());
}

#[test]
fn start_before_init_rejected() {
    let engine = StubEngine::new();
    let err = engine.start().expect_err("start before init must fail");
    assert!(
        matches!(&err, FfiError::InvalidInput(m) if m.contains("not initialized")),
        "expected InvalidInput(not initialized), got {err:?}"
    );
}

#[test]
fn start_twice_rejected() {
    let engine = running_engine();
    let err = engine.start().expect_err("second start must fail");
    assert!(
        matches!(&err, FfiError::InvalidInput(m) if m.contains("already started")),
        "expected InvalidInput(already started), got {err:?}"
    );
}

#[test]
fn empty_config_rejected() {
    let engine = StubEngine::new();
    let bad_data = EngineConfig {
        data_dir: String::new(),
        downloads_dir: "/x".to_string(),
    };
    assert!(
        matches!(engine.initialize(bad_data), Err(FfiError::InvalidInput(_))),
        "empty data_dir must be InvalidInput"
    );
    let bad_downloads = EngineConfig {
        data_dir: "/x".to_string(),
        downloads_dir: String::new(),
    };
    assert!(
        matches!(
            engine.initialize(bad_downloads),
            Err(FfiError::InvalidInput(_))
        ),
        "empty downloads_dir must be InvalidInput"
    );
    // Rejected initialize must not leave the engine initialized.
    assert_eq!(engine.engine_status().state, EngineState::Stopped);
    assert!(matches!(engine.start(), Err(FfiError::InvalidInput(_))));
}

#[test]
fn torrent_ops_before_start_stopped() {
    let engine = StubEngine::new();
    engine.initialize(config()).expect("initialize");
    // Initializing (not Ready) -> EngineStopped for all torrent operations.
    assert!(matches!(
        engine.add_torrent(request("a")),
        Err(FfiError::EngineStopped(_))
    ));
    assert!(matches!(
        engine.list_torrents(),
        Err(FfiError::EngineStopped(_))
    ));
    assert!(matches!(
        engine.torrent_status("abc"),
        Err(FfiError::EngineStopped(_))
    ));
}

#[test]
fn add_returns_hash_and_appears_in_list() {
    let engine = running_engine();

    // Explicit info-hash is preserved.
    let hash = "a".repeat(40);
    let mut req = request("alpha");
    req.info_hash = Some(hash.clone());
    let returned = engine.add_torrent(req).expect("add with explicit hash");
    assert_eq!(returned, hash);

    // Omitted info-hash -> deterministic 40-hex placeholder.
    let generated = engine.add_torrent(request("beta")).expect("add generated");
    assert_eq!(generated.len(), 40);
    assert!(
        generated.chars().all(|c| c.is_ascii_hexdigit()),
        "generated hash must be 40 hex chars, got {generated}"
    );

    let list = engine.list_torrents().expect("list");
    assert_eq!(list.len(), 2);
    assert_eq!(list[0].info_hash, hash);
    assert_eq!(list[0].name, "alpha");
    assert_eq!(list[0].state, TorrentState::Queued);
    assert_eq!(list[0].progress, 0.0);
    assert_eq!(list[0].download_rate_bps, 0);
    assert_eq!(list[0].upload_rate_bps, 0);
    assert_eq!(list[0].total_size_bytes, 0);
    assert_eq!(list[0].progress_bytes, 0);
    assert!(list[0].files.is_empty());
    assert_eq!(list[1].info_hash, generated);

    // torrent_status finds the added torrent.
    let status = engine.torrent_status(&hash).expect("status");
    assert_eq!(status.info_hash, hash);
}

#[test]
fn invalid_add_rejected() {
    let engine = running_engine();
    let mut req = request("broken");
    req.uri = String::new();
    assert!(matches!(
        engine.add_torrent(req),
        Err(FfiError::InvalidInput(_))
    ));
    assert!(engine.list_torrents().expect("list").is_empty());
}

#[test]
fn duplicate_info_hash_rejected() {
    let engine = running_engine();
    let hash = "b".repeat(40);
    let mut req = request("first");
    req.info_hash = Some(hash.clone());
    engine.add_torrent(req).expect("first add");

    let mut dup = request("second");
    dup.info_hash = Some(hash);
    let err = engine.add_torrent(dup).expect_err("duplicate must fail");
    assert!(
        matches!(&err, FfiError::InvalidInput(m) if m.contains("already exists")),
        "expected InvalidInput(already exists), got {err:?}"
    );
    assert_eq!(engine.list_torrents().expect("list").len(), 1);
}

#[test]
fn generated_hash_skips_occupied_identity() {
    let engine = running_engine();
    // Explicitly occupy the first generated identity (40 zeros).
    let zero_hash = "0".repeat(40);
    let mut req = request("explicit-zero");
    req.info_hash = Some(zero_hash.clone());
    engine.add_torrent(req).expect("explicit add");

    // A generated add must NOT collide with it (CodeRabbit PR #25, thread
    // 10): the counter advances past the occupied hash.
    let generated = engine
        .add_torrent(request("generated"))
        .expect("generated add");
    // 39 zeros + "1": the counter advanced past the occupied 40-zeros hash.
    assert_eq!(generated, format!("{}1", "0".repeat(39)));
    assert_eq!(generated.len(), 40);

    // Explicit duplicates are still rejected.
    let mut dup = request("dup");
    dup.info_hash = Some(zero_hash);
    assert!(matches!(
        engine.add_torrent(dup),
        Err(FfiError::InvalidInput(_))
    ));
    assert_eq!(engine.list_torrents().expect("list").len(), 2);
}

#[test]
fn unknown_hash_not_found() {
    let engine = running_engine();
    let missing = "f".repeat(40);
    let err = engine
        .torrent_status(&missing)
        .expect_err("unknown hash must fail");
    assert!(
        matches!(&err, FfiError::NotFound(m) if m.contains("torrent not found") && m.contains(&missing)),
        "expected NotFound(torrent not found: {missing}), got {err:?}"
    );
}

#[test]
fn stop_stops_and_second_stop_rejected() {
    let engine = running_engine();
    engine.stop().expect("stop");
    assert_eq!(engine.engine_status().state, EngineState::Stopped);

    let err = engine.stop().expect_err("second stop must fail");
    assert!(
        matches!(&err, FfiError::EngineStopped(m) if m.contains("not running")),
        "expected EngineStopped(not running), got {err:?}"
    );

    // Torrent operations after stop -> EngineStopped.
    assert!(matches!(
        engine.list_torrents(),
        Err(FfiError::EngineStopped(_))
    ));
}

#[test]
fn reinitialize_resets_state() {
    let engine = running_engine();
    // Re-initialize while Ready resets to Initializing.
    engine.initialize(config()).expect("re-initialize");
    assert_eq!(engine.engine_status().state, EngineState::Initializing);
    // And start works again.
    engine.start().expect("start after re-init");
    assert_eq!(engine.engine_status().state, EngineState::Ready);
}
