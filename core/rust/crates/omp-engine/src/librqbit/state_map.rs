//! Mapping from librqbit's stats/details types to the TorrentEngine contract
//! (plan Phase 5, task 2).
//!
//! [`map_state`] implements the fixed state table (design lines 118-120);
//! [`to_torrent_status`] assembles a contract [`TorrentStatus`] from a
//! [`TorrentDetailsResponse`] + [`TorrentStats`] pair and guards it with the
//! contract's own [`Validate`](crate::models::Validate) implementation.

use librqbit::api::{TorrentDetailsResponse, TorrentDetailsResponseFile};
use librqbit::{TorrentStats, TorrentStatsState};

use crate::librqbit::error::EngineFailure;
use crate::models::{TorrentFile, TorrentState, TorrentStatus, Validate};

/// Maps librqbit's [`TorrentStats`] to the contract's [`TorrentState`].
///
/// The table below is fixed by the task brief (priority order matters — the
/// first matching row wins):
///
/// | Priority | Condition (librqbit `TorrentStats`)                  | Contract `TorrentState` |
/// |----------|------------------------------------------------------|-------------------------|
/// | 1        | `stats.error.is_some()` or state `Error`             | `error`                 |
/// | 2        | state `Paused` or `Initializing { paused: true }`    | `paused`                |
/// | 3        | `stats.finished`                                     | `seeding`               |
/// | 4        | `Initializing { paused: false }`, `total_bytes > 0`  | `checking`              |
/// | 5        | `Initializing { paused: false }`, `total_bytes == 0` | `metadata`              |
/// | 6        | state `Live`                                         | `downloading`           |
///
/// The contract states `queued` and `removed` are not reachable from
/// librqbit 9.1.0 stats: a new torrent before metadata is `metadata`, and a
/// removed torrent is simply absent from the list.
pub fn map_state(stats: &TorrentStats) -> TorrentState {
    match stats.state {
        // Priority 1a: an error message is present.
        _ if stats.error.is_some() => TorrentState::Error,
        // Priority 1b: the Error state itself.
        TorrentStatsState::Error => TorrentState::Error,
        // Priority 2: paused (explicit Paused state or paused Initializing).
        TorrentStatsState::Paused | TorrentStatsState::Initializing { paused: true } => {
            TorrentState::Paused
        }
        // Priority 3: finished torrent -> seeding.
        _ if stats.finished => TorrentState::Seeding,
        // Priorities 4-5: unpaused Initializing, split by total_bytes.
        TorrentStatsState::Initializing { paused: false } => {
            if stats.total_bytes > 0 {
                TorrentState::Checking
            } else {
                TorrentState::Metadata
            }
        }
        // Priority 6: live -> downloading (rate 0 — waiting for peers).
        TorrentStatsState::Live => TorrentState::Downloading,
    }
}

