//! Task 1 tests: FFI <-> contract-model conversions (plan
//! `docs/superpowers/plans/2026-12-11-rust-ffi-phase4.md`, Task 1).
//!
//! The FFI surface mirrors `omp_engine::models` (contract serde mirror of
//! `contracts/torrent-engine`); these tests pin the conversion contract:
//! input direction validates through the shared `Validate` impl, output
//! direction copies every field.

use omp_ffi::error::FfiError;
use omp_ffi::types::{
    AddTorrentOptions, AddTorrentRequest, TorrentFile, TorrentState, TorrentStatus,
};

fn valid_request() -> AddTorrentRequest {
    AddTorrentRequest {
        info_hash: Some("a".repeat(40)),
        uri: "magnet:?xt=urn:btih:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa".to_string(),
        name: "test-torrent".to_string(),
        save_path: "/storage/emulated/0/Download".to_string(),
        options: AddTorrentOptions {
            seed_ratio: 2.0,
            sequential: false,
            initial_seeding: true,
        },
    }
}

#[test]
fn add_request_to_contract_valid() {
    let request = valid_request();
    let contract = request.to_contract().expect("valid request must convert");

    assert_eq!(contract.info_hash, request.info_hash);
    assert_eq!(contract.uri, request.uri);
    assert_eq!(contract.name, request.name);
    assert_eq!(contract.save_path, request.save_path);
    assert_eq!(contract.options.seed_ratio, 2.0);
    assert!(!contract.options.sequential);
    assert!(contract.options.initial_seeding);
}

#[test]
fn add_request_to_contract_invalid_uri() {
    let mut request = valid_request();
    request.uri = String::new();
    let error = request.to_contract().expect_err("empty uri must fail");
    assert!(
        matches!(error, FfiError::InvalidInput(_)),
        "expected InvalidInput, got {error:?}"
    );
}

#[test]
fn add_request_to_contract_invalid_info_hash() {
    let mut request = valid_request();
    request.info_hash = Some("not-a-hash".to_string());
    let error = request.to_contract().expect_err("bad infoHash must fail");
    assert!(
        matches!(error, FfiError::InvalidInput(_)),
        "expected InvalidInput, got {error:?}"
    );
}

#[test]
fn torrent_status_from_contract_roundtrip() {
    let info_hash = "0123456789abcdef0123456789abcdef01234567".to_string();
    let contract = omp_engine::models::TorrentStatus {
        info_hash: info_hash.clone(),
        name: "ubuntu.iso".to_string(),
        progress: 0.5,
        state: omp_engine::models::TorrentState::Downloading,
        download_rate_bps: 1_048_576,
        upload_rate_bps: 0,
        total_size_bytes: 1_000_000_000,
        progress_bytes: 500_000_000,
        files: vec![omp_engine::models::TorrentFile {
            index: 0,
            path: "ubuntu.iso".to_string(),
            size_bytes: 1_000_000_000,
            progress: 0.5,
        }],
    };

    let ffi: TorrentStatus = contract.into();

    assert_eq!(ffi.info_hash, info_hash);
    assert_eq!(ffi.name, "ubuntu.iso");
    assert!((ffi.progress - 0.5).abs() < f64::EPSILON);
    assert_eq!(ffi.state, TorrentState::Downloading);
    assert_eq!(ffi.download_rate_bps, 1_048_576);
    assert_eq!(ffi.upload_rate_bps, 0);
    assert_eq!(ffi.total_size_bytes, 1_000_000_000);
    assert_eq!(ffi.progress_bytes, 500_000_000);
    assert_eq!(ffi.files.len(), 1);
    assert_eq!(
        ffi.files[0],
        TorrentFile {
            index: 0,
            path: "ubuntu.iso".to_string(),
            size_bytes: 1_000_000_000,
            progress: 0.5,
        }
    );
}
