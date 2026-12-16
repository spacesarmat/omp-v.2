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
		// NOTE: delete ops are NOT field-validated (spec: validation runs on
		// non-delete ops only - a tombstone write carries no new data; the
		// shipped client always sends the full tombstoned record). A valid
		// delete is covered by the good-case below and the cascade test.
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
func TestBackendProductionCodeHasNoTorrServerClient(t *testing.T) {
	backendRoot := filepath.Clean(filepath.Join("..", ".."))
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
		content, err := os.ReadFile(path)
		if err != nil {
			return err
		}
		if strings.Contains(strings.ToLower(string(content)), "torrserver") {
			rel, relErr := filepath.Rel(backendRoot, path)
			if relErr != nil {
				rel = path
			}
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