/// Assembles a contract [`TorrentStatus`] from librqbit's
/// [`TorrentDetailsResponse`] (metadata) and [`TorrentStats`] (runtime),
/// then validates it through the contract's [`Validate`](crate::models::Validate)
/// implementation.
///
/// Rules (task brief):
/// - `infoHash`: `details.info_hash` normalized to lowercase (ruling R4a);
/// - `name`: `details.name`, else the basename of `output_folder`, else the
///   info hash;
/// - `progress`: `progress_bytes / total_bytes` (0 when `total_bytes == 0`),
///   clamped to `0..=1`;
/// - rates: `stats.live` speeds (`Speed::as_bytes()`), else 0;
/// - `totalSizeBytes`/`progressBytes`: from `stats` - EXCEPT
///   `progressBytes` is 0 while `Initializing` (librqbit reports the
///   check-phase counter there; see the mapping code, KZ);
/// - `files`: `details.files` -> `TorrentFile { index, path:
///   components.join("/"), sizeBytes: length, progress: file_progress[i] /
///   length }` (0 when `length == 0`); no files -> empty vec.
///
/// A validation failure is an internal invariant violation (not user input)
/// and maps to [`EngineFailure::invalid_input`].
pub fn to_torrent_status(
    details: &TorrentDetailsResponse,
    stats: &TorrentStats,
) -> Result<TorrentStatus, EngineFailure> {
    // R4a: normalize the info hash to lowercase everywhere.
    let info_hash = details.info_hash.to_ascii_lowercase();
    let name = resolve_name(details, &info_hash);

    // KZ (PR #28 review): while `Initializing`, librqbit reports the
    // CHECK-phase counter as `progress_bytes` (torrent_state/mod.rs
    // `stats()`: `progress_bytes = checked_bytes`), and `initial_check`
    // (file_ops.rs) adds every piece's length to that counter BEFORE
    // reading the piece - so a fresh, empty download dir transiently shows
    // `progress_bytes == total_bytes` (progress 1.0) even though nothing
    // was downloaded or verified. Check progress is NOT download progress:
    // report 0 payload bytes while `Initializing` (the mapped `checking` /
    // `paused` state already carries the check phase; librqbit exposes no
    // separate check-progress field, and adding one would be a contract
    // change). `Paused`, `Live` and `Error` stats carry real payload bytes
    // and map unchanged.
    let progress_bytes = match stats.state {
        TorrentStatsState::Initializing { .. } => 0,
        _ => stats.progress_bytes,
    };

    let progress = if stats.total_bytes == 0 {
        0.0
    } else {
        (progress_bytes as f64 / stats.total_bytes as f64).clamp(0.0, 1.0)
    };

    let (download_rate_bps, upload_rate_bps) = match &stats.live {
        Some(live) => (live.download_speed.as_bytes(), live.upload_speed.as_bytes()),
        None => (0, 0),
    };

    let files = match &details.files {
        Some(files) => files
            .iter()
            .enumerate()
            .map(|(index, file)| TorrentFile {
                index: index as u32,
                path: file.components.join("/"),
                size_bytes: file.length,
                progress: file_progress(stats, index, file),
            })
            .collect(),
        None => Vec::new(),
    };

    let status = TorrentStatus {
        info_hash,
        name,
        progress,
        state: map_state(stats),
        download_rate_bps,
        upload_rate_bps,
        total_size_bytes: stats.total_bytes,
        progress_bytes,
        files,
    };
    // The contract's own validation guards the assembled status; a failure
    // here is an internal invariant violation, not user input.
    status.validate().map_err(|error| {
        EngineFailure::invalid_input(format!(
            "internal invariant violation: torrent status failed contract validation: {error}"
        ))
    })?;
    Ok(status)
}

/// `details.name` if usable, else the basename of `output_folder`, else the
/// info hash. An empty name/folder counts as unusable so the contract's
/// non-empty `name` requirement always has a fallback.
fn resolve_name(details: &TorrentDetailsResponse, info_hash: &str) -> String {
    details
        .name
        .as_deref()
        .filter(|name| !name.is_empty())
        .or_else(|| output_folder_basename(&details.output_folder))
        .unwrap_or(info_hash)
        .to_string()
}

/// Basename of `output_folder`, handling both `/` and `\` separators
/// (deterministic across platforms); `None` when the folder yields no name.
fn output_folder_basename(output_folder: &str) -> Option<&str> {
    let trimmed = output_folder.trim_end_matches(['/', '\\']);
    match trimmed.rfind(['/', '\\']) {
        Some(position) => {
            let name = &trimmed[position + 1..];
            (!name.is_empty()).then_some(name)
        }
        None => (!trimmed.is_empty()).then_some(trimmed),
    }
}

/// `file_progress[index] / length` (0 when `length == 0`); a missing
/// `file_progress` entry counts as 0 downloaded bytes.
fn file_progress(stats: &TorrentStats, index: usize, file: &TorrentDetailsResponseFile) -> f64 {
    if file.length == 0 {
        return 0.0;
    }
    let downloaded = stats.file_progress.get(index).copied().unwrap_or(0);
    downloaded as f64 / file.length as f64
}

#[cfg(test)]
mod tests {
    use librqbit::api::{LiveStats, TorrentDetailsResponse, TorrentDetailsResponseFile};
    use librqbit::{FileDetailsAttrs, TorrentStats, TorrentStatsState};

