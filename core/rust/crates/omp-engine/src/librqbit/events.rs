//! Event derivation from consecutive snapshot pairs (plan Phase 5, task 3).
//!
//! [`derive_events`] is a pure function (no I/O, no async, no global state)
//! that diffs two consecutive lists of contract [`TorrentStatus`]es and
//! yields the contract [`EngineEvent`]s for the engine-manager event bridge.
//!
//! The TypeScript event bridge (`core/engine-manager/src/event-bridge.ts`,
//! task 12) mirrors these rules. The mirroring is manual: any change to the
//! derivation rules must be applied to the TS bridge as well, and the two
//! implementations must stay in sync.
//!
//! `EngineStopped` is NOT derived here: the lifecycle branch of the TS
//! event bridge emits it (once per ready->stopped transition).

use crate::models::{EngineEvent, TorrentStatus};

/// Derives the contract [`EngineEvent`]s for the transition between two
/// consecutive snapshots ([`TorrentStatus`] lists).
///
/// Pure function: no I/O, no async, no global state.
///
/// Rules (verbatim from the task brief; priority order matters):
///
/// 1. hash in curr, not in prev -> [`EngineEvent::TorrentAdded`] with
///    `infoHash` and `name` from the curr entry; when the new entry is
///    already at `progress >= 1.0` (finished before the first poll saw it),
///    a [`EngineEvent::TorrentCompleted`] for the same hash follows in the
///    phase-2 order (Kg, PR #28 review);
/// 2. hash in both, `curr.progress >= 1.0 && prev.progress < 1.0` ->
///    [`EngineEvent::TorrentCompleted`] with `infoHash` and `name`
///    (completed is derived from the final state, not from the transition -
///    design line 219);
/// 3. hash in both, `curr.progress > prev.progress` and not completed ->
///    [`EngineEvent::TorrentProgress`] with `infoHash`, `progress` and
///    `downloadRateBps` from the curr entry;
/// 4. hash in prev, not in curr - no event (the contract has no removal
///    event);
/// 5. order: ALL [`EngineEvent::TorrentAdded`] first, then per-curr
///    progress/completed in `curr` order.
///
/// `EngineStopped` is NOT derived here - the lifecycle bridge (task 12) emits
/// it.
///
/// # Hash comparison
///
/// Input hashes are contract strings already normalized to lowercase
/// upstream (the [`to_torrent_status`](crate::librqbit::state_map::to_torrent_status)
/// mapping, ruling R4a), so membership and prev/curr matching use exact
/// string equality.
///
/// # Mirroring
///
/// The TS event bridge (`core/engine-manager/src/event-bridge.ts`,
/// `deriveEvents`) mirrors these rules manually: any change here must be
/// applied there as well, and vice versa, so the two implementations stay
/// in sync.
pub fn derive_events(prev: &[TorrentStatus], curr: &[TorrentStatus]) -> Vec<EngineEvent> {
    let mut events = Vec::new();

    // Rule 1 (and rule 5, phase 1): every hash in curr but not in prev is a
    // new torrent -> TorrentAdded, in curr order.
    for status in curr {
        if !prev.iter().any(|other| other.info_hash == status.info_hash) {
            events.push(EngineEvent::TorrentAdded {
                info_hash: status.info_hash.clone(),
                name: status.name.clone(),
            });
        }
    }

    // Rules 2-3 (and rule 5, phase 2): hashes present in both snapshots, in
    // curr order. Rule 4 needs no loop of its own: a hash only in prev
    // simply yields no event here (the contract has no removal event).
    for status in curr {
        let Some(previous) = prev
            .iter()
            .find(|other| other.info_hash == status.info_hash)
        else {
            // New torrent: rule 1 already emitted its TorrentAdded (phase 1
            // above). Kg (PR #28 review): if it ALSO finished before the
            // first poll saw it (progress >= 1.0), emit the completion here
            // too - later snapshots see the hash at 1.0 in both and would
            // never derive it (rule 2 requires prev.progress < 1.0), and the
            // phase-2 position keeps the rule-5 order (all Added first, then
            // completed/progress in curr order).
            if status.progress >= 1.0 {
                events.push(EngineEvent::TorrentCompleted {
                    info_hash: status.info_hash.clone(),
                    name: status.name.clone(),
                });
            }
            continue;
        };
        // Rule 2: completed is derived from the FINAL state (curr.progress
        // >= 1.0 while prev.progress < 1.0), not from the transition itself
        // (design line 219).
        if status.progress >= 1.0 && previous.progress < 1.0 {
            events.push(EngineEvent::TorrentCompleted {
                info_hash: status.info_hash.clone(),
                name: status.name.clone(),
            });
        } else if status.progress > previous.progress {
            // Rule 3: growth without completion -> TorrentProgress carrying
            // the current download rate.
            events.push(EngineEvent::TorrentProgress {
                info_hash: status.info_hash.clone(),
                progress: status.progress,
                download_rate_bps: status.download_rate_bps,
            });
        }
    }

    events
}

