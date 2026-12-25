package userdata

// Task 4.6 (plan 2026-12-15 «Торренты и дубликаты»): infohash validation and
// normalization (ADR-019 decision 1: canonical form is 40-char lowercase hex;
// upper-case hex is normalized, NOT rejected), per-op field validation
// (title 1-300, sizeBytes >= 0, fileIndex >= 0, category free-form string -
// the client TorrServer model carries no category enumeration, owner open
// question p.4), the metadata-conflict contract (ADR-019 decision 6 / spec
// «Дубликаты торрентов»: TORRENT_METADATA_MISMATCH, server values preserved,
// metadataConflict=true), the torrent-delete cascade over torrent_media_links,
// the preferred demotion (spec rule 7 / ADR-019: preferred resolved by seq),
// and the grep gate pinning that the backend never calls the external torrent
// client (plan: «удаление не вызывает TorrServer - grep-гейт»).

import (
	"context"
	"io/fs"
	"math"
	"os"
	"path/filepath"
	"strings"
	"sync"
	"testing"
	"time"

	"github.com/google/uuid"
)

// Distinct canonical (lowercase 40-hex) infohashes for the 4.6 tests; the
// accounts are random UUIDs per test, so these never collide across tests.
const (
	hashA = "0123456789abcdef0123456789abcdef01234567"
	hashB = "abcdef0123456789abcdef0123456789abcdef01"
	hashC = "ffffffffffffffffffffffffffffffffffffffff"
)

func torrentOp(opID, infohash string, fields map[string]any, intent string) PushOp {
	return PushOp{OpID: opID, Entity: "torrent", EntityKey: infohash, Intent: intent, Fields: fields}
}

func torrentLinkOp(opID, infohash, mediaType string, tmdbID, season, episode int, fields map[string]any, intent string) PushOp {
	return PushOp{
		OpID:      opID,
		Entity:    "torrentMediaLinks",
		EntityKey: composite(infohash, mediaType, tmdbID, season, episode),
		Intent:    intent,
		Fields:    fields,
	}
}

func torrentFields(title string, sizeBytes float64) map[string]any {
	return map[string]any{"title": title, "sizeBytes": sizeBytes, "addedAt": float64(1)}
}

func linkFields(fileIndex int, preferred bool) map[string]any {
	return map[string]any{"fileIndex": float64(fileIndex), "preferred": preferred, "addedAt": float64(1)}
}

// torrentRow reads one stored torrent row (fresh connection state after push).
func torrentRow(t *testing.T, account uuid.UUID, infohash string) (title string, size int64, category *string, conflict, deleted bool, seq int64) {
	t.Helper()
	err := testPool.QueryRow(context.Background(),
		`SELECT title, size_bytes, category, metadata_conflict, deleted, seq
		 FROM torrents WHERE account_id = $1 AND infohash = $2`,
		account, infohash).Scan(&title, &size, &category, &conflict, &deleted, &seq)
	if err != nil {
		t.Fatalf("read torrent %s: %v", infohash, err)
	}
	return
}

// linkRow reads one stored media link row.
func linkRow(t *testing.T, account uuid.UUID, infohash, mediaType string, tmdbID, season, episode int) (preferred bool, deleted bool, seq int64) {
	t.Helper()
	err := testPool.QueryRow(context.Background(),
		`SELECT preferred, deleted, seq FROM torrent_media_links
		 WHERE account_id = $1 AND infohash = $2 AND media_type = $3 AND tmdb_id = $4 AND season = $5 AND episode = $6`,
		account, infohash, mediaType, tmdbID, season, episode).Scan(&preferred, &deleted, &seq)
	if err != nil {
		t.Fatalf("read link %s/%s/%d: %v", infohash, mediaType, tmdbID, err)
	}
	return
}