    use crate::librqbit::state_map::{map_state, to_torrent_status};
    use crate::models::{EngineErrorCode, TorrentState};

    /// A valid 40-character lowercase-hex info hash.
    const HASH: &str = "0123456789abcdef0123456789abcdef01234567";

    /// Synthetic [`TorrentStats`] with all-zero runtime fields; tests adjust
    /// the public fields they care about. Named `stats_for` (not `stats`) so
    /// test bodies can bind a local `stats` without shadowing the ctor.
    fn stats_for(state: TorrentStatsState) -> TorrentStats {
        TorrentStats {
            state,
            file_progress: Vec::new(),
            error: None,
            progress_bytes: 0,
            uploaded_bytes: 0,
            total_bytes: 0,
            finished: false,
            live: None,
        }
    }

    /// Synthetic [`TorrentDetailsResponse`] with minimal metadata. Named
    /// `details_for` (not `details`) so test bodies can bind a local
    /// `details` without shadowing the ctor.
    fn details_for(info_hash: &str) -> TorrentDetailsResponse {
        TorrentDetailsResponse {
            id: None,
            info_hash: info_hash.to_string(),
            name: None,
            output_folder: String::new(),
            total_pieces: 0,
            files: None,
            stats: None,
        }
    }

    /// Synthetic [`TorrentDetailsResponseFile`] with the given path
    /// components and length.
    fn file(components: &[&str], length: u64) -> TorrentDetailsResponseFile {
        TorrentDetailsResponseFile {
            name: components.join("/"),
            components: components.iter().map(|c| (*c).to_string()).collect(),
            length,
            included: true,
            attributes: FileDetailsAttrs::default(),
        }
    }

    // ---------------------------------------------------------------------
    // map_state: the six fixed table rows.
    // ---------------------------------------------------------------------

    #[test]
    fn row1_error_message_or_error_state_maps_to_error() {
        let mut with_message = stats_for(TorrentStatsState::Live);
        with_message.error = Some("disk failure".to_string());
        assert_eq!(map_state(&with_message), TorrentState::Error);

        let error_state = stats_for(TorrentStatsState::Error);
        assert_eq!(map_state(&error_state), TorrentState::Error);
    }

    #[test]
    fn row2_paused_states_map_to_paused() {
        assert_eq!(
            map_state(&stats_for(TorrentStatsState::Paused)),
            TorrentState::Paused
        );
        assert_eq!(
            map_state(&stats_for(TorrentStatsState::Initializing { paused: true })),
            TorrentState::Paused
        );
    }

    #[test]
    fn row3_finished_maps_to_seeding() {
        let mut finished = stats_for(TorrentStatsState::Live);
        finished.finished = true;
        assert_eq!(map_state(&finished), TorrentState::Seeding);
    }

    #[test]
    fn row4_initializing_with_total_bytes_maps_to_checking() {
        let mut initializing = stats_for(TorrentStatsState::Initializing { paused: false });
        initializing.total_bytes = 100;
        assert_eq!(map_state(&initializing), TorrentState::Checking);
    }

    #[test]
    fn row5_initializing_without_total_bytes_maps_to_metadata() {
        let initializing = stats_for(TorrentStatsState::Initializing { paused: false });
        assert_eq!(map_state(&initializing), TorrentState::Metadata);
    }

    #[test]
    fn row6_live_maps_to_downloading() {
        assert_eq!(
            map_state(&stats_for(TorrentStatsState::Live)),
            TorrentState::Downloading
        );
    }

    // ---------------------------------------------------------------------
    // map_state: priority order (first matching row wins).
    // ---------------------------------------------------------------------

    #[test]
    fn error_takes_priority_over_everything() {
        let mut live_finished = stats_for(TorrentStatsState::Live);
        live_finished.finished = true;
        live_finished.error = Some("boom".to_string());
        assert_eq!(map_state(&live_finished), TorrentState::Error);

        let mut paused_finished = stats_for(TorrentStatsState::Paused);
        paused_finished.finished = true;
        paused_finished.error = Some("boom".to_string());
        assert_eq!(map_state(&paused_finished), TorrentState::Error);
    }