#[cfg(test)]
mod tests {
    use crate::librqbit::events::derive_events;
    use crate::models::{EngineEvent, TorrentState, TorrentStatus};

    /// 40-character lowercase-hex info hashes (valid per the contract's
    /// `is_hex40` rule), one per test torrent.
    const HASH_A: &str = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
    const HASH_B: &str = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
    const HASH_C: &str = "cccccccccccccccccccccccccccccccccccccccc";

    /// Synthetic contract [`TorrentStatus`] with zero rates; the name is
    /// derived from the info hash so assertions stay short.
    fn status(info_hash: &str, progress: f64) -> TorrentStatus {
        status_with_rate(info_hash, progress, 0)
    }

    /// Like [`status`], with an explicit `downloadRateBps` - used to verify
    /// that progress events carry the CURRENT download rate.
    fn status_with_rate(info_hash: &str, progress: f64, download_rate_bps: u64) -> TorrentStatus {
        TorrentStatus {
            info_hash: info_hash.to_string(),
            name: format!("torrent-{info_hash}"),
            progress,
            state: TorrentState::Downloading,
            download_rate_bps,
            upload_rate_bps: 0,
            total_size_bytes: 1000,
            progress_bytes: (progress * 1000.0) as u64,
            files: Vec::new(),
        }
    }

    /// Case 1: empty snapshots -> no events.
    #[test]
    fn empty_snapshots_derive_no_events() {
        assert!(derive_events(&[], &[]).is_empty());
    }

    /// Case 2 (rule 1): a hash only in curr -> TorrentAdded.
    #[test]
    fn new_hash_in_curr_derives_torrent_added() {
        let curr = vec![status(HASH_A, 0.0)];
        assert_eq!(
            derive_events(&[], &curr),
            vec![EngineEvent::TorrentAdded {
                info_hash: HASH_A.to_string(),
                name: format!("torrent-{HASH_A}"),
            }]
        );
    }

    /// Case 3 (rule 3): progress growth -> TorrentProgress carrying the
    /// current download rate (2048), not the previous one (100).
    #[test]
    fn progress_growth_derives_torrent_progress_with_current_rate() {
        let prev = vec![status_with_rate(HASH_A, 0.25, 100)];
        let curr = vec![status_with_rate(HASH_A, 0.5, 2048)];
        assert_eq!(
            derive_events(&prev, &curr),
            vec![EngineEvent::TorrentProgress {
                info_hash: HASH_A.to_string(),
                progress: 0.5,
                download_rate_bps: 2048,
            }]
        );
    }

    /// Case 4: identical snapshots -> no events. Also covers "completed is
    /// derived from the final state, not the transition": two snapshots both
    /// at 1.0 yield no Completed event (rule 2 requires prev.progress < 1.0).
    #[test]
    fn identical_snapshots_derive_no_events() {
        let downloading = vec![status(HASH_A, 0.5)];
        assert!(derive_events(&downloading, &downloading).is_empty());

        let completed = vec![status(HASH_A, 1.0)];
        assert!(derive_events(&completed, &completed).is_empty());
    }