func countTorrents(t *testing.T, account uuid.UUID) int {
	t.Helper()
	var n int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM torrents WHERE account_id = $1`, account).Scan(&n); err != nil {
		t.Fatal(err)
	}
	return n
}

// ---- infohash normalization and merge (ADR-019 decision 1-2) ----

// Upper-case hex is the same canonical form normalized: the server stores the
// lowercase key and an identical add merges into ONE record (no duplicate).
func TestTorrentInfohashNormalizedAndMerged(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	upper := strings.ToUpper(hashA)
	op := torrentOp(uuid.NewString(), upper, torrentFields("T", 100), "add")
	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{op}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "applied" {
		t.Fatalf("upper-case infohash add = %+v, want applied (normalization, not rejection)", r)
	}
	title, _, _, _, _, _ := torrentRow(t, account, hashA)
	if title != "T" {
		t.Fatalf("stored title = %q, want T", title)
	}
	var storedKey string
	if err := testPool.QueryRow(ctx,
		`SELECT infohash FROM torrents WHERE account_id = $1`, account).Scan(&storedKey); err != nil {
		t.Fatal(err)
	}
	if storedKey != hashA {
		t.Fatalf("stored infohash = %q, want the canonical lowercase %q", storedKey, hashA)
	}

	// Identical add of the same infohash (lowercase): merges into the same
	// record - one row, applied, no conflict. The server is a plain upsert
	// (a fresh seq per op), unlike the sim's revision-less identical merge;
	// the plan's acceptance is «ОДНА запись, оба opId applied, дублей нет».
	op2 := torrentOp(uuid.NewString(), hashA, torrentFields("T", 100), "add")
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{op2}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "applied" {
		t.Fatalf("identical add = %+v, want applied (merge)", r)
	}
	if n := countTorrents(t, account); n != 1 {
		t.Fatalf("torrent rows = %d, want 1 (merge, no duplicate)", n)
	}

	// A link op with the upper-case infohash in its composite key is
	// normalized too - the FK to the lowercase torrent row is satisfied.
	lop := torrentLinkOp(uuid.NewString(), upper, "movie", 550, 0, 0, linkFields(0, false), "add")
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{lop}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "applied" {
		t.Fatalf("upper-case link add = %+v, want applied", r)
	}
	var linkKey string
	if err := testPool.QueryRow(ctx,
		`SELECT infohash FROM torrent_media_links WHERE account_id = $1`, account).Scan(&linkKey); err != nil {
		t.Fatal(err)
	}
	if linkKey != hashA {
		t.Fatalf("stored link infohash = %q, want %q", linkKey, hashA)
	}
}

// Noncanonical infohashes (wrong length, non-hex, base32-shaped) are rejected
// per-op with ENTITY_UNKNOWN (spec rule 7); valid ops in the same batch still
// commit (the batch is never rolled back by one bad key).
func TestTorrentNoncanonicalInfohashRejectedPerOp(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	bad := []string{
		"abc123",           // too short
		hashA[:39],         // 39 chars
		hashA + "0",        // 41 chars
		"deadbeefinfohash", // 16 chars, non-hex chars
		"0123456789abcdef0123456789abcdef0123456g", // 40 chars, non-hex
		"MFRLGLLSJNHSQW2LO0E1JN7V5V5V5V5V",         // 32 chars, base32-shaped
	}
	ops := make([]PushOp, 0, len(bad)+1)
	for _, key := range bad {
		ops = append(ops, torrentOp(uuid.NewString(), key, torrentFields("T", 1), "add"))
	}
	goodKey := hashB
	ops = append(ops, torrentOp(uuid.NewString(), goodKey, torrentFields("Good", 2), "add"))
	// A link op whose infohash part is noncanonical must be rejected too.
	ops = append(ops, torrentLinkOp(uuid.NewString(), "abc123", "movie", 550, 0, 0, linkFields(0, false), "add"))

	resp, err := svc.Push(ctx, account, PushRequest{Ops: ops})
	if err != nil {
		t.Fatalf("push with bad infohashes: %v", err)
	}
	if len(resp.Results) != len(ops) {
		t.Fatalf("results = %d, want %d", len(resp.Results), len(ops))
	}
	for i, r := range resp.Results[:len(bad)] {
		if r.Status != "rejected" || r.Code != CodeEntityUnknown {
			t.Fatalf("bad infohash %q = %+v, want rejected %s", bad[i], r, CodeEntityUnknown)
		}
	}
	if r := resp.Results[len(bad)]; r.Status != "applied" {
		t.Fatalf("valid op in the same batch = %+v, want applied", r)
	}
	if r := resp.Results[len(bad)+1]; r.Status != "rejected" || r.Code != CodeEntityUnknown {
		t.Fatalf("bad link infohash = %+v, want rejected %s", r, CodeEntityUnknown)
	}
	if n := countTorrents(t, account); n != 1 {
		t.Fatalf("torrent rows = %d, want 1 (only the valid op committed)", n)
	}
}

// ---- field validation (plan task 4.6: title 1-300, sizeBytes >= 0, ----
// ---- fileIndex >= 0, category free-form string) ----

func TestTorrentFieldValidationPerOp(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	type badCase struct {
		name string
		op   PushOp
		code string
	}
	cases := []badCase{
		{"empty title", torrentOp(uuid.NewString(), hashA, torrentFields("", 100), "add"), CodeTorrentTitleInvalid},
		{"blank title", torrentOp(uuid.NewString(), hashA, torrentFields("   ", 100), "add"), CodeTorrentTitleInvalid},
		{"non-string title", torrentOp(uuid.NewString(), hashA, map[string]any{"title": float64(5), "sizeBytes": float64(100)}, "add"), CodeTorrentTitleInvalid},
		{"missing title", torrentOp(uuid.NewString(), hashA, map[string]any{"sizeBytes": float64(100)}, "add"), CodeTorrentTitleInvalid},
		{"title over 300 runes", torrentOp(uuid.NewString(), hashA, torrentFields(strings.Repeat("я", 301), 100), "add"), CodeTorrentTitleInvalid},
		{"negative size", torrentOp(uuid.NewString(), hashA, torrentFields("T", -1), "add"), CodeTorrentSizeInvalid},
		{"fractional size", torrentOp(uuid.NewString(), hashA, torrentFields("T", 1.5), "add"), CodeTorrentSizeInvalid},
		{"non-number size", torrentOp(uuid.NewString(), hashA, map[string]any{"title": "T", "sizeBytes": "100"}, "add"), CodeTorrentSizeInvalid},
		{"non-string category", torrentOp(uuid.NewString(), hashA, map[string]any{"title": "T", "sizeBytes": float64(100), "category": float64(7)}, "add"), CodeTorrentCategoryInvalid},
		{"negative fileIndex", torrentLinkOp(uuid.NewString(), hashA, "movie", 550, 0, 0, linkFields(-1, false), "add"), CodeTorrentFileIndexInvalid},
		{"fractional fileIndex", torrentLinkOp(uuid.NewString(), hashA, "movie", 550, 0, 0, map[string]any{"fileIndex": 1.5, "preferred": false}, "add"), CodeTorrentFileIndexInvalid},
		// NOTE: delete ops are validated for STORAGE SAFETY only (missing /
		// NUL / out-of-range values that would abort the batch), not for the
		// create rules (title length) - see TestTorrentDeleteOpsValidateFieldsPerOp
		// and TestTorrentDeleteAllowsLegacyLongTitle. A valid delete is
		// covered by the good-case below and the cascade test.
	}
	ops := make([]PushOp, 0, len(cases)+2)
	for _, c := range cases {
		ops = append(ops, c.op)
	}
	// Valid boundary cases that MUST apply: a 300-rune title, a 0 sizeBytes,
	// a free-form category, a 0 fileIndex link, and a delete with no data.
	goodTorrent := torrentOp(uuid.NewString(), hashB, torrentFields(strings.Repeat("T", 300), 0), "add")
	goodTorrent.Fields["category"] = "movies" // free-form string: no allowlist
	goodLink := torrentLinkOp(uuid.NewString(), hashB, "movie", 550, 0, 0, linkFields(0, false), "add")
	delOp := torrentOp(uuid.NewString(), hashC, torrentFields("Gone", 7), "")
	delOp.Deleted = ptr(true)
	ops = append(ops, goodTorrent, goodLink, delOp)

	resp, err := svc.Push(ctx, account, PushRequest{Ops: ops})
	if err != nil {
		t.Fatalf("push: %v", err)
	}
	for i, c := range cases {
		r := resp.Results[i]
		if r.Status != "rejected" || r.Code != c.code {
			t.Fatalf("%s = %+v, want rejected %s", c.name, r, c.code)
		}
	}
	base := len(cases)
	if r := resp.Results[base]; r.Status != "applied" {
		t.Fatalf("300-rune title / 0 size / free-form category = %+v, want applied", r)
	}
	if r := resp.Results[base+1]; r.Status != "applied" {
		t.Fatalf("fileIndex 0 link = %+v, want applied", r)
	}
	if r := resp.Results[base+2]; r.Status != "applied" {
		t.Fatalf("valid delete = %+v, want applied", r)
	}
	// The bad ops wrote nothing.
	if n := countTorrents(t, account); n != 2 {
		t.Fatalf("torrent rows = %d, want 2 (only the valid adds)", n)
	}
}

// ---- metadata conflict (ADR-019 decision 6, spec «Дубликаты торрентов») ----

func TestTorrentMetadataMismatchConflict(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	// Device A adds the torrent.
	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		torrentOp(uuid.NewString(), hashA, torrentFields("T", 100), "add"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("initial add = %+v, want applied", resp.Results[0])
	}

	// Device B adds the SAME infohash with a different title: conflict,
	// server values preserved, metadataConflict raised.
	conflictOp := torrentOp(uuid.NewString(), hashA, torrentFields("T2", 100), "add")
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{conflictOp}})
	if err != nil {
		t.Fatal(err)
	}
	r := resp.Results[0]
	if r.Status != "conflict" || r.Code != CodeTorrentMetadataMismatch {
		t.Fatalf("mismatched add = %+v, want conflict %s", r, CodeTorrentMetadataMismatch)
	}
	if r.Server["title"] != "T" {
		t.Fatalf("conflict server title = %v, want the preserved %q", r.Server["title"], "T")
	}
	if toNum(r.Server["sizeBytes"]) != 100 {
		t.Fatalf("conflict server sizeBytes = %v, want 100", r.Server["sizeBytes"])
	}
	if flag, _ := r.Server["metadataConflict"].(bool); !flag {
		t.Fatalf("conflict server metadataConflict = %v, want true", r.Server["metadataConflict"])
	}
	title, size, _, conflict, deleted, seqAfterFirst := torrentRow(t, account, hashA)
	if title != "T" || size != 100 || !conflict || deleted {
		t.Fatalf("stored row = (%q, %d, conflict=%v, deleted=%v), want (T, 100, true, false)", title, size, conflict, deleted)
	}
	if seqAfterFirst <= 1 {
		t.Fatalf("flag bump seq = %d, want a fresh seq", seqAfterFirst)
	}
	// Revision binding (ADR-019 amendment): the mismatch response carries
	// the winner's seq so the client can bind a later ackMetadataConflict op.
	if got := toNum(r.Server["seq"]); got != seqAfterFirst {
		t.Fatalf("mismatch response seq = %d, want the row seq %d", got, seqAfterFirst)
	}

	// Idempotence: a second conflicting add (different opId) conflicts again
	// WITHOUT bumping seq again (the flag is already set - one revision).
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		torrentOp(uuid.NewString(), hashA, torrentFields("T3", 100), "add"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "conflict" || r.Code != CodeTorrentMetadataMismatch {
		t.Fatalf("repeat conflict = %+v, want conflict %s", r, CodeTorrentMetadataMismatch)
	}
	_, _, _, conflict, _, seqAfterRepeat := torrentRow(t, account, hashA)
	if !conflict || seqAfterRepeat != seqAfterFirst {
		t.Fatalf("repeat conflict state = (conflict=%v, seq=%d), want (true, %d) - no bump", conflict, seqAfterRepeat, seqAfterFirst)
	}

	// A sizeBytes mismatch conflicts too (plan acceptance), and the server
	// size is preserved.
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		torrentOp(uuid.NewString(), hashA, torrentFields("T", 200), "add"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "conflict" || r.Code != CodeTorrentMetadataMismatch {
		t.Fatalf("size mismatch = %+v, want conflict %s", r, CodeTorrentMetadataMismatch)
	}
	_, size, _, _, _, _ = torrentRow(t, account, hashA)
	if size != 100 {
		t.Fatalf("stored size = %d, want the preserved 100", size)
	}

	// An update intent with different metadata conflicts as well (ADR-019
	// decision 6 carries no intent qualifier; the server value is preserved).
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		torrentOp(uuid.NewString(), hashA, torrentFields("Renamed", 100), "update"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "conflict" || r.Code != CodeTorrentMetadataMismatch {
		t.Fatalf("update-intent mismatch = %+v, want conflict %s", r, CodeTorrentMetadataMismatch)
	}

	// Identical synced metadata on a live row merges (applied, no conflict).
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		torrentOp(uuid.NewString(), hashA, torrentFields("T", 100), "add"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "applied" {
		t.Fatalf("identical add over live row = %+v, want applied (merge)", r)
	}

	// Category rule: both sides carry a category and they differ -> conflict;
	// one side absent -> no conflict (client rule, torrents.ts upsertTorrent).
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		func() PushOp {
			op := torrentOp(uuid.NewString(), hashB, torrentFields("X", 1), "add")
			op.Fields["category"] = "movies"
			return op
		}(),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("category add = %+v, want applied", resp.Results[0])
	}
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		func() PushOp {
			op := torrentOp(uuid.NewString(), hashB, torrentFields("X", 1), "add")
			op.Fields["category"] = "series"
			return op
		}(),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "conflict" || r.Code != CodeTorrentMetadataMismatch {
		t.Fatalf("category mismatch = %+v, want conflict %s", r, CodeTorrentMetadataMismatch)
	}
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		torrentOp(uuid.NewString(), hashB, torrentFields("X", 1), "add"), // no category
	}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "applied" {
		t.Fatalf("absent-category add = %+v, want applied (no category conflict)", r)
	}

	// Revive: no conflict check - a revival overwrites the fields and resets
	// the flag (client sends metadataConflict:false, addedAt=now).
	delOp := torrentOp(uuid.NewString(), hashA, torrentFields("T", 100), "")
	delOp.Deleted = ptr(true)
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{delOp}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("delete for revive test = %+v, want applied", resp.Results[0])
	}
	var tombstoneSeq int64
	if err := testPool.QueryRow(ctx,
		`SELECT seq FROM torrents WHERE account_id = $1 AND infohash = $2`, account, hashA).
		Scan(&tombstoneSeq); err != nil {
		t.Fatal(err)
	}
	reviveOp := torrentOp(uuid.NewString(), hashA, map[string]any{
		"title": "R", "sizeBytes": float64(500), "addedAt": float64(2), "metadataConflict": false,
	}, "add")
	reviveOp.Revive = ptr(true)
	reviveOp.BaseSeq = ptr(tombstoneSeq)
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{reviveOp}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "applied" {
		t.Fatalf("revive with changed fields = %+v, want applied (no conflict on revival)", r)
	}
	title, size, _, conflict, deleted, _ = torrentRow(t, account, hashA)
	if title != "R" || size != 500 || conflict || deleted {
		t.Fatalf("revived row = (%q, %d, conflict=%v, deleted=%v), want (R, 500, false, false)", title, size, conflict, deleted)
	}
}

// ---- delete cascade (plan task 4.6: tombstone torrents И связанные links ----
// ---- в одной tx; revive снимает tombstone торрента, но не links) ----

func TestTorrentDeleteCascadesMediaLinks(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	ops := []PushOp{
		torrentOp(uuid.NewString(), hashA, torrentFields("A", 100), "add"),
		torrentLinkOp(uuid.NewString(), hashA, "movie", 550, 0, 0, linkFields(0, false), "add"),
		torrentLinkOp(uuid.NewString(), hashA, "tv", 100, 1, 2, linkFields(1, false), "add"),
		torrentOp(uuid.NewString(), hashB, torrentFields("B", 200), "add"),
		torrentLinkOp(uuid.NewString(), hashB, "movie", 550, 0, 0, linkFields(0, true), "add"),
	}
	resp, err := svc.Push(ctx, account, PushRequest{Ops: ops})
	if err != nil {
		t.Fatal(err)
	}
	for i, r := range resp.Results {
		if r.Status != "applied" {
			t.Fatalf("seed op %d = %+v, want applied", i, r)
		}
	}
	_, _, linkSeq1 := linkRow(t, account, hashA, "movie", 550, 0, 0)
	_, _, linkSeq2 := linkRow(t, account, hashA, "tv", 100, 1, 2)
	_, _, otherSeq := linkRow(t, account, hashB, "movie", 550, 0, 0)

	// Delete the torrent: the cascade tombstones ALL its live links in the
	// same transaction, each with a fresh seq (pull must deliver them).
	delOp := torrentOp(uuid.NewString(), hashA, torrentFields("A", 100), "")
	delOp.Deleted = ptr(true)
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{delOp}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "applied" {
		t.Fatalf("torrent delete = %+v, want applied", r)
	}
	_, _, _, _, torrentDeleted, _ := torrentRow(t, account, hashA)
	if !torrentDeleted {
		t.Fatal("torrent not tombstoned by the delete op")
	}
	_, d1, s1 := linkRow(t, account, hashA, "movie", 550, 0, 0)
	_, d2, s2 := linkRow(t, account, hashA, "tv", 100, 1, 2)
	if !d1 || !d2 {
		t.Fatalf("cascade: link deleted flags = (%v, %v), want (true, true)", d1, d2)
	}
	if s1 <= linkSeq1 || s2 <= linkSeq2 {
		t.Fatalf("cascade: link seqs = (%d, %d), want fresh seqs > (%d, %d)", s1, s2, linkSeq1, linkSeq2)
	}
	// The other torrent's link is untouched (same row, same seq).
	otherPreferred2, otherDeleted2, otherSeq2 := linkRow(t, account, hashB, "movie", 550, 0, 0)
	if otherDeleted2 || !otherPreferred2 || otherSeq2 != otherSeq {
		t.Fatalf("unrelated link = (preferred=%v, deleted=%v, seq=%d), want (true, false, %d) untouched",
			otherPreferred2, otherDeleted2, otherSeq2, otherSeq)
	}

	// NOTE: the shipped client's removeTorrent also queues explicit
	// link-delete ops after the torrent delete. Those are redundant once the
	// server cascade has tombstoned the links, and resolving them idempotently
	// over a tombstone (instead of TOMBSTONED) is a separate contract change -
	// out of the 4.6 acceptance scope (the plan requires the server-side
	// cascade only). Recorded as a follow-up; not asserted here.

	// Revive the torrent: the tombstone lifts, but the links stay tombstoned
	// until explicit link revivals (client re-links with baseSeq).
	_, _, _, _, _, torrentSeq := torrentRow(t, account, hashA)
	reviveOp := torrentOp(uuid.NewString(), hashA, torrentFields("A", 100), "add")
	reviveOp.Revive = ptr(true)
	reviveOp.BaseSeq = ptr(torrentSeq)
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{reviveOp}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "applied" {
		t.Fatalf("torrent revive = %+v, want applied", r)
	}
	_, _, _, _, torrentDeletedAfter, _ := torrentRow(t, account, hashA)
	if torrentDeletedAfter {
		t.Fatal("revive did not lift the torrent tombstone")
	}
	_, d1After, _ := linkRow(t, account, hashA, "movie", 550, 0, 0)
	_, d2After, _ := linkRow(t, account, hashA, "tv", 100, 1, 2)
	if !d1After || !d2After {
		t.Fatalf("torrent revive must NOT auto-revive links: deleted flags = (%v, %v), want both still tombstoned (true, true)", d1After, d2After)
	}

	// Explicit link revival binds to the tombstone seq (rule 11).
	linkRevive := torrentLinkOp(uuid.NewString(), hashA, "movie", 550, 0, 0, linkFields(0, false), "add")
	linkRevive.Revive = ptr(true)
	linkRevive.BaseSeq = ptr(s1)
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{linkRevive}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "applied" {
		t.Fatalf("link revive = %+v, want applied", r)
	}
	_, d1Final, _ := linkRow(t, account, hashA, "movie", 550, 0, 0)
	if d1Final {
		t.Fatal("explicit link revive did not lift the link tombstone")
	}

	// Pull delivers the cascade tombstone that was NOT explicitly revived:
	// pull returns each row's CURRENT state at its latest seq (one revision
	// per row), so the tv link - tombstoned by the cascade and never revived -
	// arrives as a deletion at the cascade's fresh seq s2. The torrent and the
	// movie link were revived (live) afterwards, so the pull delivers their
	// live state, not tombstones.
	pull, err := svc.Pull(ctx, account, 0, 100, 0)
	if err != nil {
		t.Fatal(err)
	}
	var sawTvLinkTomb bool
	for _, ch := range pull.Changes {
		if ch.Entity == "torrentMediaLinks" && ch.Deleted &&
			strings.Contains(ch.EntityKey, hashA) {
			sawTvLinkTomb = true
			if ch.Seq != s2 {
				t.Fatalf("cascaded tv-link tombstone seq = %d, want the cascade seq %d", ch.Seq, s2)
			}
		}
	}
	if !sawTvLinkTomb {
		t.Fatal("pull from 0 did not deliver the cascaded tv-link tombstone")
	}
}

// ---- preferred demotion (spec rule 7 / ADR-019: preferred by seq) ----

func TestTorrentLinkPreferredDemotion(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	// Two torrents for the SAME media (allowed, ADR-019 decision 3), each
	// with a link; the second one is the preferred variant.
	ops := []PushOp{
		torrentOp(uuid.NewString(), hashA, torrentFields("A", 100), "add"),
		torrentOp(uuid.NewString(), hashB, torrentFields("B", 200), "add"),
		torrentLinkOp(uuid.NewString(), hashA, "movie", 550, 0, 0, linkFields(0, false), "add"),
		torrentLinkOp(uuid.NewString(), hashB, "movie", 550, 0, 0, linkFields(0, true), "add"),
		// A third torrent on ANOTHER media with a preferred link: demotion
		// must stay scoped to the media.
		torrentOp(uuid.NewString(), hashC, torrentFields("C", 300), "add"),
		torrentLinkOp(uuid.NewString(), hashC, "tv", 999, 0, 0, linkFields(0, true), "add"),
	}
	resp, err := svc.Push(ctx, account, PushRequest{Ops: ops})
	if err != nil {
		t.Fatal(err)
	}
	for i, r := range resp.Results {
		if r.Status != "applied" {
			t.Fatalf("seed op %d = %+v, want applied", i, r)
		}
	}

	// Exact-duplicate link add (identical synced fields): idempotent, one row.
	dup := torrentLinkOp(uuid.NewString(), hashA, "movie", 550, 0, 0, linkFields(0, false), "add")
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{dup}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "applied" {
		t.Fatalf("exact-duplicate link add = %+v, want applied (idempotent)", r)
	}
	var linkRows int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM torrent_media_links WHERE account_id = $1 AND infohash = $2 AND media_type = 'movie' AND tmdb_id = 550`,
		account, hashA).Scan(&linkRows); err != nil {
		t.Fatal(err)
	}
	if linkRows != 1 {
		t.Fatalf("duplicate link rows = %d, want 1", linkRows)
	}

	// Committing preferred=true on link A demotes the other live preferred
	// link for the same media (link B), at a LATER seq - preferred resolved
	// by seq (ADR-019). Links on other media keep their preferred flag.
	prefOp := torrentLinkOp(uuid.NewString(), hashA, "movie", 550, 0, 0, linkFields(0, true), "update")
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{prefOp}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "applied" {
		t.Fatalf("preferred commit = %+v, want applied", r)
	}
	prefA, _, seqA := linkRow(t, account, hashA, "movie", 550, 0, 0)
	prefB, _, seqB := linkRow(t, account, hashB, "movie", 550, 0, 0)
	prefC, _, _ := linkRow(t, account, hashC, "tv", 999, 0, 0)
	if !prefA {
		t.Fatal("link A preferred lost after its own preferred commit")
	}
	if prefB {
		t.Fatal("link B still preferred after link A committed preferred=true (demotion missing)")
	}
	if seqB <= seqA {
		t.Fatalf("demotion seq %d <= preferred seq %d, want the demotion at a later seq", seqB, seqA)
	}
	if !prefC {
		t.Fatal("link C (other media) was demoted - demotion must be media-scoped")
	}

	// Re-committing the same preferred=true is stable (no flip-flop), and a
	// preferred=false commit demotes nobody.
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		torrentLinkOp(uuid.NewString(), hashA, "movie", 550, 0, 0, linkFields(0, true), "update"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("preferred re-commit = %+v, want applied", resp.Results[0])
	}
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		torrentLinkOp(uuid.NewString(), hashB, "movie", 550, 0, 0, linkFields(0, false), "update"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("preferred=false commit = %+v, want applied", resp.Results[0])
	}
	prefA2, _, _ := linkRow(t, account, hashA, "movie", 550, 0, 0)
	prefB2, _, _ := linkRow(t, account, hashB, "movie", 550, 0, 0)
	prefC2, _, _ := linkRow(t, account, hashC, "tv", 999, 0, 0)
	if !prefA2 || prefB2 || !prefC2 {
		t.Fatalf("after stable re-commits: A=%v B=%v C=%v, want (true, false, true)", prefA2, prefB2, prefC2)
	}
}

