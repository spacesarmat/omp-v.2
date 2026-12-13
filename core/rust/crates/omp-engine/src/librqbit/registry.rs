//! Registry from info hashes to librqbit torrent ids (plan Phase 5, task 4).
//!
//! [`HashRegistry`] avoids parsing `Id20` and works with fastresume ids: ids
//! may change between sessions, while the info hash is stable. The registry
//! is rebuilt from `api_torrent_list` on every list/status operation.

use std::collections::HashMap;

use librqbit::api::TorrentDetailsResponse;

/// Maps info hashes (lowercase hex) to librqbit torrent ids.
///
/// The registry avoids parsing `Id20` and works with fastresume ids: ids may
/// change between sessions, while the info hash is stable. Rebuild it from
/// `api_torrent_list` on every list/status operation - N is small, so the
/// rebuild cost is acceptable.
#[derive(Debug)]
pub struct HashRegistry(HashMap<String, usize>);

impl HashRegistry {
    /// Builds the registry from the `torrents` slice of an
    /// `api_torrent_list` response (`TorrentListResponse::torrents`).
    ///
    /// Keys are lowercase hex (ruling R4a). Entries with `id: None` are
    /// skipped (ruling R9): there is nothing to register - a
    /// `HashMap<String, usize>` cannot express "torrent without id".
    /// Duplicate hashes cannot occur within one session (same infoHash = one
    /// torrent); if one appears anyway, the last write wins.
    pub fn from_list(torrents: &[TorrentDetailsResponse]) -> Self {
        let mut map = HashMap::with_capacity(torrents.len());
        for torrent in torrents {
            // R9: skip entries without an id - nothing to register.
            if let Some(id) = torrent.id {
                // R4a: keys are lowercase hex.
                map.insert(torrent.info_hash.to_ascii_lowercase(), id);
            }
        }
        Self(map)
    }

    /// Returns the librqbit id for `info_hash`, or `None` if unknown.
    ///
    /// The input is normalized to lowercase (ruling R4a), so lookups are
    /// case-insensitive with respect to the stored lowercase keys.
    pub fn get(&self, info_hash: &str) -> Option<usize> {
        self.0.get(&info_hash.to_ascii_lowercase()).copied()
    }
}

#[cfg(test)]
mod tests {
    use librqbit::api::TorrentDetailsResponse;

    use crate::librqbit::registry::HashRegistry;

    /// Valid 40-character lowercase-hex info hash.
    const HASH_A: &str = "0123456789abcdef0123456789abcdef01234567";
    /// Another valid 40-character lowercase-hex info hash.
    const HASH_B: &str = "fedcba9876543210fedcba9876543210fedcba98";

    /// Synthetic [`TorrentDetailsResponse`] with the given id/info hash and
    /// minimal metadata. Named `details_for` (not `details`) so test bodies
    /// can bind a local `details` without shadowing the ctor.
    fn details_for(id: Option<usize>, info_hash: &str) -> TorrentDetailsResponse {
        TorrentDetailsResponse {
            id,
            info_hash: info_hash.to_string(),
            name: None,
            output_folder: String::new(),
            total_pieces: 0,
            files: None,
            stats: None,
        }
    }

    // -----------------------------------------------------------------
    // from_list / get / miss.
    // -----------------------------------------------------------------

    #[test]
    fn from_list_registers_ids_and_get_returns_them() {
        let torrents = vec![details_for(Some(0), HASH_A), details_for(Some(7), HASH_B)];
        let registry = HashRegistry::from_list(&torrents);
        assert_eq!(registry.get(HASH_A), Some(0));
        assert_eq!(registry.get(HASH_B), Some(7));
    }

    #[test]
    fn get_returns_none_for_unknown_hash() {
        let registry = HashRegistry::from_list(&[details_for(Some(0), HASH_A)]);
        assert_eq!(registry.get(HASH_B), None);
        assert_eq!(
            registry.get("0000000000000000000000000000000000000000"),
            None
        );

        // Empty list -> empty registry.
        let empty = HashRegistry::from_list(&[]);
        assert_eq!(empty.get(HASH_A), None);
    }

    // -----------------------------------------------------------------
    // Lowercase keys (ruling R4a).
    // -----------------------------------------------------------------

    #[test]
    fn keys_are_stored_lowercase() {
        // R4a: from_list lowercases info_hash on insert.
        let torrents = vec![details_for(
            Some(3),
            "ABCDEF0123456789ABCDEF0123456789ABCDEF01",
        )];
        let registry = HashRegistry::from_list(&torrents);
        assert_eq!(
            registry.get("abcdef0123456789abcdef0123456789abcdef01"),
            Some(3)
        );
    }

    #[test]
    fn uppercase_query_finds_lowercase_key() {
        // R4a: get also lowercases its input — an uppercase query finds the
        // lowercase key (case-insensitive comparison against request.infoHash).
        let torrents = vec![details_for(Some(5), HASH_A)];
        let registry = HashRegistry::from_list(&torrents);
        let upper = HASH_A.to_ascii_uppercase();
        assert_eq!(registry.get(&upper), Some(5));
    }

    // -----------------------------------------------------------------
    // Duplicates: last-write-wins.
    // -----------------------------------------------------------------

    #[test]
    fn duplicate_hashes_are_last_write_wins() {
        // Duplicate hashes cannot occur within one session (same infoHash =
        // one torrent), but from_list must be deterministic if one appears:
        // the last entry wins.
        let torrents = vec![details_for(Some(1), HASH_A), details_for(Some(2), HASH_A)];
        let registry = HashRegistry::from_list(&torrents);
        assert_eq!(registry.get(HASH_A), Some(2));
    }

    // -----------------------------------------------------------------
    // R9: entries without id are skipped.
    // -----------------------------------------------------------------

    #[test]
    fn entries_without_id_are_skipped() {
        // R9: from_list skips entries with id: None — nothing to register
        // (HashMap<String, usize> cannot express "no id"). Other entries are
        // unaffected.
        let torrents = vec![details_for(None, HASH_A), details_for(Some(4), HASH_B)];
        let registry = HashRegistry::from_list(&torrents);
        assert_eq!(registry.get(HASH_A), None);
        assert_eq!(registry.get(HASH_B), Some(4));
    }
}
