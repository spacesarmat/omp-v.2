package userdata

// Migration 0006 (CodeRabbit PR #52 CR1, owner decision 2026-12-16):
// before task 4.6 the server accepted arbitrary string keys, so a direct-API
// write could store an upper-case infohash next to the canonical lowercase
// one (the shipped clients always normalize, task 2.6). The migration
// consolidates those legacy rows: lowercase every hash and merge duplicate
// groups deterministically. This test seeds the anomaly states, RE-APPLIES
// the migration file (which TestMain already applied to the empty schema -
// proving the re-run is safe), and asserts the merged end state plus the
// post-4.6 push path on top of it.

import (
	"context"
	"os"
	"path/filepath"
	"testing"

	"github.com/google/uuid"
)

// Case hashes (distinct from hashA/B/C so no test can collide).
const (
	migUpA = "AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA" // loser (upper)
	migLoA = "aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa" // survivor (canonical)
	migUpB = "BBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBBB" // solo upper -> renamed
	migLoB = "bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb"
	migLoC = "cccccccccccccccccccccccccccccccccccccccc" // tombstoned survivor (canonical)
	migUpC = "CCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCCC" // loser (upper, live)
	migLoD = "dddddddddddddddddddddddddddddddddddddddd" // clean control
	migLoE = "eeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeeee" // singleton TOMBSTONED (round 2)
	migLoF = "9999999999999999999999999999999999999999" // singleton live (round 2 control)
)

func seedTorrentRow(t *testing.T, account uuid.UUID, infohash, title string, size int64, deleted bool, seq int64) {
	t.Helper()
	if _, err := testPool.Exec(context.Background(),
		`INSERT INTO torrents (account_id, infohash, title, size_bytes, added_at, deleted, seq)
		 VALUES ($1, $2, $3, $4, now(), $5, $6)`,
		account, infohash, title, size, deleted, seq); err != nil {
		t.Fatalf("seed torrent %s: %v", infohash, err)
	}
}

func seedLinkRow(t *testing.T, account uuid.UUID, infohash, mediaType string, tmdbID int, fileIndex int, preferred, deleted bool, seq int64) {
	t.Helper()
	if _, err := testPool.Exec(context.Background(),
		`INSERT INTO torrent_media_links
		 (account_id, infohash, media_type, tmdb_id, season, episode, file_index, preferred, added_at, deleted, seq)
		 VALUES ($1, $2, $3, $4, 0, 0, $5, $6, now(), $7, $8)`,
		account, infohash, mediaType, tmdbID, fileIndex, preferred, deleted, seq); err != nil {
		t.Fatalf("seed link %s/%s/%d: %v", infohash, mediaType, tmdbID, err)
	}
}

func torrentRowCount(t *testing.T, account uuid.UUID) int {
	t.Helper()
	var n int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM torrents WHERE account_id = $1`, account).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func linkRowCount(t *testing.T, account uuid.UUID) int {
	t.Helper()
	var n int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM torrent_media_links WHERE account_id = $1`, account).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