// ---- concurrent pushes of one infohash (plan risk: two parallel tx) ----

// Two devices adding the same infohash concurrently serialize on the
// per-account advisory lock: ONE record, both opIds applied. The server is a
// plain upsert, so the two ops land at DIFFERENT seqs (the sim returns the
// current seq for an identical add without a second revision - the accepted
// deviation is recorded in the spec update).
func TestConcurrentTorrentSameInfohashPush(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	op1 := torrentOp(uuid.NewString(), hashA, torrentFields("T", 100), "add")
	op2 := torrentOp(uuid.NewString(), hashA, torrentFields("T", 100), "add")

	const n = 2
	results := make([]PushResultItem, n)
	errs := make([]error, n)
	var wg sync.WaitGroup
	for i, op := range []PushOp{op1, op2} {
		wg.Add(1)
		go func(i int, op PushOp) {
			defer wg.Done()
			resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{op}})
			if err != nil {
				errs[i] = err
				return
			}
			results[i] = resp.Results[0]
		}(i, op)
	}
	done := make(chan struct{})
	go func() { wg.Wait(); close(done) }()
	select {
	case <-done:
	case <-time.After(30 * time.Second):
		t.Fatal("concurrent torrent push did not finish (advisory lock deadlock?)")
	}
	for i := range errs {
		if errs[i] != nil {
			t.Fatalf("push %d: %v", i, errs[i])
		}
	}
	if results[0].Status != "applied" || results[1].Status != "applied" {
		t.Fatalf("results = %+v, want both applied", results)
	}
	if n := countTorrents(t, account); n != 1 {
		t.Fatalf("torrent rows = %d, want 1 (no duplicate for the same infohash)", n)
	}
	if results[0].Seq == results[1].Seq {
		t.Fatalf("both ops share seq %d, want distinct applied seqs (plain upsert)", results[0].Seq)
	}
}