    /// Case 5 (rule 2): transition into the final state -> TorrentCompleted.
    #[test]
    fn transition_to_completed_derives_torrent_completed() {
        let prev = vec![status(HASH_A, 0.99)];
        let curr = vec![status(HASH_A, 1.0)];
        assert_eq!(
            derive_events(&prev, &curr),
            vec![EngineEvent::TorrentCompleted {
                info_hash: HASH_A.to_string(),
                name: format!("torrent-{HASH_A}"),
            }]
        );
    }

    /// Case 6 (rules 3+4): several torrents at once. A hash only in prev
    /// (removed) produces NO event - the contract has no removal event.
    #[test]
    fn multiple_torrents_derive_events_per_hash_and_skip_removals() {
        // prev: A (0.5), B (0.25); curr: A (0.75), C (0.0). B is removed.
        let prev = vec![status(HASH_A, 0.5), status(HASH_B, 0.25)];
        let curr = vec![status(HASH_A, 0.75), status(HASH_C, 0.0)];
        assert_eq!(
            derive_events(&prev, &curr),
            vec![
                // Rule 1: C is new -> Added ...
                EngineEvent::TorrentAdded {
                    info_hash: HASH_C.to_string(),
                    name: format!("torrent-{HASH_C}"),
                },
                // ... first (rule 5); rule 3: A progressed. B is gone -> no
                // event for it at all (rule 4).
                EngineEvent::TorrentProgress {
                    info_hash: HASH_A.to_string(),
                    progress: 0.75,
                    download_rate_bps: 0,
                },
            ]
        );
    }

    /// Case 7 (rule 5): ALL TorrentAdded first, then per-curr
    /// progress/completed in curr order. The new torrent C sits in the
    /// MIDDLE of curr, so a single-pass implementation (which would emit
    /// Completed(A) before Added(C)) fails this test.
    #[test]
    fn all_added_events_come_before_progress_and_completed() {
        // prev: A (0.9), B (0.5); curr order: A (1.0 -> completed),
        // C (0.0 -> added), B (0.6 -> progress).
        let prev = vec![status(HASH_A, 0.9), status(HASH_B, 0.5)];
        let curr = vec![
            status(HASH_A, 1.0),
            status(HASH_C, 0.0),
            status(HASH_B, 0.6),
        ];
        assert_eq!(
            derive_events(&prev, &curr),
            vec![
                EngineEvent::TorrentAdded {
                    info_hash: HASH_C.to_string(),
                    name: format!("torrent-{HASH_C}"),
                },
                EngineEvent::TorrentCompleted {
                    info_hash: HASH_A.to_string(),
                    name: format!("torrent-{HASH_A}"),
                },
                EngineEvent::TorrentProgress {
                    info_hash: HASH_B.to_string(),
                    progress: 0.6,
                    download_rate_bps: 0,
                },
            ]
        );
    }

    /// Case 8 (rule 1 + Kg, PR #28 review): a torrent that finished before
    /// the first poll ever saw it (new hash at progress 1.0) derives
    /// TorrentAdded AND TorrentCompleted - the completion AFTER all added
    /// events (rule 5 order). Without this, later snapshots (1.0 in both)
    /// would never derive the completion (rule 2 needs prev.progress < 1.0).
    #[test]
    fn new_hash_already_completed_derives_added_then_completed() {
        // curr order: A (0.5 -> added only), B (1.0 -> added + completed),
        // C (0.0 -> added only). Expected: all three Added first, then
        // Completed(B).
        let curr = vec![
            status(HASH_A, 0.5),
            status(HASH_B, 1.0),
            status(HASH_C, 0.0),
        ];
        assert_eq!(
            derive_events(&[], &curr),
            vec![
                EngineEvent::TorrentAdded {
                    info_hash: HASH_A.to_string(),
                    name: format!("torrent-{HASH_A}"),
                },
                EngineEvent::TorrentAdded {
                    info_hash: HASH_B.to_string(),
                    name: format!("torrent-{HASH_B}"),
                },
                EngineEvent::TorrentAdded {
                    info_hash: HASH_C.to_string(),
                    name: format!("torrent-{HASH_C}"),
                },
                EngineEvent::TorrentCompleted {
                    info_hash: HASH_B.to_string(),
                    name: format!("torrent-{HASH_B}"),
                },
            ]
        );
    }
}
