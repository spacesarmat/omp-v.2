//! Task 9 tests: the full offline lifecycle through the real FFI object
//! (plan `docs/superpowers/plans/2026-12-12-rust-local-adapter-plan.md`,
//! Phase 5, Task 9).
//!
//! Structural mirror of `tests/stub_engine.rs` for the REAL backend: the
//! same rules (lifecycle transitions, not-running guards, duplicate ->
//! `InvalidInput`, unknown hash -> `NotFound`) pinned through
//! `RustEngine::new()` - the only production constructor - with the
//! librqbit adapter behind it. The mirror is structural, not literal:
//! StubEngine-specific expectations (placeholder-hash generation,
//! `generated_hash_skips_occupied_identity`) are NOT mirrored here - the
//! real backend returns librqbit's real hashes.
//!
//! Offline configuration: owner ruling R20 (task 9 brief). Production
//! `start()` creates a DHT/tracker/LSD session (network), and an offline
//! add of a metadata-less magnet fails before registration ("no known way
//! to resolve peers"), so:
//! - the success path adds the committed `.torrent` fixture (metadata
//!   local, nothing downloaded, progress stays 0);
//! - the offline-magnet error is pinned as a separate test;
//! - the session runs with the engine's offline profile via the
//!   `librqbit-offline` cargo feature (see the cfg note below).

#![cfg(feature = "librqbit-offline")]

// Why this feature gate: production `start()` creates a session with DHT
// enabled + trackers + LSD multicast (network). The `librqbit-offline`
// feature forces the engine's offline profile on EVERY session (the same
// overrides as the engine's own test mode: no DHT, no trackers, no LSD,
// no listener), so the full UniFFI-object lifecycle is pinned
// deterministically offline. Plain `--features librqbit` keeps this file
// compiled out; R20.
//
// Provenance of the `tests/fixtures/payload.torrent` fixture: a
// single-file torrent generated offline via librqbit 9.1.0
// `create_torrent` (`CreateTorrentOptions::default()`: name = file name,
// no trackers, automatic piece length) from the 16-byte payload
// `b"hello omp task 6"` stored as `payload.bin`. The tests below assert
// that adding the fixture returns EXACTLY the recorded hash, pinning
// fixture/hash consistency permanently.
//
// Expected info hash (lowercase hex, `Id20::as_string`):
// f6361e9f26e38cd9772f4ec888f4613cdabf44b8

use std::path::PathBuf;
use std::sync::Arc;
use std::sync::atomic::{AtomicUsize, Ordering};

use omp_ffi::api::RustEngine;
use omp_ffi::error::FfiError;
use omp_ffi::types::{
    AddTorrentOptions, AddTorrentRequest, EngineConfig, EngineState, TorrentState,
};

/// Expected info hash of the committed fixture (see the module docs).
const FIXTURE_INFO_HASH: &str = "f6361e9f26e38cd9772f4ec888f4613cdabf44b8";

/// The committed `.torrent` fixture (single file `payload.bin`, 16 bytes).
fn fixture_path() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
        .join("tests")
        .join("fixtures")
        .join("payload.torrent")
}

/// Per-test unique temp dirs (mirror of the engine tests' `TempDirs`
/// pattern, engine.rs: `std::env::temp_dir()` + tag + process id + counter;
/// no new dependencies). Unique per test because the session persists
/// `session.json` into `data_dir` - no cross-test state. Removed on drop
/// (best effort).
struct TempDirs {
    base: PathBuf,
}

static NEXT_ID: AtomicUsize = AtomicUsize::new(0);

impl TempDirs {
    fn new(tag: &str) -> Self {
        let id = NEXT_ID.fetch_add(1, Ordering::Relaxed);
        let base =
            std::env::temp_dir().join(format!("omp-ffi-task9-{tag}-{}-{id}", std::process::id()));
        Self { base }
    }
}

impl Drop for TempDirs {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.base);
    }
}

/// FFI `EngineConfig` with per-test temp dirs. Unlike stub_engine.rs
/// (Android absolute paths - StubEngine never touches the FS), the REAL
/// backend's `initialize` does `create_dir_all` on both dirs, so temp
/// dirs are mandatory here.
fn config(dirs: &TempDirs) -> EngineConfig {
    EngineConfig {
        data_dir: dirs.base.join("data").to_string_lossy().into_owned(),
        downloads_dir: dirs.base.join("downloads").to_string_lossy().into_owned(),
    }
}

/// Contract add options that pass validation (`seedRatio` finite and
/// non-negative).
fn add_options() -> AddTorrentOptions {
    AddTorrentOptions {
        seed_ratio: 0.0,
        sequential: false,
        initial_seeding: false,
    }
}

/// A valid magnet request (passes the contract `Validate`) saving into the
/// test's downloads dir. The guard/validation fires before any librqbit
/// activity in the guard tests; the magnet tests never resolve offline.
fn magnet_request(dirs: &TempDirs, name: &str) -> AddTorrentRequest {
    AddTorrentRequest {
        info_hash: None,
        uri: format!("magnet:?xt=urn:btih:{}&dn={name}", "a".repeat(40)),
        name: name.to_string(),
        save_path: dirs.base.join("downloads").to_string_lossy().into_owned(),
        options: add_options(),
    }
}