// ---- TorrServer grep gate (plan task 4.6: «удаление не вызывает TorrServer») ----

// The backend must never contain the external torrent client: library removal
// is an OMP-library action only (ADR-019 decision 11). Production Go sources
// (non-test) are scanned for any case-insensitive mention; test files may
// name it in comments.
//
// ADR-033 (owner-approved 2026-12-25) adds the sanctioned exception: the
// opt-in LAN discovery bridge (metadata only, no client/engine). Its files
// are allowlisted below; the gate still forbids any TorrServer mention
// anywhere else in backend production code.
func TestBackendProductionCodeHasNoTorrServerClient(t *testing.T) {
	backendRoot := filepath.Clean(filepath.Join("..", ".."))
	// ADR-033 bridge surface: the bridge package, its endpoint file and the
	// composition root that wires them (TORRSERVER_MDNS env, adapter, main).
	allowedByADR033 := func(rel string) bool {
		return strings.HasPrefix(rel, filepath.Join("internal", "mdnsbridge")+string(filepath.Separator)) ||
			rel == filepath.Join("internal", "userdata", "torrserver_instances.go") ||
			strings.HasPrefix(rel, filepath.Join("cmd", "omp-server")+string(filepath.Separator))
	}
	var hits []string
	err := filepath.WalkDir(backendRoot, func(path string, d fs.DirEntry, err error) error {
		if err != nil {
			return err
		}
		if d.IsDir() {
			if name := d.Name(); name == ".git" || name == "node_modules" {
				return fs.SkipDir
			}
			return nil
		}
		if !strings.HasSuffix(path, ".go") || strings.HasSuffix(path, "_test.go") {
			return nil
		}
		rel, relErr := filepath.Rel(backendRoot, path)
		if relErr != nil {
			rel = path
		}
		if allowedByADR033(rel) {
			return nil
		}
		content, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if strings.Contains(strings.ToLower(string(content)), "torrserver") {
			hits = append(hits, rel)
		}
		return nil
	})
	if err != nil {
		t.Fatal(err)
	}
	if len(hits) > 0 {
		t.Fatalf("backend production code references the external torrent client: %v", hits)
	}
}