    #[test]
    fn paused_takes_priority_over_finished() {
        let mut paused = stats_for(TorrentStatsState::Paused);
        paused.finished = true;
        assert_eq!(map_state(&paused), TorrentState::Paused);

        let mut initializing_paused = stats_for(TorrentStatsState::Initializing { paused: true });
        initializing_paused.finished = true;
        assert_eq!(map_state(&initializing_paused), TorrentState::Paused);
    }

    #[test]
    fn finished_takes_priority_over_live_and_initializing() {
        let mut live = stats_for(TorrentStatsState::Live);
        live.finished = true;
        assert_eq!(map_state(&live), TorrentState::Seeding);

        let mut initializing = stats_for(TorrentStatsState::Initializing { paused: false });
        initializing.finished = true;
        initializing.total_bytes = 100;
        assert_eq!(map_state(&initializing), TorrentState::Seeding);
    }

    // ---------------------------------------------------------------------
    // to_torrent_status.
    // ---------------------------------------------------------------------

    #[test]
    fn to_torrent_status_maps_every_field() {
        let mut details = details_for(HASH);
        details.name = Some("Movie Title".to_string());
        details.output_folder = "/downloads/Movie Title".to_string();
        details.files = Some(vec![
            file(&["Movie Title", "disk1.iso"], 1000),
            file(&["Movie Title", "sample.srt"], 200),
        ]);
        let mut stats = stats_for(TorrentStatsState::Live);
        stats.progress_bytes = 600;
        stats.total_bytes = 1200;
        stats.file_progress = vec![600, 0];
        stats.live = Some(LiveStats {
            // librqbit's `Speed` carries MiB/s (`Speed::mbps`); its
            // `as_bytes()` conversion multiplies by 1024 * 1024, so the
            // values below mean 1 MiB/s and 0.5 MiB/s (asserted below as
            // 1024 * 1024 and 512 * 1024 bytes/s).
            download_speed: 1.0.into(),
            upload_speed: 0.5.into(),
            ..LiveStats::default()
        });

        let status = to_torrent_status(&details, &stats).expect("status must be valid");

        assert_eq!(status.info_hash, HASH);
        assert_eq!(status.name, "Movie Title");
        assert_eq!(status.progress, 0.5);
        assert_eq!(status.state, TorrentState::Downloading);
        assert_eq!(status.download_rate_bps, 1024 * 1024);
        assert_eq!(status.upload_rate_bps, 512 * 1024);
        assert_eq!(status.total_size_bytes, 1200);
        assert_eq!(status.progress_bytes, 600);
        assert_eq!(status.files.len(), 2);
        assert_eq!(status.files[0].index, 0);
        assert_eq!(status.files[0].path, "Movie Title/disk1.iso");
        assert_eq!(status.files[0].size_bytes, 1000);
        assert_eq!(status.files[0].progress, 0.6);
        assert_eq!(status.files[1].index, 1);
        assert_eq!(status.files[1].path, "Movie Title/sample.srt");
        assert_eq!(status.files[1].size_bytes, 200);
        assert_eq!(status.files[1].progress, 0.0);
    }

    #[test]
    fn info_hash_is_normalized_to_lowercase() {
        // R4a: contract output `infoHash` is always lowercase, regardless of
        // the case of the incoming value.
        let details = details_for("ABCDEF0123456789ABCDEF0123456789ABCDEF01");
        let status = to_torrent_status(&details, &stats_for(TorrentStatsState::Live))
            .expect("status must be valid");
        assert_eq!(status.info_hash, "abcdef0123456789abcdef0123456789abcdef01");
    }