/// A request adding the committed `.torrent` fixture into the test's
/// downloads dir.
fn fixture_request(dirs: &TempDirs) -> AddTorrentRequest {
    AddTorrentRequest {
        info_hash: None,
        uri: fixture_path().to_string_lossy().into_owned(),
        name: "payload".to_string(),
        save_path: dirs.base.join("downloads").to_string_lossy().into_owned(),
        options: add_options(),
    }
}

/// The full lifecycle through the FFI object: `RustEngine::new()` (the
/// only production constructor; returns `Arc<RustEngine>`) + initialize +
/// start. The `librqbit-offline` feature forces the engine's offline
/// session profile, so no network is touched (R20).
fn running_engine(dirs: &TempDirs) -> Arc<RustEngine> {
    let engine = RustEngine::new();
    engine.initialize(config(dirs)).expect("initialize");
    engine.start().expect("start");
    engine
}

#[test]
fn lifecycle_init_start_ready() {
    let dirs = TempDirs::new("lifecycle");
    let engine = RustEngine::new();
    // Before anything: not initialized -> Stopped.
    let status = engine.get_engine_status();
    assert_eq!(status.state, EngineState::Stopped);
    assert!(status.message.is_none());

    engine.initialize(config(&dirs)).expect("initialize");
    assert_eq!(engine.get_engine_status().state, EngineState::Initializing);

    engine.start().expect("start");
    let status = engine.get_engine_status();
    assert_eq!(status.state, EngineState::Ready);
    assert!(status.message.is_none());

    engine.stop().expect("cleanup stop");
}

#[test]
fn start_before_init_rejected() {
    let engine = RustEngine::new();
    let err = engine.start().expect_err("start before init must fail");
    assert!(
        matches!(&err, FfiError::InvalidInput(m) if m.contains("not initialized")),
        "expected InvalidInput(not initialized), got {err:?}"
    );
}

#[test]
fn start_twice_rejected() {
    let dirs = TempDirs::new("start-twice");
    let engine = running_engine(&dirs);
    let err = engine.start().expect_err("second start must fail");
    assert!(
        matches!(&err, FfiError::InvalidInput(m) if m.contains("already started")),
        "expected InvalidInput(already started), got {err:?}"
    );
    engine.stop().expect("cleanup stop");
}