// ---- numeric column bounds (Greptile PR #52 G1/G2, CodeRabbit PR #52) ----

// Wire numbers decode as float64: a JSON whole number representable in
// float64 but beyond the storage column (size_bytes bigint, file_index int4)
// would make PostgreSQL fail the whole batch. The validators bound-check with
// an EXCLUSIVE upper bound - sizeBytes < 2^63, fileIndex < 2^31 - so the op
// is rejected per-op and the rest of the batch commits.
func TestTorrentOutOfRangeNumbersRejectedPerOp(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	twoPow63 := math.Pow(2, 63) // exactly representable in float64
	ops := []PushOp{
		torrentOp(uuid.NewString(), hashA, torrentFields("Far", 1e300), "add"),
		torrentOp(uuid.NewString(), hashB, map[string]any{
			"title": "Overflow", "sizeBytes": twoPow63, "addedAt": float64(1),
		}, "add"),
		torrentOp(uuid.NewString(), hashC, torrentFields("Above int64", 1e19), "add"),
		torrentOp(uuid.NewString(), hashC, torrentFields("Within int64", 8e18), "add"),
		torrentLinkOp(uuid.NewString(), hashC, "movie", 10, 0, 0, map[string]any{
			// fileIndex 2^31: representable in float64, beyond int4 max.
			"fileIndex": float64(2147483648), "preferred": false, "addedAt": float64(1),
		}, "add"),
		torrentLinkOp(uuid.NewString(), hashC, "tv", 11, 0, 0,
			linkFields(2147483647, true), "add"), // int4 max: valid
	}
	resp, err := svc.Push(ctx, account, PushRequest{Ops: ops})
	if err != nil {
		t.Fatalf("mixed batch must survive per-op rejections: %v", err)
	}
	if len(resp.Results) != len(ops) {
		t.Fatalf("results = %d, want %d", len(resp.Results), len(ops))
	}
	wantStatus := []string{"rejected", "rejected", "rejected", "applied", "rejected", "applied"}
	wantCodes := []string{
		CodeTorrentSizeInvalid, CodeTorrentSizeInvalid, CodeTorrentSizeInvalid, "",
		CodeTorrentFileIndexInvalid, "",
	}
	for i, r := range resp.Results {
		if r.Status != wantStatus[i] || r.Code != wantCodes[i] {
			t.Fatalf("op %d result = (%q, %q), want (%q, %q)",
				i, r.Status, r.Code, wantStatus[i], wantCodes[i])
		}
	}
	if n := countTorrents(t, account); n != 1 {
		t.Fatalf("torrents = %d, want 1 (only the in-range add)", n)
	}
	_, size, _, _, _, _ := torrentRow(t, account, hashC)
	if size != 8000000000000000000 {
		t.Fatalf("stored sizeBytes = %d, want 8000000000000000000", size)
	}
	var fileIndex int
	if err := testPool.QueryRow(ctx,
		`SELECT file_index FROM torrent_media_links
		 WHERE account_id = $1 AND infohash = $2 AND media_type = 'tv' AND tmdb_id = 11`,
		account, hashC).Scan(&fileIndex); err != nil {
		t.Fatalf("read stored link: %v", err)
	}
	if fileIndex != 2147483647 {
		t.Fatalf("stored fileIndex = %d, want 2147483647", fileIndex)
	}
	var rejectedLinks int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM torrent_media_links
		 WHERE account_id = $1 AND infohash = $2 AND media_type = 'movie'`,
		account, hashC).Scan(&rejectedLinks); err != nil {
		t.Fatal(err)
	}
	if rejectedLinks != 0 {
		t.Fatalf("out-of-range fileIndex op created %d link rows, want 0", rejectedLinks)
	}
}

// ---- NUL bytes in strings (CodeRabbit PR #52) ----

// PostgreSQL text cannot store NUL (invalid byte sequence): an unchecked NUL
// in title or category would fail the write and abort the WHOLE batch instead
// of a per-op rejection. Both string validators must reject NUL before the
// upsert; every other storable string stays unrestricted.
func TestTorrentNulStringsRejectedPerOp(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	badTitle := torrentOp(uuid.NewString(), hashA, map[string]any{
		"title": "Bad\x00Title", "sizeBytes": float64(1), "addedAt": float64(1),
	}, "add")
	badCategory := torrentOp(uuid.NewString(), hashB, torrentFields("Good", 2), "add")
	badCategory.Fields["category"] = "cat\x00egory"
	good := torrentOp(uuid.NewString(), hashC, torrentFields("Fine", 3), "add")

	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{badTitle, badCategory, good}})
	if err != nil {
		t.Fatalf("NUL ops must be rejected per-op, not abort the batch: %v", err)
	}
	if len(resp.Results) != 3 {
		t.Fatalf("results = %d, want 3", len(resp.Results))
	}
	if r := resp.Results[0]; r.Status != "rejected" || r.Code != CodeTorrentTitleInvalid {
		t.Fatalf("NUL title = (%q, %q), want (rejected, %s)", r.Status, r.Code, CodeTorrentTitleInvalid)
	}
	if r := resp.Results[1]; r.Status != "rejected" || r.Code != CodeTorrentCategoryInvalid {
		t.Fatalf("NUL category = (%q, %q), want (rejected, %s)", r.Status, r.Code, CodeTorrentCategoryInvalid)
	}
	if r := resp.Results[2]; r.Status != "applied" {
		t.Fatalf("valid op in the same batch = %+v, want applied", r)
	}
	if n := countTorrents(t, account); n != 1 {
		t.Fatalf("torrents = %d, want 1 (only the valid add)", n)
	}
	title, _, _, _, _, _ := torrentRow(t, account, hashC)
	if title != "Fine" {
		t.Fatalf("stored title = %q, want %q", title, "Fine")
	}
}

// ---- metadata_conflict is server-owned (CodeRabbit PR #52) ----

// The flag is raised only by the server conflict-raise path: a client-sent
// metadataConflict:true on a fresh insert must NOT set it, and an identical
// add (merge) over a conflicted row must PRESERVE the stored flag instead of
// overwriting it with the client's (always false) copy. Revival resets it
// (covered by TestTorrentMetadataMismatchConflict).
func TestTorrentMetadataConflictFlagServerOwned(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	insert := torrentOp(uuid.NewString(), hashA, torrentFields("T", 100), "add")
	insert.Fields["metadataConflict"] = true
	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{insert}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("insert = %+v, want applied", resp.Results[0])
	}
	if _, _, _, conflict, _, _ := torrentRow(t, account, hashA); conflict {
		t.Fatal("insert honored a client-sent metadataConflict:true; want the server-owned false")
	}

	// Raise the conflict (diverging title), then merge (identical add).
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		torrentOp(uuid.NewString(), hashA, torrentFields("Different", 200), "add"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "conflict" || r.Code != CodeTorrentMetadataMismatch {
		t.Fatalf("diverging add = %+v, want conflict %s", r, CodeTorrentMetadataMismatch)
	}
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		torrentOp(uuid.NewString(), hashA, torrentFields("T", 100), "add"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "applied" {
		t.Fatalf("identical add over a conflicted row = %+v, want applied (merge)", r)
	}
	if _, _, _, conflict, _, _ := torrentRow(t, account, hashA); !conflict {
		t.Fatal("merge cleared the server-owned metadata_conflict flag; want it preserved")
	}
}

// ---- ackMetadataConflict: the user-confirmed metadata (ADR-019 amendment) ----

// ackTorrentOp builds a revision-bound ack op: the user confirmed the
// metadata conflict in the UI, so the op carries the CONFIRMED metadata and
// ackMetadataConflict=true, bound to the last observed server seq (baseSeq,
// rule 3): a stale ack conflicts instead of clobbering a newer revision.
func ackTorrentOp(opID, infohash string, fields map[string]any, baseSeq int64) PushOp {
	op := torrentOp(opID, infohash, fields, "update")
	op.BaseSeq = &baseSeq
	op.Fields["ackMetadataConflict"] = true
	return op
}

// The keep-local branch: the user keeps the diverging (locally saved)
// metadata. The ack write OVERWRITES the server's preserved metadata with
// the confirmed version and clears the flag at a fresh seq. The mismatch
// response carries the winner's seq so the client can bind the ack to it
// (the conflict-raise path bumps seq).
func TestTorrentAckKeepLocalOverwritesAndClears(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		torrentOp(uuid.NewString(), hashA, torrentFields("T", 100), "add"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("initial add = %+v, want applied", resp.Results[0])
	}

	// Raise the conflict: the server preserves T/100 and flags the row.
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		torrentOp(uuid.NewString(), hashA, torrentFields("T2", 100), "add"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	r := resp.Results[0]
	if r.Status != "conflict" || r.Code != CodeTorrentMetadataMismatch {
		t.Fatalf("diverging add = %+v, want conflict %s", r, CodeTorrentMetadataMismatch)
	}
	_, _, _, conflict, _, seqRaised := torrentRow(t, account, hashA)
	if !conflict {
		t.Fatal("metadata_conflict not raised by the diverging add")
	}
	// Revision binding: the mismatch response carries the winner's seq.
	if got := toNum(r.Server["seq"]); got != seqRaised {
		t.Fatalf("mismatch response seq = %d, want the row seq %d", got, seqRaised)
	}

	// The user confirms: keep the diverging metadata (T2/100). The ack op
	// is bound to the observed seq and OVERWRITES the server's T/100.
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		ackTorrentOp(uuid.NewString(), hashA, torrentFields("T2", 100), seqRaised),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "applied" {
		t.Fatalf("keep-local ack = %+v, want applied", r)
	}
	title, size, _, conflict, deleted, seqAck := torrentRow(t, account, hashA)
	if title != "T2" || size != 100 || conflict || deleted {
		t.Fatalf("stored row after ack = (%q, %d, conflict=%v, deleted=%v), want (T2, 100, false, false)",
			title, size, conflict, deleted)
	}
	if seqAck <= seqRaised {
		t.Fatalf("ack seq = %d, want a fresh seq > %d", seqAck, seqRaised)
	}
}

// The accept-server branch: the user accepts the server's metadata. The ack
// write carries the (identical) server metadata, clears the flag, and leaves
// the metadata untouched.
func TestTorrentAckAcceptServerClearsFlag(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		torrentOp(uuid.NewString(), hashA, torrentFields("T", 100), "add"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("initial add = %+v, want applied", resp.Results[0])
	}

	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		torrentOp(uuid.NewString(), hashA, torrentFields("T2", 200), "add"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "conflict" || r.Code != CodeTorrentMetadataMismatch {
		t.Fatalf("diverging add = %+v, want conflict %s", r, CodeTorrentMetadataMismatch)
	}
	_, _, _, conflict, _, seqRaised := torrentRow(t, account, hashA)
	if !conflict {
		t.Fatal("metadata_conflict not raised")
	}

	// Accept: ack with the SERVER's metadata (T/100), bound to the raise seq.
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		ackTorrentOp(uuid.NewString(), hashA, torrentFields("T", 100), seqRaised),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "applied" {
		t.Fatalf("accept-server ack = %+v, want applied", r)
	}
	title, size, _, conflict, _, seqAck := torrentRow(t, account, hashA)
	if title != "T" || size != 100 {
		t.Fatalf("stored metadata after ack = (%q, %d), want the preserved (T, 100)", title, size)
	}
	if conflict {
		t.Fatal("metadata_conflict still set after the accept-server ack; want it cleared")
	}
	if seqAck <= seqRaised {
		t.Fatalf("ack seq = %d, want a fresh seq > %d", seqAck, seqRaised)
	}
}

// Revision binding (rule 3): an ack bound to a STALE seq (the row advanced
// since the client observed it - e.g. the conflict-raise bump) conflicts
// instead of clobbering the newer revision. The rule-3 conflict response
// carries the CURRENT seq so the client can rebind immediately.
func TestTorrentAckStaleBaseSeqConflicts(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		torrentOp(uuid.NewString(), hashA, torrentFields("T", 100), "add"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("initial add = %+v, want applied", resp.Results[0])
	}
	_, _, _, _, _, seqFirst := torrentRow(t, account, hashA)

	// Raise the conflict: the row advances to a fresh seq (the flag flip).
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		torrentOp(uuid.NewString(), hashA, torrentFields("T2", 100), "add"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "conflict" || r.Code != CodeTorrentMetadataMismatch {
		t.Fatalf("diverging add = %+v, want conflict %s", r, CodeTorrentMetadataMismatch)
	}
	_, _, _, conflict, _, seqRaised := torrentRow(t, account, hashA)
	if !conflict || seqRaised <= seqFirst {
		t.Fatalf("raise state = (conflict=%v, seq=%d), want (true, > %d)", conflict, seqRaised, seqFirst)
	}

	// A stale ack (bound to the pre-raise seq) must NOT apply.
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		ackTorrentOp(uuid.NewString(), hashA, torrentFields("T2", 100), seqFirst),
	}})
	if err != nil {
		t.Fatal(err)
	}
	r := resp.Results[0]
	if r.Status != "conflict" || r.Code == CodeTorrentMetadataMismatch {
		t.Fatalf("stale ack = %+v, want a generic conflict (rule 3), not %s", r, CodeTorrentMetadataMismatch)
	}
	if got := toNum(r.Server["seq"]); got != seqRaised {
		t.Fatalf("stale-ack conflict seq = %d, want the current row seq %d", got, seqRaised)
	}
	title, _, _, conflict, _, seq := torrentRow(t, account, hashA)
	if title != "T" || !conflict || seq != seqRaised {
		t.Fatalf("row after stale ack = (%q, conflict=%v, seq=%d), want untouched (T, true, %d)",
			title, conflict, seq, seqRaised)
	}
}

// An ack on a row whose flag is FALSE is a plain write: identical metadata
// merges without touching the flag, diverging metadata raises the conflict
// normally (the ack only has meaning while the flag is set).
func TestTorrentAckWithoutConflictFlagIsNormalWrite(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		torrentOp(uuid.NewString(), hashA, torrentFields("T", 100), "add"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("initial add = %+v, want applied", resp.Results[0])
	}
	_, _, _, _, _, seq := torrentRow(t, account, hashA)

	// Identical metadata + ack on an unflagged row: applied, flag stays false.
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		ackTorrentOp(uuid.NewString(), hashA, torrentFields("T", 100), seq),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "applied" {
		t.Fatalf("identical ack on unflagged row = %+v, want applied", r)
	}
	if _, _, _, conflict, _, _ := torrentRow(t, account, hashA); conflict {
		t.Fatal("flag appeared from an ack on an unflagged row; want it unchanged (false)")
	}

	// Diverging metadata + ack on an unflagged row: the NORMAL mismatch
	// conflict raises (the ack is inert while the flag is false).
	_, _, _, _, _, seq2 := torrentRow(t, account, hashA)
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		ackTorrentOp(uuid.NewString(), hashA, torrentFields("T2", 100), seq2),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "conflict" || r.Code != CodeTorrentMetadataMismatch {
		t.Fatalf("diverging ack on unflagged row = %+v, want conflict %s", r, CodeTorrentMetadataMismatch)
	}
	if _, _, _, conflict, _, _ := torrentRow(t, account, hashA); !conflict {
		t.Fatal("flag not raised by the diverging ack write")
	}
}

// An UNBOUND ack (no baseSeq - the device never observed a server seq for the
// row) can never clear the flag: without the binding the device has no proof
// it saw the flagged revision (CodeRabbit PR #52). Diverging metadata gets no
// mismatch exemption either: the ack conflicts again with the winner's seq so
// the client can rebind; identical metadata merges inertly and the flag
// SURVIVES - the next pull delivers the flag + seq so the confirmation can be
// redone bound.
func TestTorrentUnboundAckCannotClearFlag(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		torrentOp(uuid.NewString(), hashA, torrentFields("T", 100), "add"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("initial add = %+v, want applied", resp.Results[0])
	}

	// Raise the conflict: the server preserves T/100 and flags the row.
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		torrentOp(uuid.NewString(), hashA, torrentFields("T2", 200), "add"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	r := resp.Results[0]
	if r.Status != "conflict" || r.Code != CodeTorrentMetadataMismatch {
		t.Fatalf("diverging add = %+v, want conflict %s", r, CodeTorrentMetadataMismatch)
	}
	_, _, _, conflict, _, seqRaised := torrentRow(t, account, hashA)
	if !conflict {
		t.Fatal("metadata_conflict not raised by the diverging add")
	}

	// Diverging metadata + UNBOUND ack: no exemption - the ack conflicts
	// again with the winner's seq (the client rebinds and confirms bound).
	unbound := torrentOp(uuid.NewString(), hashA, torrentFields("T2", 200), "update")
	unbound.Fields["ackMetadataConflict"] = true
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{unbound}})
	if err != nil {
		t.Fatal(err)
	}
	r = resp.Results[0]
	if r.Status != "conflict" || r.Code != CodeTorrentMetadataMismatch {
		t.Fatalf("unbound diverging ack = %+v, want conflict %s", r, CodeTorrentMetadataMismatch)
	}
	title, size, _, conflict, _, seq := torrentRow(t, account, hashA)
	if !conflict {
		t.Fatal("unbound diverging ack cleared the flag; want it preserved")
	}
	if title != "T" || size != 100 {
		t.Fatalf("stored row = (%q, %d), want the preserved (T, 100)", title, size)
	}
	if got := toNum(r.Server["seq"]); got != seq {
		t.Fatalf("mismatch response seq = %d, want the winner seq %d", got, seq)
	}

	// Identical metadata + UNBOUND ack on the flagged row: applied as an
	// inert merge, but the flag SURVIVES (the flag is server-owned; only a
	// bound ack, a revival, or the raise path writes it).
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		unboundAckOp(uuid.NewString(), hashA, torrentFields("T", 100)),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "applied" {
		t.Fatalf("unbound identical ack = %+v, want applied (inert merge)", r)
	}
	title, size, _, conflict, _, finalSeq := torrentRow(t, account, hashA)
	if !conflict {
		t.Fatal("unbound identical ack cleared the flag; want it preserved")
	}
	if title != "T" || size != 100 {
		t.Fatalf("stored row = (%q, %d), want (T, 100)", title, size)
	}
	if finalSeq <= seqRaised {
		t.Fatalf("inert merge seq = %d, want a fresh seq > %d", finalSeq, seqRaised)
	}
}

// unboundAckOp builds an ack op WITHOUT baseSeq (the device never observed a
// server seq for the row): the server must refuse to clear the flag with it.
func unboundAckOp(opID, infohash string, fields map[string]any) PushOp {
	op := torrentOp(opID, infohash, fields, "update")
	op.Fields["ackMetadataConflict"] = true
	return op
}

// ackMetadataConflict is validated like every other torrent wire field: a
// non-boolean value is rejected per-op (TORRENT_ACK_INVALID) without touching
// the batch; null counts as absent.
func TestTorrentAckInvalidTypeRejectedPerOp(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		torrentOp(uuid.NewString(), hashA, torrentFields("T", 100), "add"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("initial add = %+v, want applied", resp.Results[0])
	}

	// Invalid ack type: rejected per-op, and a VALID op in the same batch
	// still applies (per-op isolation).
	bad := torrentOp(uuid.NewString(), hashA, torrentFields("T2", 100), "update")
	bad.Fields["ackMetadataConflict"] = "yes"
	good := torrentOp(uuid.NewString(), hashA, torrentFields("T", 100), "update")
	good.Fields["ackMetadataConflict"] = nil // null == absent
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{bad, good}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "rejected" || r.Code != CodeTorrentAckInvalid {
		t.Fatalf("string ack = %+v, want rejected %s", r, CodeTorrentAckInvalid)
	}
	if r := resp.Results[1]; r.Status != "applied" {
		t.Fatalf("null-ack op in the same batch = %+v, want applied", r)
	}
	if _, _, _, conflict, _, _ := torrentRow(t, account, hashA); conflict {
		t.Fatal("flag raised by the null-ack merge; want it unchanged (false)")
	}
}

// A delete op carrying ackMetadataConflict is validated (type) but the ack is
// inert: the tombstone write proceeds normally and the ack never resurrects
// or clears anything (the flag lifecycle ends with the row's tombstone).
func TestTorrentAckOnDeleteIgnored(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		torrentOp(uuid.NewString(), hashA, torrentFields("T", 100), "add"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("initial add = %+v, want applied", resp.Results[0])
	}

	// Raise the conflict first, then delete with an ack-carrying tombstone.
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		torrentOp(uuid.NewString(), hashA, torrentFields("T2", 100), "add"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "conflict" || r.Code != CodeTorrentMetadataMismatch {
		t.Fatalf("diverging add = %+v, want conflict %s", r, CodeTorrentMetadataMismatch)
	}

	del := torrentOp(uuid.NewString(), hashA, torrentFields("T", 100), "update")
	deleted := true
	del.Deleted = &deleted
	del.Fields["ackMetadataConflict"] = true
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{del}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "applied" {
		t.Fatalf("delete with ack field = %+v, want applied (tombstone)", r)
	}
	title, _, _, _, delRow, _ := torrentRow(t, account, hashA)
	if !delRow || title != "T" {
		t.Fatalf("row after delete-with-ack = (title=%q, deleted=%v), want (T, true)", title, delRow)
	}
}

// ---- parent liveness for link ops (CodeRabbit PR #52) ----

// A non-delete link op whose parent torrent is TOMBSTONED is rejected
// CodeTombstoned in the same transaction: the cascade already removed the
// links with the torrent, so a late/stale link write must not recreate a
// link under a dead parent and must not trigger preferred demotion. A link
// revival under a dead parent is rejected too - a link cannot outlive its
// torrent. (A MISSING parent is deliberately not gated here: the FK abort is
// a documented follow-up, out of task 4.6 scope.)
func TestTorrentLinkUnderTombstonedParentRejected(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	pushApplied := func(op PushOp) {
		t.Helper()
		resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{op}})
		if err != nil {
			t.Fatalf("push %s: %v", op.OpID, err)
		}
		if resp.Results[0].Status != "applied" {
			t.Fatalf("push %s = %+v, want applied", op.OpID, resp.Results[0])
		}
	}

	// Parent A (movie link preferred) and parent B (movie link preferred).
	pushApplied(torrentOp(uuid.NewString(), hashA, torrentFields("A", 100), "add"))
	pushApplied(torrentLinkOp(uuid.NewString(), hashA, "movie", 10, 0, 0, linkFields(0, true), "add"))
	pushApplied(torrentOp(uuid.NewString(), hashB, torrentFields("B", 200), "add"))
	pushApplied(torrentLinkOp(uuid.NewString(), hashB, "movie", 10, 0, 0, linkFields(0, true), "add"))

	// Delete A: the cascade tombstones A's movie link.
	del := torrentOp(uuid.NewString(), hashA, torrentFields("A", 100), "")
	del.Deleted = ptr(true)
	pushApplied(del)

	// A late non-delete link write under the tombstoned parent is rejected.
	late := torrentLinkOp(uuid.NewString(), hashA, "tv", 20, 0, 0, linkFields(0, true), "add")
	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{late}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "rejected" || r.Code != CodeTombstoned {
		t.Fatalf("late link under tombstoned parent = (%q, %q), want (rejected, %s)",
			r.Status, r.Code, CodeTombstoned)
	}

	// B keeps its preferred link (no demotion ran); the rejected link row
	// does not exist.
	if preferred, deleted, _ := linkRow(t, account, hashB, "movie", 10, 0, 0); !preferred || deleted {
		t.Fatalf("B movie link = (preferred=%v, deleted=%v), want (true, false)", preferred, deleted)
	}
	var lateRows int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM torrent_media_links
		 WHERE account_id = $1 AND infohash = $2 AND media_type = 'tv'`,
		account, hashA).Scan(&lateRows); err != nil {
		t.Fatal(err)
	}
	if lateRows != 0 {
		t.Fatalf("rejected late link created %d rows, want 0", lateRows)
	}

	// Reviving the cascaded link under the dead parent is rejected too.
	var tombstoneSeq int64
	if err := testPool.QueryRow(ctx,
		`SELECT seq FROM torrent_media_links
		 WHERE account_id = $1 AND infohash = $2 AND media_type = 'movie' AND tmdb_id = 10`,
		account, hashA).Scan(&tombstoneSeq); err != nil {
		t.Fatal(err)
	}
	revive := torrentLinkOp(uuid.NewString(), hashA, "movie", 10, 0, 0, linkFields(0, true), "add")
	revive.Revive = ptr(true)
	revive.BaseSeq = ptr(tombstoneSeq)
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{revive}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "rejected" || r.Code != CodeTombstoned {
		t.Fatalf("link revival under tombstoned parent = (%q, %q), want (rejected, %s)",
			r.Status, r.Code, CodeTombstoned)
	}
	if preferred, deleted, _ := linkRow(t, account, hashB, "movie", 10, 0, 0); !preferred || deleted {
		t.Fatalf("B movie link after revival attempt = (preferred=%v, deleted=%v), want (true, false)",
			preferred, deleted)
	}
}