    #[test]
    fn name_falls_back_to_output_folder_basename_then_hash() {
        // Explicit name wins.
        let mut details = details_for(HASH);
        details.name = Some("Explicit".to_string());
        details.output_folder = "/downloads/somewhere".to_string();
        let status = to_torrent_status(&details, &stats_for(TorrentStatsState::Live))
            .expect("status must be valid");
        assert_eq!(status.name, "Explicit");

        // No name -> basename of output_folder (POSIX separators).
        let mut details = details_for(HASH);
        details.output_folder = "/downloads/Movie Title".to_string();
        let status = to_torrent_status(&details, &stats_for(TorrentStatsState::Live))
            .expect("status must be valid");
        assert_eq!(status.name, "Movie Title");

        // No name -> basename of output_folder (Windows separators).
        let mut details = details_for(HASH);
        details.output_folder = "C:\\downloads\\Movie Title".to_string();
        let status = to_torrent_status(&details, &stats_for(TorrentStatsState::Live))
            .expect("status must be valid");
        assert_eq!(status.name, "Movie Title");

        // No name and no usable folder -> the info hash itself.
        let details = details_for(HASH);
        let status = to_torrent_status(&details, &stats_for(TorrentStatsState::Live))
            .expect("status must be valid");
        assert_eq!(status.name, HASH);
    }

    #[test]
    fn empty_name_string_falls_back_like_a_missing_name() {
        // R7 carry (task 2 review): an EMPTY-STRING name counts as
        // unusable exactly like `None` - `resolve_name`'s filter continues
        // the fallback chain (output_folder basename -> info hash) instead
        // of erroring or yielding an empty name. The explicit-name and
        // None-name cases are pinned by
        // name_falls_back_to_output_folder_basename_then_hash; this test
        // pins the `Some("")` branch.
        // Empty name -> basename of output_folder.
        let mut details = details_for(HASH);
        details.name = Some(String::new());
        details.output_folder = "/downloads/Movie Title".to_string();
        let status = to_torrent_status(&details, &stats_for(TorrentStatsState::Live))
            .expect("status must be valid");
        assert_eq!(status.name, "Movie Title");

        // Empty name and no usable folder -> the info hash itself.
        let mut details = details_for(HASH);
        details.name = Some(String::new());
        let status = to_torrent_status(&details, &stats_for(TorrentStatsState::Live))
            .expect("status must be valid");
        assert_eq!(status.name, HASH);
    }

    #[test]
    fn progress_is_zero_without_total_and_clamped_to_one() {
        // total_bytes == 0 -> progress 0 even if progress_bytes > 0.
        let mut stats = stats_for(TorrentStatsState::Live);
        stats.progress_bytes = 50;
        stats.total_bytes = 0;
        let status = to_torrent_status(&details_for(HASH), &stats).expect("status must be valid");
        assert_eq!(status.progress, 0.0);

        // progress_bytes > total_bytes -> clamped to 1.0.
        let mut stats = stats_for(TorrentStatsState::Live);
        stats.progress_bytes = 150;
        stats.total_bytes = 100;
        let status = to_torrent_status(&details_for(HASH), &stats).expect("status must be valid");
        assert_eq!(status.progress, 1.0);
    }

    #[test]
    fn initializing_check_progress_does_not_leak_as_download_progress() {
        // KZ (PR #28 review): librqbit's `Initializing` stats report the
        // check-phase counter (`checked_bytes`) as `progress_bytes`, and
        // `initial_check` increments it BEFORE reading each piece - a fresh
        // empty download dir transiently shows full "progress" (this exact
        // leak failed the offline CI test: PR #28). The mapping must report
        // 0 download bytes while `Initializing` - paused AND unpaused - for
        // BOTH `progress` and `progressBytes`.
        let mut stats = stats_for(TorrentStatsState::Initializing { paused: false });
        stats.progress_bytes = 16; // checked_bytes leaked by librqbit
        stats.total_bytes = 16;
        let status = to_torrent_status(&details_for(HASH), &stats).expect("status must be valid");
        assert_eq!(status.state, TorrentState::Checking);
        assert_eq!(status.progress_bytes, 0);
        assert_eq!(status.progress, 0.0);

        let mut paused = stats_for(TorrentStatsState::Initializing { paused: true });
        paused.progress_bytes = 16;
        paused.total_bytes = 16;
        let status = to_torrent_status(&details_for(HASH), &paused).expect("status must be valid");
        assert_eq!(status.state, TorrentState::Paused);
        assert_eq!(status.progress_bytes, 0);
        assert_eq!(status.progress, 0.0);

        // The same bytes in a `Live` state ARE real download progress and
        // must map unchanged.
        let mut live = stats_for(TorrentStatsState::Live);
        live.progress_bytes = 16;
        live.total_bytes = 16;
        let status = to_torrent_status(&details_for(HASH), &live).expect("status must be valid");
        assert_eq!(status.state, TorrentState::Downloading);
        assert_eq!(status.progress_bytes, 16);
        assert_eq!(status.progress, 1.0);
    }