func requireNoTorrentRow(t *testing.T, account uuid.UUID, infohash string) {
	t.Helper()
	var n int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM torrents WHERE account_id = $1 AND infohash = $2`,
		account, infohash).Scan(&n); err != nil {
		t.Fatal(err)
	}
	if n != 0 {
		t.Fatalf("torrent %s still present after the merge", infohash)
	}
}

func TestMigration0006CanonicalizesInfohash(t *testing.T) {
	ctx := context.Background()
	acc1 := uuid.New() // merge + rename + preferred-preserving dedup
	acc2 := uuid.New() // tombstoned survivor: re-pointed links get tombstoned
	acc3 := uuid.New() // clean control: the migration is a no-op

	defer func() {
		for _, a := range []uuid.UUID{acc1, acc2, acc3} {
			if _, err := testPool.Exec(context.Background(),
				`DELETE FROM torrent_media_links WHERE account_id = $1`, a); err != nil {
				t.Errorf("cleanup links: %v", err)
			}
			if _, err := testPool.Exec(context.Background(),
				`DELETE FROM torrents WHERE account_id = $1`, a); err != nil {
				t.Errorf("cleanup torrents: %v", err)
			}
		}
	}()

	// acc1: duplicate group (upper loser seq 1, canonical survivor seq 2 -
	// the canonical row wins regardless of seq), a solo upper-case torrent,
	// and a link identity collision across the two group members where the
	// LOSER side carries preferred=true (the merge must not drop it).
	seedTorrentRow(t, acc1, migUpA, "Upper", 100, false, 1)
	seedTorrentRow(t, acc1, migLoA, "Lower", 200, false, 2)
	seedTorrentRow(t, acc1, migUpB, "SoloUpper", 300, false, 3)
	seedLinkRow(t, acc1, migUpA, "movie", 10, 0, true, false, 4)
	seedLinkRow(t, acc1, migLoA, "movie", 10, 0, false, false, 5)
	seedLinkRow(t, acc1, migUpB, "tv", 20, 1, true, false, 6)

	// acc2: the canonical row is TOMBSTONED and a late upper-case row is
	// live - the survivor stays dead and the re-pointed links follow it.
	seedTorrentRow(t, acc2, migLoC, "Dead", 100, true, 1)
	seedTorrentRow(t, acc2, migUpC, "Late", 200, false, 2)
	seedLinkRow(t, acc2, migUpC, "movie", 30, 0, false, false, 3)

	// acc3: clean lowercase data - must survive untouched.
	seedTorrentRow(t, acc3, migLoD, "Clean", 100, false, 1)
	seedLinkRow(t, acc3, migLoD, "movie", 40, 0, true, false, 2)

	// Re-apply the migration on top of the seeded anomalies (TestMain
	// already applied it to the empty schema; the re-run must be safe).
	sqlBytes, err := os.ReadFile(filepath.Join("..", "..", "migrations", "0006_canonical_infohash.sql"))
	if err != nil {
		t.Fatalf("read migration 0006: %v", err)
	}
	if _, err := testPool.Exec(ctx, string(sqlBytes)); err != nil {
		t.Fatalf("re-apply migration 0006: %v", err)
	}

	// acc1: the group merged onto the canonical row; the loser is gone.
	if n := torrentRowCount(t, acc1); n != 2 {
		t.Fatalf("acc1 torrents = %d, want 2 (canonical survivor + renamed solo)", n)
	}
	title, size, _, conflict, deleted, _ := torrentRow(t, acc1, migLoA)
	if title != "Lower" || size != 200 || conflict || deleted {
		t.Fatalf("acc1 survivor = (%q, %d, conflict=%v, deleted=%v), want (Lower, 200, false, false)",
			title, size, conflict, deleted)
	}
	requireNoTorrentRow(t, acc1, migUpA)
	// The solo upper-case torrent was renamed, metadata preserved.
	title, size, _, _, _, _ = torrentRow(t, acc1, migLoB)
	if title != "SoloUpper" || size != 300 {
		t.Fatalf("acc1 renamed solo = (%q, %d), want (SoloUpper, 300)", title, size)
	}
	requireNoTorrentRow(t, acc1, migUpB)

	// Links: the collision collapsed keeping the preferred row (re-pointed
	// to the canonical hash); the solo link was renamed.
	if n := linkRowCount(t, acc1); n != 2 {
		t.Fatalf("acc1 links = %d, want 2 (deduped collision + renamed solo)", n)
	}
	preferred, ldeleted, _ := linkRow(t, acc1, migLoA, "movie", 10, 0, 0)
	if !preferred || ldeleted {
		t.Fatalf("acc1 merged link = (preferred=%v, deleted=%v), want (true, false)", preferred, ldeleted)
	}
	preferred, ldeleted, _ = linkRow(t, acc1, migLoB, "tv", 20, 0, 0)
	if !preferred || ldeleted {
		t.Fatalf("acc1 renamed link = (preferred=%v, deleted=%v), want (true, false)", preferred, ldeleted)
	}

	// acc2: the dead canonical row survived; the late live row is gone and
	// its re-pointed link was tombstoned with it.
	if n := torrentRowCount(t, acc2); n != 1 {
		t.Fatalf("acc2 torrents = %d, want 1 (the tombstoned canonical survivor)", n)
	}
	title, _, _, _, deleted, _ = torrentRow(t, acc2, migLoC)
	if title != "Dead" || !deleted {
		t.Fatalf("acc2 survivor = (%q, deleted=%v), want (Dead, true)", title, deleted)
	}
	requireNoTorrentRow(t, acc2, migUpC)
	_, ldeleted, _ = linkRow(t, acc2, migLoC, "movie", 30, 0, 0)
	if !ldeleted {
		t.Fatal("acc2 re-pointed link is live under a tombstoned survivor, want deleted=true")
	}

	// acc3: untouched.
	title, _, _, _, _, _ = torrentRow(t, acc3, migLoD)
	if title != "Clean" {
		t.Fatalf("acc3 torrent = %q, want Clean", title)
	}
	preferred, ldeleted, _ = linkRow(t, acc3, migLoD, "movie", 40, 0, 0)
	if !preferred || ldeleted {
		t.Fatalf("acc3 link = (preferred=%v, deleted=%v), want (true, false)", preferred, ldeleted)
	}

	// The FK was re-added: exactly one foreign key on the links table, and
	// it still rejects a link without its parent torrent.
	var fkCount int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM pg_constraint
		 WHERE conrelid = 'torrent_media_links'::regclass AND contype = 'f'`).Scan(&fkCount); err != nil {
		t.Fatal(err)
	}
	if fkCount != 1 {
		t.Fatalf("torrent_media_links foreign keys = %d, want exactly 1", fkCount)
	}
	if _, err := testPool.Exec(ctx,
		`INSERT INTO torrent_media_links
		 (account_id, infohash, media_type, tmdb_id, season, episode, added_at, seq)
		 VALUES ($1, $2, 'movie', 99, 0, 0, now(), 999999999)`,
		uuid.New(), migLoD); err == nil {
		t.Fatal("link without a parent torrent was accepted - the FK gate is gone")
	}

	// The post-4.6 push path works on the merged state: an upper-case key
	// normalizes to the canonical row and merges (identical metadata).
	svc := newSvc(t)
	resp, err := svc.Push(ctx, acc1, PushRequest{Ops: []PushOp{
		torrentOp(uuid.NewString(), migUpA, torrentFields("Lower", 200), "add"),
	}})
	if err != nil {
		t.Fatalf("push over merged state: %v", err)
	}
	if r := resp.Results[0]; r.Status != "applied" {
		t.Fatalf("post-migration push = %+v, want applied (normalized merge)", r)
	}
	if n := torrentRowCount(t, acc1); n != 2 {
		t.Fatalf("acc1 torrents after push = %d, want 2 (no row was recreated)", n)
	}
}