// ---- conflict-raise dataChanged (Greptile PR #52 G3, CodeRabbit PR #52) ----

// The conflict-raise path WRITES the server row (the metadata_conflict flip)
// even though no op comes back "applied": dataChanged marks that write so the
// handler still publishes userdata.changed for other devices. A repeat
// conflict changes nothing (no flag flip, no seq bump) and stays silent.
func TestTorrentConflictRaiseDataChanged(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		torrentOp(uuid.NewString(), hashA, torrentFields("T", 100), "add"),
	}})
	if err != nil {
		t.Fatal(err)
	}
	if resp.Results[0].Status != "applied" {
		t.Fatalf("seed add = %+v, want applied", resp.Results[0])
	}

	conflictOp := torrentOp(uuid.NewString(), hashA, torrentFields("X", 999), "add")
	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{conflictOp}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "conflict" || r.Code != CodeTorrentMetadataMismatch {
		t.Fatalf("first mismatched add = %+v, want conflict %s", r, CodeTorrentMetadataMismatch)
	}
	if !resp.Results[0].dataChanged {
		t.Fatal("first conflict raise: dataChanged=false, want true (the flag flip is a data change)")
	}

	resp, err = svc.Push(ctx, account, PushRequest{Ops: []PushOp{conflictOp}})
	if err != nil {
		t.Fatal(err)
	}
	if r := resp.Results[0]; r.Status != "conflict" {
		t.Fatalf("repeat conflict = %+v, want conflict", r)
	}
	if resp.Results[0].dataChanged {
		t.Fatal("repeat conflict: dataChanged=true, want false (nothing changed, no notice)")
	}
}