    #[test]
    fn rates_are_zero_without_live_stats() {
        let stats = stats_for(TorrentStatsState::Live);
        let status = to_torrent_status(&details_for(HASH), &stats).expect("status must be valid");
        assert_eq!(status.download_rate_bps, 0);
        assert_eq!(status.upload_rate_bps, 0);
    }

    #[test]
    fn missing_files_map_to_empty_vec() {
        let details = details_for(HASH);
        let status = to_torrent_status(&details, &stats_for(TorrentStatsState::Live))
            .expect("status must be valid");
        assert!(status.files.is_empty());
    }

    #[test]
    fn zero_length_file_has_zero_progress_and_missing_entries_default_to_zero() {
        let mut details = details_for(HASH);
        details.files = Some(vec![file(&["a"], 0), file(&["b"], 100)]);
        let mut stats = stats_for(TorrentStatsState::Live);
        // Only one entry for two files: file_progress[1] is missing.
        stats.file_progress = vec![7];

        let status = to_torrent_status(&details, &stats).expect("status must be valid");
        assert_eq!(status.files[0].progress, 0.0); // length == 0
        assert_eq!(status.files[1].progress, 0.0); // missing entry -> 0
    }

    #[test]
    fn per_file_progress_above_one_fails_validation() {
        // R7 carry (task 2 review): per-file progress is NOT clamped (only
        // the overall progress is, in `to_torrent_status`); an out-of-range
        // `file_progress` entry makes the assembled status fail the
        // contract's `TorrentFile` validation (progress must be within
        // 0..=1), which `to_torrent_status` reports as an internal
        // invariant violation -> `EngineFailure::invalid_input`. Safety net
        // pinning the CURRENT semantics.
        let mut details = details_for(HASH);
        details.files = Some(vec![file(&["payload.bin"], 100)]);
        let mut stats = stats_for(TorrentStatsState::Live);
        stats.total_bytes = 100;
        stats.progress_bytes = 100;
        stats.file_progress = vec![150]; // 150 / 100 = 1.5 > 1.0

        let failure = to_torrent_status(&details, &stats).expect_err("validation must fail");
        assert_eq!(failure.code, EngineErrorCode::InvalidInput);
        assert!(
            failure.message.contains("internal invariant violation"),
            "message must flag the invariant violation, got: {}",
            failure.message
        );
        assert!(
            failure.message.contains("progress must be within 0..=1"),
            "message must carry the contract validation error, got: {}",
            failure.message
        );
    }

    #[test]
    fn validate_failure_maps_to_invalid_input_engine_failure() {
        // An infoHash that is not 40 hex characters fails the contract's
        // TorrentStatus::validate(); that is an internal invariant violation,
        // reported as EngineFailure::invalid_input.
        let details = details_for("not-a-valid-infohash");
        let stats = stats_for(TorrentStatsState::Live);
        let failure = to_torrent_status(&details, &stats).expect_err("validation must fail");
        assert_eq!(failure.code, EngineErrorCode::InvalidInput);
        assert!(
            failure.message.contains("infoHash"),
            "message must carry the validation error, got: {}",
            failure.message
        );
    }

    #[test]
    fn status_state_follows_map_state() {
        let paused = stats_for(TorrentStatsState::Paused);
        let status = to_torrent_status(&details_for(HASH), &paused).expect("status must be valid");
        assert_eq!(status.state, TorrentState::Paused);

        let mut seeding = stats_for(TorrentStatsState::Live);
        seeding.finished = true;
        let status = to_torrent_status(&details_for(HASH), &seeding).expect("status must be valid");
        assert_eq!(status.state, TorrentState::Seeding);
    }
}