// TestMigration0006TombstonesLinksUnderSingletonDeletedTorrent covers the
// CodeRabbit PR #52 round-2 finding: the duplicate-group repair (step 4) is
// scoped to HAVING count(*) > 1, so a SOLO deleted torrent kept its live
// links. The base upsert had no parent check or cascade, and a cross-device
// ordering (a link write queued before the delete, pushed after it) could
// store a live link under an already-deleted torrent; bootstrap then
// delivered it as live. Step 6b tombstones EVERY live link whose parent
// torrent is deleted, after the hash rename. Live parents are untouched.
func TestMigration0006TombstonesLinksUnderSingletonDeletedTorrent(t *testing.T) {
	ctx := context.Background()
	acc := uuid.New()

	defer func() {
		for _, q := range []string{
			`DELETE FROM torrent_media_links WHERE account_id = $1`,
			`DELETE FROM torrents WHERE account_id = $1`,
		} {
			if _, err := testPool.Exec(ctx, q, acc); err != nil {
				t.Errorf("cleanup: %v", err)
			}
		}
	}()

	// A solo TOMBSTONED torrent with a live link (the anomaly) and a solo
	// LIVE torrent with a live link (control - must stay live).
	seedTorrentRow(t, acc, migLoE, "DeadSolo", 100, true, 1)
	seedLinkRow(t, acc, migLoE, "movie", 50, 0, false, false, 2)
	seedTorrentRow(t, acc, migLoF, "LiveSolo", 200, false, 3)
	seedLinkRow(t, acc, migLoF, "movie", 60, 0, true, false, 4)

	// Re-apply the migration on top of the seeded anomaly (TestMain already
	// applied it to the empty schema; the re-run must be safe).
	sqlBytes, err := os.ReadFile(filepath.Join("..", "..", "migrations", "0006_canonical_infohash.sql"))
	if err != nil {
		t.Fatalf("read migration 0006: %v", err)
	}
	if _, err := testPool.Exec(ctx, string(sqlBytes)); err != nil {
		t.Fatalf("re-apply migration 0006: %v", err)
	}

	_, ldeleted, _ := linkRow(t, acc, migLoE, "movie", 50, 0, 0)
	if !ldeleted {
		t.Fatal("link under a solo deleted torrent stayed live, want deleted=true (step 6b)")
	}
	_, ldeleted, _ = linkRow(t, acc, migLoF, "movie", 60, 0, 0)
	if ldeleted {
		t.Fatal("link under a live torrent was tombstoned, want deleted=false (step 6b must not touch live parents)")
	}
	// The repair touches links only: the solo torrent keeps its own flags.
	_, _, _, _, deleted, _ := torrentRow(t, acc, migLoE)
	if !deleted {
		t.Fatal("solo deleted torrent lost its tombstone")
	}
	_, _, _, _, deleted, _ = torrentRow(t, acc, migLoF)
	if deleted {
		t.Fatal("solo live torrent was tombstoned")
	}
}