// ---- delete ops carry the same field validation (CodeRabbit PR #52 round 2) ----

// The upsert writes the op's field values EVEN for a tombstone write, so a
// delete op carrying a NUL title, a missing title or an out-of-range
// sizeBytes/fileIndex would make PostgreSQL fail the WHOLE batch (the same
// class of hole the round-1 validators close for non-delete ops). Deletes
// are validated per op instead (CodeRabbit PR #52 round-2 follow-ups on
// CR5/CR7): the shipped client always sends the full tombstoned record, so a
// valid delete is unaffected - asserted here by the final applied delete.
func TestTorrentDeleteOpsValidateFieldsPerOp(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	// 0: valid add of the control torrent (must be applied).
	addC := torrentOp(uuid.NewString(), hashC, torrentFields("Fine", 3), "add")

	// 1: delete carrying a NUL title -> would abort the batch on the wire
	// value (PostgreSQL text cannot store NUL).
	delNul := torrentOp(uuid.NewString(), hashA, map[string]any{
		"title": "Bad\x00Title", "sizeBytes": float64(1), "addedAt": float64(1),
	}, "")
	delNul.Deleted = ptr(true)

	// 2: minimal delete (no fields) -> title NULL would violate NOT NULL.
	delEmpty := torrentOp(uuid.NewString(), hashB, map[string]any{}, "")
	delEmpty.Deleted = ptr(true)

	// 3: link delete with fileIndex 2^31 -> beyond the int4 column range.
	delFIHigh := torrentLinkOp(uuid.NewString(), hashC, "movie", 70, 0, 0,
		linkFields(0, false), "")
	delFIHigh.Fields["fileIndex"] = float64(2147483648)
	delFIHigh.Deleted = ptr(true)

	// 4: link delete with a negative fileIndex -> CHECK (file_index >= 0).
	delFILow := torrentLinkOp(uuid.NewString(), hashC, "tv", 80, 0, 0,
		linkFields(0, false), "")
	delFILow.Fields["fileIndex"] = float64(-1)
	delFILow.Deleted = ptr(true)

	// 5: delete with a negative sizeBytes -> CHECK (size_bytes >= 0).
	delSize := torrentOp(uuid.NewString(), hashA, torrentFields("A", -5), "")
	delSize.Deleted = ptr(true)

	// 6: VALID delete of the control torrent (full tombstone record) -
	// validation must not break legitimate deletes.
	delC := torrentOp(uuid.NewString(), hashC, torrentFields("Fine", 3), "")
	delC.Deleted = ptr(true)

	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{
		addC, delNul, delEmpty, delFIHigh, delFILow, delSize, delC,
	}})
	if err != nil {
		t.Fatalf("malformed delete ops must be rejected per-op, not abort the batch: %v", err)
	}
	if len(resp.Results) != 7 {
		t.Fatalf("results = %d, want 7", len(resp.Results))
	}
	wantStatus := []string{
		"applied", "rejected", "rejected", "rejected", "rejected", "rejected", "applied",
	}
	wantCodes := []string{
		"", CodeTorrentTitleInvalid, CodeTorrentTitleInvalid,
		CodeTorrentFileIndexInvalid, CodeTorrentFileIndexInvalid,
		CodeTorrentSizeInvalid, "",
	}
	for i, r := range resp.Results {
		if r.Status != wantStatus[i] || r.Code != wantCodes[i] {
			t.Fatalf("op %d result = (%q, %q), want (%q, %q)",
				i, r.Status, r.Code, wantStatus[i], wantCodes[i])
		}
	}
	// Only the control torrent exists, and the valid delete tombstoned it.
	if n := countTorrents(t, account); n != 1 {
		t.Fatalf("torrents = %d, want 1 (only the valid add; the valid delete tombstoned it)", n)
	}
	_, _, _, _, deleted, _ := torrentRow(t, account, hashC)
	if !deleted {
		t.Fatal("the valid delete did not tombstone the control torrent")
	}
	// No link rows were created by the rejected link deletes.
	var linkRows int
	if err := testPool.QueryRow(ctx,
		`SELECT count(*) FROM torrent_media_links WHERE account_id = $1`,
		account).Scan(&linkRows); err != nil {
		t.Fatal(err)
	}
	if linkRows != 0 {
		t.Fatalf("rejected link deletes created %d rows, want 0", linkRows)
	}
}