#[test]
fn empty_config_rejected() {
    let dirs = TempDirs::new("empty-config");
    let engine = RustEngine::new();
    let bad_data = EngineConfig {
        data_dir: String::new(),
        downloads_dir: dirs.base.join("downloads").to_string_lossy().into_owned(),
    };
    assert!(
        matches!(engine.initialize(bad_data), Err(FfiError::InvalidInput(_))),
        "empty data_dir must be InvalidInput"
    );
    let bad_downloads = EngineConfig {
        data_dir: dirs.base.join("data").to_string_lossy().into_owned(),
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
    assert_eq!(engine.get_engine_status().state, EngineState::Stopped);
    assert!(matches!(engine.start(), Err(FfiError::InvalidInput(_))));
}

#[test]
fn torrent_ops_before_start_stopped() {
    let dirs = TempDirs::new("ops-before-start");
    let engine = RustEngine::new();
    engine.initialize(config(&dirs)).expect("initialize");
    // Initializing (not Ready) -> EngineStopped for all torrent operations
    // (the request itself is contract-valid; the ready-guard fires first).
    assert!(matches!(
        engine.add_torrent(magnet_request(&dirs, "a")),
        Err(FfiError::EngineStopped(_))
    ));
    assert!(matches!(
        engine.list_torrents(),
        Err(FfiError::EngineStopped(_))
    ));
    assert!(matches!(
        engine.get_torrent_status("abc".to_string()),
        Err(FfiError::EngineStopped(_))
    ));
}

#[test]
fn add_torrent_file_returns_real_hash_and_appears_in_list() {
    let dirs = TempDirs::new("add-file");
    let engine = running_engine(&dirs);

    // The success path of the R20 ruling: a `.torrent` FILE (metadata
    // local, nothing downloaded offline). The plan's "метаданные не
    // качаются" expectation is satisfied because the fixture metadata is
    // local - the fixture exists precisely for this.
    let returned = engine
        .add_torrent(fixture_request(&dirs))
        .expect("add .torrent fixture");
    // The real, lowercase hash from librqbit - EXACTLY the fixture's
    // recorded hash (pins fixture/hash consistency permanently).
    assert_eq!(returned, FIXTURE_INFO_HASH);
    assert_eq!(returned.len(), 40);
    assert!(returned.chars().all(|c| c.is_ascii_hexdigit()));

    // The torrent appears in the list with the fixture's metadata.
    let list = engine.list_torrents().expect("list");
    assert_eq!(list.len(), 1);
    assert_eq!(list[0].info_hash, FIXTURE_INFO_HASH);
    assert_eq!(list[0].name, "payload.bin");
    assert_eq!(list[0].total_size_bytes, 16);
    assert_eq!(list[0].files.len(), 1);
    assert_eq!(list[0].files[0].path, "payload.bin");
    assert_eq!(list[0].files[0].size_bytes, 16);

    // torrent_status finds it; the state is the OBSERVED set (R13 #13:
    // a fresh offline .torrent evolves Initializing->Checking(t~0)->
    // Live/Downloading(t~200ms); stable offline: no peers, no error) -
    // do NOT force one. Progress stays 0: nothing downloads offline.
    let status = engine
        .get_torrent_status(FIXTURE_INFO_HASH.to_string())
        .expect("status");
    assert_eq!(status.info_hash, FIXTURE_INFO_HASH);
    assert!(
        matches!(
            status.state,
            TorrentState::Checking | TorrentState::Downloading
        ),
        "expected Checking or Downloading (observed evolution), got {:?}",
        status.state
    );
    assert_eq!(status.progress, 0.0);
    assert_eq!(status.progress_bytes, 0);

    engine.stop().expect("cleanup stop");
}

#[test]
fn add_magnet_offline_reports_peer_resolution_error() {
    // R20-approved magnet test through the FFI object. Engine-level twin:
    // engine.rs add_magnet_offline_reports_peer_resolution_error. A
    // metadata-less magnet has NO peer source in the offline profile (no
    // DHT, no trackers, no initial_peers), so the add fails BEFORE
    // registration with the librqbit peer-resolution error. The fixed
    // btih ("b" x 40, any valid hex) never resolves offline.
    let dirs = TempDirs::new("add-magnet");
    let engine = running_engine(&dirs);
    let mut request = magnet_request(&dirs, "magnet-torrent");
    request.uri = format!("magnet:?xt=urn:btih:{}&dn=magnet-torrent", "b".repeat(40));
    let err = engine
        .add_torrent(request)
        .expect_err("offline magnet add must fail");
    assert!(
        matches!(&err, FfiError::Unknown(m) if m.contains("no known way to resolve peers")),
        "expected the librqbit peer-resolution error, got {err:?}"
    );
    // Nothing was added (the add failed before registration).
    assert!(engine.list_torrents().expect("list").is_empty());
    engine.stop().expect("cleanup stop");
}

#[test]
fn invalid_add_rejected() {
    let dirs = TempDirs::new("invalid-add");
    let engine = running_engine(&dirs);
    let mut request = magnet_request(&dirs, "broken");
    request.uri = String::new();
    assert!(matches!(
        engine.add_torrent(request),
        Err(FfiError::InvalidInput(_))
    ));
    assert!(engine.list_torrents().expect("list").is_empty());
    engine.stop().expect("cleanup stop");
}

#[test]
fn duplicate_torrent_rejected() {
    let dirs = TempDirs::new("duplicate");
    let engine = running_engine(&dirs);
    engine
        .add_torrent(fixture_request(&dirs))
        .expect("first add");

    // Second add of the same .torrent -> librqbit AlreadyManaged ->
    // InvalidInput containing "already exists" (StubEngine parity,
    // stub_engine.rs duplicate_info_hash_rejected).
    let err = engine
        .add_torrent(fixture_request(&dirs))
        .expect_err("duplicate must fail");
    assert!(
        matches!(&err, FfiError::InvalidInput(m) if m.contains("already exists")),
        "expected InvalidInput(already exists), got {err:?}"
    );
    assert_eq!(engine.list_torrents().expect("list").len(), 1);
    engine.stop().expect("cleanup stop");
}

#[test]
fn unknown_hash_not_found() {
    let dirs = TempDirs::new("unknown-hash");
    let engine = running_engine(&dirs);
    let missing = "f".repeat(40);
    let err = engine
        .get_torrent_status(missing.clone())
        .expect_err("unknown hash must fail");
    assert!(
        matches!(&err, FfiError::NotFound(m) if m.contains("torrent not found") && m.contains(&missing)),
        "expected NotFound(torrent not found: {missing}), got {err:?}"
    );
    engine.stop().expect("cleanup stop");
}

#[test]
fn stop_stops_and_second_stop_rejected() {
    let dirs = TempDirs::new("stop");
    let engine = running_engine(&dirs);
    engine.stop().expect("stop");
    assert_eq!(engine.get_engine_status().state, EngineState::Stopped);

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
    let dirs = TempDirs::new("reinit");
    let engine = running_engine(&dirs);
    // Re-initialize while Ready resets to Initializing (the live session
    // is stopped first - exactly one session per data_dir).
    engine.initialize(config(&dirs)).expect("re-initialize");
    assert_eq!(engine.get_engine_status().state, EngineState::Initializing);
    // And start works again.
    engine.start().expect("start after re-init");
    assert_eq!(engine.get_engine_status().state, EngineState::Ready);
    engine.stop().expect("cleanup stop");
}