// Round 3 (Greptile PR #52 P1 / CodeRabbit Minor): delete validation covers
// STORAGE SAFETY only - the 1-300 rune title rule is a CREATE rule. A legacy
// torrent stored by the pre-release server may carry a longer title (the
// column is unrestricted text), and such a row must remain deletable: the
// client already lays down a local tombstone and receives the ACK, so a
// rejected delete would strand the server row as live forever.
func TestTorrentDeleteAllowsLegacyLongTitle(t *testing.T) {
	ctx := context.Background()
	svc := newSvc(t)
	account := newUUID()

	// Legacy row: 301-rune title, exactly as the pre-release server stored it.
	longTitle := strings.Repeat("я", 301)
	seedTorrentRow(t, account, hashA, longTitle, 100, false, 1)

	// 0: delete of the legacy torrent carrying its stored (over-limit) title.
	delLegacy := torrentOp(uuid.NewString(), hashA, torrentFields(longTitle, 100), "")
	delLegacy.Deleted = ptr(true)

	// 1: ADD of the same over-limit title is still rejected (create rule).
	addLong := torrentOp(uuid.NewString(), hashB, torrentFields(longTitle, 100), "add")

	resp, err := svc.Push(ctx, account, PushRequest{Ops: []PushOp{delLegacy, addLong}})
	if err != nil {
		t.Fatalf("push: %v", err)
	}
	if r := resp.Results[0]; r.Status != "applied" {
		t.Fatalf("delete of legacy 301-rune torrent = %+v, want applied", r)
	}
	if r := resp.Results[1]; r.Status != "rejected" || r.Code != CodeTorrentTitleInvalid {
		t.Fatalf("add of 301-rune title = %+v, want rejected %s", r, CodeTorrentTitleInvalid)
	}
	_, _, _, _, deleted, _ := torrentRow(t, account, hashA)
	if !deleted {
		t.Fatal("the legacy delete did not tombstone the row")
	}
	if n := countTorrents(t, account); n != 1 {
		t.Fatalf("torrent rows = %d, want 1 (only the legacy row; the add was rejected)", n)
	}
}
