package userdata

import (
	"context"
	"crypto/rand"
	"encoding/hex"
	"encoding/json"
	"errors"
	"net/http"
	"net/http/httptest"
	"strings"
	"testing"
	"time"

	"github.com/coder/websocket"
	"github.com/google/uuid"
	"github.com/jackc/pgx/v5/pgxpool"
)

// randomInfohash builds a fresh 40-hex-char infohash (the torrent entity key
// format) so the test's torrent row never collides with other tests' rows.
func randomInfohash(t *testing.T) string {
	t.Helper()
	buf := make([]byte, 20)
	if _, err := rand.Read(buf); err != nil {
		t.Fatalf("rand infohash: %v", err)
	}
	return hex.EncodeToString(buf)
}

// ---- device-token auth for the sync subset (task 4.8, owner decision п.6) ----
//
// A paired device authenticates with its device token on the SYNC subset
// (push/pull/bootstrap/state/events + self-revocation) ONLY; wipe, pairing
// preview/approve and GET /v1/devices stay session-only. A device token's
// profile binding is enforced server-side on every profile-scoped push op
// (PROFILE_SCOPE_MISMATCH); account-scoped entities (torrents) pass.

// TestDeviceTokenAuthPushPullBootstrapState: the full pairing chain
// (approve -> poll -> token) authenticates the sync subset; a user session
// keeps working exactly as before (regression).
func TestDeviceTokenAuthPushPullBootstrapState(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	profile := seedPairingProfile(t, account)
	session := ts.token(t, account)
	res := startPairingForTest(t, ts.pairing, StartInput{
		DeviceName: "Living Room TV", Platform: "tizen", APIHost: "https://api.omp.example",
	})

	// Approve (phone session) binds the device to the profile server-side.
	aresp := ts.post(t, "/v1/pairing/approve", session, map[string]any{
		"pairingId": res.PairingID,
		"profileId": profile.String(),
	})
	if aresp.StatusCode != http.StatusOK {
		t.Fatalf("approve status = %d (body: %s)", aresp.StatusCode, readRespBody(t, aresp))
	}
	var ar struct {
		DeviceID string `json:"deviceId"`
	}
	if err := json.Unmarshal([]byte(readRespBody(t, aresp)), &ar); err != nil {
		t.Fatalf("decode approve: %v", err)
	}
	approveCleanup(t, res.PairingID, ar.DeviceID)

	// The TV polls and receives the device token.
	presp := ts.getPairing(t, res.PairingID, res.PollSecret)
	var pr PollResult
	if err := json.Unmarshal([]byte(readRespBody(t, presp)), &pr); err != nil {
		t.Fatalf("decode poll: %v", err)
	}
	if pr.Status != "approved" || pr.DeviceToken == "" {
		t.Fatalf("poll = %+v, want approved with a device token", pr)
	}
	devToken := pr.DeviceToken

	// Push with the device token: an op under the BOUND profile applies.
	op := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 7), 7, 1700000000)
	pushResp := ts.post(t, "/v1/sync/push", devToken, map[string]any{"ops": []PushOp{op}})
	if pushResp.StatusCode != http.StatusOK {
		t.Fatalf("device push status = %d (body: %s)", pushResp.StatusCode, readRespBody(t, pushResp))
	}
	var pushBody PushResponse
	if err := json.Unmarshal([]byte(readRespBody(t, pushResp)), &pushBody); err != nil {
		t.Fatalf("decode push: %v", err)
	}
	if len(pushBody.Results) != 1 || pushBody.Results[0].Status != "applied" {
		t.Fatalf("device push results = %+v, want applied", pushBody.Results)
	}

	// Pull returns the committed change to the device.
	pullResp := ts.get(t, "/v1/sync/pull?cursor=0", devToken)
	if pullResp.StatusCode != http.StatusOK {
		t.Fatalf("device pull status = %d (body: %s)", pullResp.StatusCode, readRespBody(t, pullResp))
	}
	var pullBody PullResponse
	if err := json.Unmarshal([]byte(readRespBody(t, pullResp)), &pullBody); err != nil {
		t.Fatalf("decode pull: %v", err)
	}
	// The pushed watchlist op must come back to the device. (The seeded
	// profile row may also appear: seedPairingProfile inserts it with an
	// explicit seq, so a cursor-0 pull legitimately includes it.)
	found := false
	for _, ch := range pullBody.Changes {
		if ch.Entity == "watchlist" && ch.EntityKey == op.EntityKey {
			found = true
			break
		}
	}
	if !found {
		t.Fatalf("device pull changes = %+v, want the pushed watchlist op", pullBody.Changes)
	}

	// Bootstrap and state answer the device token.
	bootResp := ts.post(t, "/v1/sync/bootstrap", devToken, map[string]any{})
	if bootResp.StatusCode != http.StatusOK {
		t.Fatalf("device bootstrap status = %d (body: %s)", bootResp.StatusCode, readRespBody(t, bootResp))
	}
	bootResp.Body.Close()
	stateResp := ts.get(t, "/v1/sync/state", devToken)
	if stateResp.StatusCode != http.StatusOK {
		t.Fatalf("device state status = %d (body: %s)", stateResp.StatusCode, readRespBody(t, stateResp))
	}
	stateResp.Body.Close()

	// Session regression: the same surfaces keep working for a user session.
	op2 := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 8), 8, 1700000001)
	sessResp := ts.post(t, "/v1/sync/push", session, map[string]any{"ops": []PushOp{op2}})
	if sessResp.StatusCode != http.StatusOK {
		t.Fatalf("session push status = %d (body: %s)", sessResp.StatusCode, readRespBody(t, sessResp))
	}
	var sessBody PushResponse
	if err := json.Unmarshal([]byte(readRespBody(t, sessResp)), &sessBody); err != nil {
		t.Fatalf("decode session push: %v", err)
	}
	if len(sessBody.Results) != 1 || sessBody.Results[0].Status != "applied" {
		t.Fatalf("session push results = %+v, want applied", sessBody.Results)
	}
	for _, tc := range []struct {
		method string
		path   string
	}{
		{http.MethodGet, "/v1/sync/pull?cursor=0"},
		{http.MethodPost, "/v1/sync/bootstrap"},
		{http.MethodGet, "/v1/sync/state"},
	} {
		var resp *http.Response
		if tc.method == http.MethodPost {
			resp = ts.post(t, tc.path, session, map[string]any{})
		} else {
			resp = ts.get(t, tc.path, session)
		}
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("session %s %s status = %d (body: %s)", tc.method, tc.path, resp.StatusCode, readRespBody(t, resp))
		}
		resp.Body.Close()
	}
}

// The session-only surfaces reject a device token with 401 unauthorized -
// the sync subset does not widen them (owner decision п.6).
func TestDeviceTokenRejectedOnSessionOnlyEndpoints(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	_, devToken := seedDeviceWithToken(t, account, "TV One", "tizen", nil)

	resp := ts.delete(t, "/v1/userdata", devToken)
	if resp.StatusCode != http.StatusUnauthorized {
		t.Fatalf("wipe with device token = %d, want 401", resp.StatusCode)
	}
	if body := readRespBody(t, resp); body != "{\"error\":\"unauthorized\"}\n" {
		t.Fatalf("wipe body = %q, want unauthorized", body)
	}

	resp2 := ts.get(t, "/v1/pairing/preview?userCode=12345678", devToken)
	if resp2.StatusCode != http.StatusUnauthorized {
		t.Fatalf("preview with device token = %d, want 401", resp2.StatusCode)
	}
	resp2.Body.Close()

	resp3 := ts.post(t, "/v1/pairing/approve", devToken, map[string]any{
		"pairingId": uuid.NewString(),
		"profileId": uuid.NewString(),
	})
	if resp3.StatusCode != http.StatusUnauthorized {
		t.Fatalf("approve with device token = %d, want 401", resp3.StatusCode)
	}
	resp3.Body.Close()

	resp4 := ts.get(t, "/v1/devices", devToken)
	if resp4.StatusCode != http.StatusUnauthorized {
		t.Fatalf("devices list with device token = %d, want 401", resp4.StatusCode)
	}
	resp4.Body.Close()
}

// The device token's profile binding is enforced server-side on push: an op
// under ANOTHER profile is rejected per-op PROFILE_SCOPE_MISMATCH and commits
// nothing; the bound profile's op applies; account-scoped entities (torrents)
// apply too. An UNBOUND device fails closed on profile-scoped ops (ruling).
func TestDeviceTokenPushProfileBinding(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	profileA := seedPairingProfile(t, account)
	profileB := seedPairingProfile(t, account)
	_, devToken := seedDeviceWithToken(t, account, "TV One", "tizen", &profileB)
	infohash := randomInfohash(t)

	// Op under profile A: rejected, and A's data must not exist afterwards.
	opA := mkWatchlistOp(uuid.NewString(), watchlistKey(profileA, 550), 550, 1700000000)
	resp := ts.post(t, "/v1/sync/push", devToken, map[string]any{"ops": []PushOp{opA}})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("foreign-profile push status = %d (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
	var body PushResponse
	if err := json.Unmarshal([]byte(readRespBody(t, resp)), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(body.Results) != 1 || body.Results[0].Status != "rejected" || body.Results[0].Code != CodeProfileScopeMismatch {
		t.Fatalf("foreign-profile result = %+v, want rejected %s", body.Results, CodeProfileScopeMismatch)
	}
	var rowsA int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM user_watchlist WHERE account_id = $1 AND profile_id = $2`,
		account, profileA).Scan(&rowsA); err != nil {
		t.Fatalf("count watchlist rows A: %v", err)
	}
	if rowsA != 0 {
		t.Fatalf("profile A committed %d rows, want 0 (rejected op must not write)", rowsA)
	}

	// Op under the BOUND profile: applied.
	opB := mkWatchlistOp(uuid.NewString(), watchlistKey(profileB, 551), 551, 1700000001)
	resp2 := ts.post(t, "/v1/sync/push", devToken, map[string]any{"ops": []PushOp{opB}})
	if resp2.StatusCode != http.StatusOK {
		t.Fatalf("bound-profile push status = %d (body: %s)", resp2.StatusCode, readRespBody(t, resp2))
	}
	var body2 PushResponse
	if err := json.Unmarshal([]byte(readRespBody(t, resp2)), &body2); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(body2.Results) != 1 || body2.Results[0].Status != "applied" {
		t.Fatalf("bound-profile result = %+v, want applied", body2.Results)
	}

	// Account-scoped entity (torrent, no profile owner): applied.
	torrentOp := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "torrent",
		EntityKey: infohash,
		Intent:    "update",
		Fields: map[string]any{
			"title": "Device TV", "sizeBytes": float64(10), "addedAt": float64(1700000002),
		},
	}
	resp3 := ts.post(t, "/v1/sync/push", devToken, map[string]any{"ops": []PushOp{torrentOp}})
	if resp3.StatusCode != http.StatusOK {
		t.Fatalf("torrent push status = %d (body: %s)", resp3.StatusCode, readRespBody(t, resp3))
	}
	var body3 PushResponse
	if err := json.Unmarshal([]byte(readRespBody(t, resp3)), &body3); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(body3.Results) != 1 || body3.Results[0].Status != "applied" {
		t.Fatalf("torrent result = %+v, want applied (account-scoped)", body3.Results)
	}

	// An UNBOUND device fails closed: profile-scoped op rejected, torrent ok.
	_, unboundToken := seedDeviceWithToken(t, account, "Speaker", "webos", nil)
	resp4 := ts.post(t, "/v1/sync/push", unboundToken, map[string]any{"ops": []PushOp{
		mkWatchlistOp(uuid.NewString(), watchlistKey(profileB, 552), 552, 1700000003),
	}})
	if resp4.StatusCode != http.StatusOK {
		t.Fatalf("unbound push status = %d (body: %s)", resp4.StatusCode, readRespBody(t, resp4))
	}
	var body4 PushResponse
	if err := json.Unmarshal([]byte(readRespBody(t, resp4)), &body4); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(body4.Results) != 1 || body4.Results[0].Status != "rejected" || body4.Results[0].Code != CodeProfileScopeMismatch {
		t.Fatalf("unbound profile-scoped result = %+v, want rejected %s (fail closed)", body4.Results, CodeProfileScopeMismatch)
	}
	// The torrent row lives in the shared DB keyed by its infohash (the
	// device rows are cleaned by seedDeviceWithToken) - remove it explicitly.
	t.Cleanup(func() {
		mustExec(t, `DELETE FROM torrents WHERE infohash = $1`, infohash)
	})
}

// seedUserList inserts one live list owned by profile via direct SQL (the
// cascade-test seeding path): the seq comes from the production allocator
// (nextSeqInTx), so it is valid and monotonic. Cleanup is the caller's job.
func seedUserList(t *testing.T, account, profile uuid.UUID, name string) uuid.UUID {
	t.Helper()
	ctx := context.Background()
	listID := newUUID()
	tx, err := testPool.Begin(ctx)
	if err != nil {
		t.Fatalf("begin seed tx: %v", err)
	}
	defer func() { _ = tx.Rollback(ctx) }()
	seq, err := nextSeqInTx(ctx, tx, account)
	if err != nil {
		t.Fatalf("list seq: %v", err)
	}
	if _, err := tx.Exec(ctx,
		`INSERT INTO user_lists (account_id, list_id, profile_id, name, created_at, deleted, seq)
		 VALUES ($1, $2, $3, $4, now(), false, $5)`,
		account, listID, profile, name, seq); err != nil {
		t.Fatalf("seed list: %v", err)
	}
	if err := tx.Commit(ctx); err != nil {
		t.Fatalf("commit seed tx: %v", err)
	}
	return listID
}

// TestDeviceTokenPushListsStoredOwnerGate: Greptile PR #61 P1 / CodeRabbit
// PR #61. The submitted-owner gate trusts fields.profileId, but the WRITE
// targets the row keyed by entityKey: a device bound to profile B could
// submit a lists op with fields.profileId = B whose listId stores under
// profile A and the upsert would MOVE A's list to B. listItems carry no
// owner of their own and previously skipped the gate entirely, allowing
// writes into ANY list of the account. The stored-owner gate resolves the
// parent owner from user_lists and fails closed (owner decision A,
// 2026-12-18).
func TestDeviceTokenPushListsStoredOwnerGate(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	profileA := seedPairingProfile(t, account)
	profileB := seedPairingProfile(t, account)
	_, devToken := seedDeviceWithToken(t, account, "TV One", "tizen", &profileB)

	listA := seedUserList(t, account, profileA, "A List")
	listB := seedUserList(t, account, profileB, "B List")
	newListID := newUUID()
	ghostListID := newUUID() // never seeded: no parent row
	t.Cleanup(func() {
		ids := []uuid.UUID{listA, listB, newListID, ghostListID}
		mustExec(t, `DELETE FROM user_list_items WHERE account_id = $1 AND list_id = ANY($2)`, account, ids)
		mustExec(t, `DELETE FROM user_lists WHERE account_id = $1 AND list_id = ANY($2)`, account, ids)
	})

	pushOneDev := func(t *testing.T, token string, op PushOp) PushResultItem {
		t.Helper()
		resp := ts.post(t, "/v1/sync/push", token, map[string]any{"ops": []PushOp{op}})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("push status = %d (body: %s)", resp.StatusCode, readRespBody(t, resp))
		}
		var body PushResponse
		if err := json.Unmarshal([]byte(readRespBody(t, resp)), &body); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(body.Results) != 1 {
			t.Fatalf("results = %+v, want exactly 1", body.Results)
		}
		return body.Results[0]
	}

	// 1. Move attack: a lists op under the BOUND profile B whose listId
	// stores under A. Rejected, and A's row keeps owner A + its name.
	move := pushOneDev(t, devToken, PushOp{
		OpID:      uuid.NewString(),
		Entity:    "lists",
		EntityKey: listA.String(),
		Fields: map[string]any{
			"profileId": profileB.String(), "name": "moved", "createdAt": float64(1700000000),
		},
	})
	if move.Status != "rejected" || move.Code != CodeProfileScopeMismatch {
		t.Fatalf("move-list result = %+v, want rejected %s", move, CodeProfileScopeMismatch)
	}
	var storedOwner uuid.UUID
	var storedName string
	if err := testPool.QueryRow(context.Background(),
		`SELECT profile_id, name FROM user_lists WHERE account_id = $1 AND list_id = $2`,
		account, listA).Scan(&storedOwner, &storedName); err != nil {
		t.Fatalf("scan listA: %v", err)
	}
	if storedOwner != profileA || storedName != "A List" {
		t.Fatalf("listA after move attempt = (%v, %q), want (%v, %q)", storedOwner, storedName, profileA, "A List")
	}

	// 2. listItems into A's list (parent owner mismatch): rejected, no row.
	itemA := pushOneDev(t, devToken, PushOp{
		OpID:      uuid.NewString(),
		Entity:    "listItems",
		EntityKey: composite(listA.String(), "movie", 550),
		Fields:    map[string]any{"addedAt": float64(1700000001)},
	})
	if itemA.Status != "rejected" || itemA.Code != CodeProfileScopeMismatch {
		t.Fatalf("item-into-A result = %+v, want rejected %s", itemA, CodeProfileScopeMismatch)
	}
	var itemsA int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM user_list_items WHERE account_id = $1 AND list_id = $2`,
		account, listA).Scan(&itemsA); err != nil {
		t.Fatalf("count items A: %v", err)
	}
	if itemsA != 0 {
		t.Fatalf("listA has %d items, want 0 (rejected op must not write)", itemsA)
	}

	// 3. listItems into the BOUND profile's own list: applied.
	itemB := pushOneDev(t, devToken, PushOp{
		OpID:      uuid.NewString(),
		Entity:    "listItems",
		EntityKey: composite(listB.String(), "movie", 551),
		Fields:    map[string]any{"addedAt": float64(1700000002)},
	})
	if itemB.Status != "applied" {
		t.Fatalf("item-into-B result = %+v, want applied", itemB)
	}

	// 4. listItems without a parent list: fail closed (no owner to bind).
	ghost := pushOneDev(t, devToken, PushOp{
		OpID:      uuid.NewString(),
		Entity:    "listItems",
		EntityKey: composite(ghostListID.String(), "movie", 552),
		Fields:    map[string]any{"addedAt": float64(1700000003)},
	})
	if ghost.Status != "rejected" || ghost.Code != CodeProfileScopeMismatch {
		t.Fatalf("item-ghost result = %+v, want rejected %s (fail closed)", ghost, CodeProfileScopeMismatch)
	}

	// 5. Creating a NEW list under the bound profile: applied (nothing
	// stored yet; the submitted-owner check binds fields.profileId).
	fresh := pushOneDev(t, devToken, PushOp{
		OpID:      uuid.NewString(),
		Entity:    "lists",
		EntityKey: newListID.String(),
		Fields: map[string]any{
			"profileId": profileB.String(), "name": "B List 2", "createdAt": float64(1700000004),
		},
	})
	if fresh.Status != "applied" {
		t.Fatalf("fresh-list result = %+v, want applied", fresh)
	}
	if err := testPool.QueryRow(context.Background(),
		`SELECT profile_id FROM user_lists WHERE account_id = $1 AND list_id = $2`,
		account, newListID).Scan(&storedOwner); err != nil {
		t.Fatalf("scan fresh list: %v", err)
	}
	if storedOwner != profileB {
		t.Fatalf("fresh list owner = %v, want %v", storedOwner, profileB)
	}

	// 6. An UNBOUND device fails closed on both: a new lists op (the
	// submitted-owner gate) and listItems (the parent-owner gate).
	_, unboundToken := seedDeviceWithToken(t, account, "Speaker", "webos", nil)
	unboundList := pushOneDev(t, unboundToken, PushOp{
		OpID:      uuid.NewString(),
		Entity:    "lists",
		EntityKey: newUUID().String(),
		Fields: map[string]any{
			"profileId": profileB.String(), "name": "Unbound", "createdAt": float64(1700000005),
		},
	})
	if unboundList.Status != "rejected" || unboundList.Code != CodeProfileScopeMismatch {
		t.Fatalf("unbound lists result = %+v, want rejected %s", unboundList, CodeProfileScopeMismatch)
	}
	unboundItem := pushOneDev(t, unboundToken, PushOp{
		OpID:      uuid.NewString(),
		Entity:    "listItems",
		EntityKey: composite(listB.String(), "movie", 553),
		Fields:    map[string]any{"addedAt": float64(1700000006)},
	})
	if unboundItem.Status != "rejected" || unboundItem.Code != CodeProfileScopeMismatch {
		t.Fatalf("unbound listItems result = %+v, want rejected %s", unboundItem, CodeProfileScopeMismatch)
	}
}

// TestDeviceTokenPushListsZeroOwnerGate: CodeRabbit PR #61 wave-3 Minor
// (fix E). The stored-owner gate compared `storedOwner != scope.profileID`,
// so a device whose binding is the all-zeros UUID - an unbound device, or
// one approved against a zero-UUID profile row - writing into a list stored
// under the all-zeros UUID passed (Nil == Nil). The zero UUID is not a real
// profile: the gate now carries the same explicit uuid.Nil fail-closed guard
// as the profile-scoped gate above it.
func TestDeviceTokenPushListsZeroOwnerGate(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	zero := uuid.Nil
	// An unbound device (profile_id NULL) and a device bound to the zero-UUID
	// profile row: both carry scope.profileID == uuid.Nil.
	_, unboundToken := seedDeviceWithToken(t, account, "TV Unbound", "tizen", nil)
	_, zeroToken := seedDeviceWithToken(t, account, "TV Zero", "tizen", &zero)

	// A list stored under the all-zeros UUID (user_lists has no FK to
	// profiles, so the row seeds; production must never create one - Approve
	// rejects a zero profile and both device gates fail closed on it).
	listZero := seedUserList(t, account, uuid.Nil, "Zero List")
	profile := seedPairingProfile(t, account)
	listReal := seedUserList(t, account, profile, "Real List")
	t.Cleanup(func() {
		ids := []uuid.UUID{listZero, listReal}
		mustExec(t, `DELETE FROM user_list_items WHERE account_id = $1 AND list_id = ANY($2)`, account, ids)
		mustExec(t, `DELETE FROM user_lists WHERE account_id = $1 AND list_id = ANY($2)`, account, ids)
	})

	pushOne := func(t *testing.T, token string, op PushOp) PushResultItem {
		t.Helper()
		resp := ts.post(t, "/v1/sync/push", token, map[string]any{"ops": []PushOp{op}})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("push status = %d (body: %s)", resp.StatusCode, readRespBody(t, resp))
		}
		var body PushResponse
		if err := json.Unmarshal([]byte(readRespBody(t, resp)), &body); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(body.Results) != 1 {
			t.Fatalf("results = %+v, want exactly 1", body.Results)
		}
		return body.Results[0]
	}

	// 1. Unbound device -> zero-owned list: rejected (was: applied, Nil==Nil).
	unboundZero := pushOne(t, unboundToken, PushOp{
		OpID:      uuid.NewString(),
		Entity:    "listItems",
		EntityKey: composite(listZero.String(), "movie", 601),
		Fields:    map[string]any{"addedAt": float64(1700000001)},
	})
	if unboundZero.Status != "rejected" || unboundZero.Code != CodeProfileScopeMismatch {
		t.Fatalf("unbound->zero result = %+v, want rejected %s", unboundZero, CodeProfileScopeMismatch)
	}

	// 2. Zero-bound device -> zero-owned list: rejected the same way.
	zeroZero := pushOne(t, zeroToken, PushOp{
		OpID:      uuid.NewString(),
		Entity:    "listItems",
		EntityKey: composite(listZero.String(), "movie", 602),
		Fields:    map[string]any{"addedAt": float64(1700000002)},
	})
	if zeroZero.Status != "rejected" || zeroZero.Code != CodeProfileScopeMismatch {
		t.Fatalf("zero-bound->zero result = %+v, want rejected %s", zeroZero, CodeProfileScopeMismatch)
	}

	// 3. Zero-bound device -> a REAL list: still rejected (stored-owner
	// mismatch - the real owner is not the device's binding).
	zeroReal := pushOne(t, zeroToken, PushOp{
		OpID:      uuid.NewString(),
		Entity:    "listItems",
		EntityKey: composite(listReal.String(), "movie", 603),
		Fields:    map[string]any{"addedAt": float64(1700000003)},
	})
	if zeroReal.Status != "rejected" || zeroReal.Code != CodeProfileScopeMismatch {
		t.Fatalf("zero-bound->real result = %+v, want rejected %s", zeroReal, CodeProfileScopeMismatch)
	}

	// 4. No item rows were written under the zero-owned list.
	var items int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM user_list_items WHERE account_id = $1 AND list_id = $2`,
		account, listZero).Scan(&items); err != nil {
		t.Fatalf("count zero-list items: %v", err)
	}
	if items != 0 {
		t.Fatalf("zero list has %d items, want 0 (rejected ops must not write)", items)
	}
}

// After revocation the device token no longer authenticates: 401 on the sync
// subset.
func TestDeviceTokenRevoked401(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	profile := seedPairingProfile(t, account)
	deviceID, devToken := seedDeviceWithToken(t, account, "TV One", "tizen", &profile)

	op := mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 9), 9, 1700000000)
	resp := ts.post(t, "/v1/sync/push", devToken, map[string]any{"ops": []PushOp{op}})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("pre-revoke push status = %d (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
	resp.Body.Close()

	// The owner session revokes the device over HTTP.
	revResp := ts.delete(t, "/v1/devices/"+deviceID.String(), ts.token(t, account))
	if revResp.StatusCode != http.StatusOK {
		t.Fatalf("revoke status = %d (body: %s)", revResp.StatusCode, readRespBody(t, revResp))
	}
	revResp.Body.Close()

	for _, tc := range []struct {
		name string
		do   func() *http.Response
	}{
		{"push", func() *http.Response {
			return ts.post(t, "/v1/sync/push", devToken, map[string]any{"ops": []PushOp{op}})
		}},
		{"pull", func() *http.Response { return ts.get(t, "/v1/sync/pull?cursor=0", devToken) }},
		{"bootstrap", func() *http.Response {
			return ts.post(t, "/v1/sync/bootstrap", devToken, map[string]any{})
		}},
		{"state", func() *http.Response { return ts.get(t, "/v1/sync/state", devToken) }},
	} {
		r := tc.do()
		if r.StatusCode != http.StatusUnauthorized {
			t.Fatalf("revoked %s status = %d (body: %s), want 401", tc.name, r.StatusCode, readRespBody(t, r))
		}
	}
}

// A WS socket authenticated with a device token closes when the token is
// revoked (the WatchToken branch of /v1/events, task 7).
func TestDeviceTokenWSRevocation(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	deviceID, devToken := seedDeviceWithToken(t, account, "TV One", "tizen", nil)
	wsURL := "ws://" + strings.TrimPrefix(ts.srv.URL, "http://") + "/v1/events"

	dialCtx, cancelDial := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelDial()
	conn, _, err := websocket.Dial(dialCtx, wsURL, &websocket.DialOptions{
		HTTPHeader: http.Header{"Authorization": {"Bearer " + devToken}},
	})
	if err != nil {
		t.Fatalf("ws dial with device token: %v", err)
	}
	defer conn.CloseNow()

	// The device self-revokes over HTTP with its own token (the DELETE
	// routing of task 7); the live socket must end.
	revResp := ts.delete(t, "/v1/devices/"+deviceID.String(), devToken)
	if revResp.StatusCode != http.StatusOK {
		t.Fatalf("self-revoke status = %d (body: %s)", revResp.StatusCode, readRespBody(t, revResp))
	}
	revResp.Body.Close()

	// Wait for the server to tear the socket down: the account must lose its
	// hub slot (the device's subscription).
	deadline := time.Now().Add(5 * time.Second)
	for {
		ts.hub.mu.Lock()
		n := len(ts.hub.subs[account])
		ts.hub.mu.Unlock()
		if n == 0 {
			break
		}
		if time.Now().After(deadline) {
			t.Fatal("revoked device socket still subscribed in the hub after 5s")
		}
		time.Sleep(10 * time.Millisecond)
	}

	// The client connection ends: the next read must fail.
	readCtx, cancelRead := context.WithTimeout(context.Background(), 5*time.Second)
	defer cancelRead()
	if _, _, err := conn.Read(readCtx); err == nil {
		t.Fatal("ws read after device-token revoke must fail (socket closed), got a frame")
	}
}

// DELETE /v1/devices/{id} with a device token: ONLY self-revocation (200);
// a same-account sibling is 403 device_forbidden; a foreign account's device
// is 404 device_not_found (no existence leak). Self-revocation also kills the
// device's sessions (TV logout, owner decision п.6).
func TestSelfRevokeByDeviceToken(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	foreign := newUUID()
	d1, tok1 := seedDeviceWithToken(t, account, "TV One", "tizen", nil)
	d2, _ := seedDeviceWithToken(t, account, "Speaker", "webos", nil)
	d3, _ := seedDeviceWithToken(t, foreign, "Foreign TV", "tizen", nil)

	// A session issued FOR d1 (the TV's own login) dies with the self-revoke.
	devSession, err := ts.sessions.Issue(context.Background(), account, d1.String())
	if err != nil {
		t.Fatalf("issue device session: %v", err)
	}

	// Sibling device of the same account: 403, and it stays active.
	resp := ts.delete(t, "/v1/devices/"+d2.String(), tok1)
	if resp.StatusCode != http.StatusForbidden {
		t.Fatalf("sibling revoke status = %d (body: %s), want 403", resp.StatusCode, readRespBody(t, resp))
	}
	if body := readRespBody(t, resp); body != "{\"error\":\"device_forbidden\"}\n" {
		t.Fatalf("sibling revoke body = %q, want device_forbidden", body)
	}
	if n := countActiveTokens(t, d2); n != 1 {
		t.Fatalf("sibling active tokens after forbidden revoke = %d, want 1", n)
	}

	// Foreign account's device: 404 (existence never leaks across accounts).
	resp2 := ts.delete(t, "/v1/devices/"+d3.String(), tok1)
	if resp2.StatusCode != http.StatusNotFound {
		t.Fatalf("foreign revoke status = %d (body: %s), want 404", resp2.StatusCode, readRespBody(t, resp2))
	}
	resp2.Body.Close()
	if n := countActiveTokens(t, d3); n != 1 {
		t.Fatalf("foreign active tokens after 404 revoke = %d, want 1", n)
	}

	// Self-revocation: 200.
	resp3 := ts.delete(t, "/v1/devices/"+d1.String(), tok1)
	if resp3.StatusCode != http.StatusOK {
		t.Fatalf("self-revoke status = %d (body: %s), want 200", resp3.StatusCode, readRespBody(t, resp3))
	}
	if body := readRespBody(t, resp3); body != "{\"status\":\"revoked\"}\n" {
		t.Fatalf("self-revoke body = %q, want the revoked status", body)
	}
	if n := countActiveTokens(t, d1); n != 0 {
		t.Fatalf("self active tokens after revoke = %d, want 0", n)
	}
	// The device's session is dead (logout).
	if _, ok := ts.sessions.Lookup(context.Background(), devSession); ok {
		t.Fatal("device session survived its own token's revocation")
	}

	// The revoked token no longer authenticates on the sync subset.
	resp4 := ts.post(t, "/v1/sync/push", tok1, map[string]any{"ops": []PushOp{}})
	if resp4.StatusCode != http.StatusUnauthorized {
		t.Fatalf("push after self-revoke status = %d, want 401", resp4.StatusCode)
	}
	resp4.Body.Close()
}

// TestAuthSyncBackendFailureIsNot401: CodeRabbit PR #61 wave-3 Minor (fix A).
// A device-token verification that fails at the DATABASE level (pool/network)
// must not collapse onto 401 like an invalid/revoked token: the client would
// treat a healthy credential as dead and re-pair. authSync reports it as
// errAuthInfra and writeAuthError answers 5xx; an unknown-but-well-formed
// token on a healthy pool stays a plain 401.
func TestAuthSyncBackendFailureIsNot401(t *testing.T) {
	ctx := context.Background()
	ts := newTestServer(t, 1000)

	// A pool that cannot reach PostgreSQL: every VerifyToken query fails at
	// acquire time (pgxpool.New connects lazily - v5.13).
	deadPool, err := pgxpool.New(ctx, "postgres://nopwd@127.0.0.1:1/nodb")
	if err != nil {
		t.Fatalf("dead pool: %v", err)
	}
	defer deadPool.Close()
	h := &Handler{sessions: ts.sessions, devices: NewDeviceRegistry(deadPool)}

	req := httptest.NewRequest(http.MethodGet, "/v1/sync/state", nil)
	req.Header.Set("Authorization", "Bearer "+strings.Repeat("ab", 32))
	_, _, err = h.authSync(req)
	if !errors.Is(err, errAuthInfra) {
		t.Fatalf("authSync with a dead backend = %v, want errAuthInfra", err)
	}

	// The wire mapping: infra -> 5xx, invalid credential -> 401.
	rec := httptest.NewRecorder()
	writeAuthError(rec, err)
	if rec.Code != http.StatusInternalServerError {
		t.Fatalf("writeAuthError(infra) = %d, want 500", rec.Code)
	}
	rec2 := httptest.NewRecorder()
	writeAuthError(rec2, errAuthUnauthorized)
	if rec2.Code != http.StatusUnauthorized {
		t.Fatalf("writeAuthError(unauthorized) = %d, want 401", rec2.Code)
	}

	// Regression: an unknown-but-well-formed token on the REAL pool is still
	// a plain invalid credential (401), not an infra failure.
	_, _, err = ts.handler.authSync(req)
	if !errors.Is(err, errAuthUnauthorized) {
		t.Fatalf("authSync unknown token = %v, want errAuthUnauthorized", err)
	}
}

// ---- ADR-031: liveness gate on device-token writes (task 1) ----
//
// A device token bound to a profile that is no longer LIVE (tombstoned or
// wiped) loses WRITE authority: profile-scoped ops are held per-op with
// DEVICE_PROFILE_NOT_LIVE (hold semantics D2: the op is NOT cached, the
// client keeps it in its outbox). Reads are unaffected (D4); sessions and
// unbound devices are unaffected (D5). The five tests pin the tombstone,
// wipe, revival, account-scoped and unbound boundaries.

// TestDeviceTokenPushDeadBindingHeld: a tombstoned binding holds every
// profile-scoped op the device-scope gate would otherwise judge - a NEW list
// AND a watchlist op - with DEVICE_PROFILE_NOT_LIVE, and commits nothing.
func TestDeviceTokenPushDeadBindingHeld(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	profile := seedPairingProfile(t, account)
	session := ts.token(t, account)
	_, devToken := seedDeviceWithToken(t, account, "TV One", "tizen", &profile)

	pushOneDev := func(t *testing.T, token string, op PushOp) PushResultItem {
		t.Helper()
		resp := ts.post(t, "/v1/sync/push", token, map[string]any{"ops": []PushOp{op}})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("push status = %d (body: %s)", resp.StatusCode, readRespBody(t, resp))
		}
		var body PushResponse
		if err := json.Unmarshal([]byte(readRespBody(t, resp)), &body); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(body.Results) != 1 {
			t.Fatalf("results = %+v, want exactly 1", body.Results)
		}
		return body.Results[0]
	}

	// Tombstone the bound profile through the SESSION: the session path is
	// not gated (D5), so the delete applies as before.
	if r := pushOneDev(t, session, mkProfileDeleteOp(profile)); r.Status != "applied" {
		t.Fatalf("session profile delete = %+v, want applied", r)
	}

	// A NEW list under the dead binding: held, and the row is not created.
	newListID := newUUID()
	listRes := pushOneDev(t, devToken, PushOp{
		OpID:      uuid.NewString(),
		Entity:    "lists",
		EntityKey: newListID.String(),
		Fields: map[string]any{
			"profileId": profile.String(), "name": "Dead List", "createdAt": float64(1700000000),
		},
	})
	if listRes.Status != "rejected" || listRes.Code != CodeDeviceProfileNotLive {
		t.Fatalf("dead-binding list result = %+v, want rejected %s", listRes, CodeDeviceProfileNotLive)
	}
	var lists int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM user_lists WHERE account_id = $1 AND list_id = $2`,
		account, newListID).Scan(&lists); err != nil {
		t.Fatalf("count dead-binding lists: %v", err)
	}
	if lists != 0 {
		t.Fatalf("dead binding committed %d list rows, want 0 (held op must not write)", lists)
	}

	// The gate covers ALL profile-scoped entities, not just lists: a
	// watchlist op under the dead binding is held the same way.
	wlRes := pushOneDev(t, devToken, mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 7), 7, 1700000007))
	if wlRes.Status != "rejected" || wlRes.Code != CodeDeviceProfileNotLive {
		t.Fatalf("dead-binding watchlist result = %+v, want rejected %s", wlRes, CodeDeviceProfileNotLive)
	}
}

// TestDeviceTokenPushPostWipeHold: a privacy wipe hard-deletes the profile
// rows (ADR-029); a device pushing with the CURRENT generation that recreates
// the profile under the wiped UUID is held (Finding 2), and the row is not
// recreated.
func TestDeviceTokenPushPostWipeHold(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	profile := seedPairingProfile(t, account)
	_, devToken := seedDeviceWithToken(t, account, "TV One", "tizen", &profile)

	// Wipe: hard-deletes every account-scoped row (profiles included) and
	// raises wipe_generation to 1. Device entities are untouched.
	res, err := newSvc(t).WipeUserData(context.Background(), account)
	if err != nil {
		t.Fatalf("wipe: %v", err)
	}
	if res.Generation != 1 {
		t.Fatalf("wipe generation = %d, want 1", res.Generation)
	}

	// Device push with the CURRENT generation (a stale one would trip the
	// generation gate before the liveness gate ever runs): profile create
	// under the wiped UUID.
	create := mkProfileOp(map[string]any{
		"name": "Wiped Profile", "kind": "adult", "familyVisible": true,
	})
	create.EntityKey = profile.String()
	resp := ts.post(t, "/v1/sync/push", devToken, map[string]any{
		"ops":        []PushOp{create},
		"generation": 1,
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("post-wipe push status = %d (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
	var body PushResponse
	if err := json.Unmarshal([]byte(readRespBody(t, resp)), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(body.Results) != 1 {
		t.Fatalf("results = %+v, want exactly 1", body.Results)
	}
	if r := body.Results[0]; r.Status != "rejected" || r.Code != CodeDeviceProfileNotLive {
		t.Fatalf("post-wipe profile create = %+v, want rejected %s", r, CodeDeviceProfileNotLive)
	}

	// The wiped UUID was not recreated.
	var rows int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM profiles WHERE account_id = $1 AND profile_id = $2`,
		account, profile).Scan(&rows); err != nil {
		t.Fatalf("count wiped profiles: %v", err)
	}
	if rows != 0 {
		t.Fatalf("wiped UUID recreated %d profile rows, want 0 (held op must not write)", rows)
	}
}

// TestDeviceTokenPushRevivalReleasesHold: revival (legal, ADR-017) makes the
// binding live again: the list op held under the tombstone applies after the
// revival and stores under the profile. The liveness verdict is per-request,
// so the revival (a previous request) releases the hold on the next push.
func TestDeviceTokenPushRevivalReleasesHold(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	profile := seedPairingProfile(t, account)
	session := ts.token(t, account)
	_, devToken := seedDeviceWithToken(t, account, "TV One", "tizen", &profile)

	pushOneDev := func(t *testing.T, token string, op PushOp) PushResultItem {
		t.Helper()
		resp := ts.post(t, "/v1/sync/push", token, map[string]any{"ops": []PushOp{op}})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("push status = %d (body: %s)", resp.StatusCode, readRespBody(t, resp))
		}
		var body PushResponse
		if err := json.Unmarshal([]byte(readRespBody(t, resp)), &body); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(body.Results) != 1 {
			t.Fatalf("results = %+v, want exactly 1", body.Results)
		}
		return body.Results[0]
	}

	// Tombstone the bound profile (session path); the result carries the
	// tombstone row's seq, which the revival must bind to.
	del := pushOneDev(t, session, mkProfileDeleteOp(profile))
	if del.Status != "applied" {
		t.Fatalf("session profile delete = %+v, want applied", del)
	}

	newListID := newUUID()
	heldOpID := newUUID()
	listOp := func() PushOp {
		return PushOp{
			OpID:      heldOpID.String(),
			Entity:    "lists",
			EntityKey: newListID.String(),
			Fields: map[string]any{
				"profileId": profile.String(), "name": "Revived List", "createdAt": float64(1700000000),
			},
		}
	}
	t.Cleanup(func() {
		mustExec(t, `DELETE FROM user_lists WHERE account_id = $1 AND list_id = $2`, account, newListID)
		mustExec(t, `DELETE FROM sync_ops WHERE account_id = $1 AND op_id = $2`, account, heldOpID)
	})

	// Under the dead binding: held.
	if r := pushOneDev(t, devToken, listOp()); r.Status != "rejected" || r.Code != CodeDeviceProfileNotLive {
		t.Fatalf("held list result = %+v, want rejected %s", r, CodeDeviceProfileNotLive)
	}
	// D2 pin: the held op is NOT cached - a later retry with the SAME opId
	// must re-evaluate, not replay a cached hold.
	var cached int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM sync_ops WHERE account_id = $1 AND op_id = $2`,
		account, heldOpID).Scan(&cached); err != nil {
		t.Fatalf("scan sync_ops for held op: %v", err)
	}
	if cached != 0 {
		t.Fatalf("held op cached in sync_ops: %d rows, want 0 (D2: holds are not cached)", cached)
	}

	// Revival through the session: explicit re-add bound to the tombstone
	// seq (shipped-client shape, mirrors TestProfileRevivalCascadeRestoresMarkedRows).
	revive := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "profile",
		EntityKey: profile.String(),
		Intent:    "add",
		Revive:    ptr(true),
		BaseSeq:   ptr(del.Seq),
		Fields: map[string]any{
			"name": "Seed", "kind": "adult", "familyVisible": true, "dataEpoch": "1",
		},
	}
	if r := pushOneDev(t, session, revive); r.Status != "applied" {
		t.Fatalf("profile revival = %+v, want applied", r)
	}

	// The SAME held op retried (same OpID): applied - the revival released
	// the hold and the held result was never cached (D2), so the retry
	// re-evaluated instead of replaying a cached hold.
	if r := pushOneDev(t, devToken, listOp()); r.Status != "applied" {
		t.Fatalf("post-revival list result = %+v, want applied", r)
	}
	var owner uuid.UUID
	if err := testPool.QueryRow(context.Background(),
		`SELECT profile_id FROM user_lists WHERE account_id = $1 AND list_id = $2`,
		account, newListID).Scan(&owner); err != nil {
		t.Fatalf("scan revived list: %v", err)
	}
	if owner != profile {
		t.Fatalf("revived list owner = %v, want %v", owner, profile)
	}
}

// TestDeviceTokenPushAccountScopedPassesDeadBinding: D5 boundary - the
// liveness gate does NOT touch account-scoped entities: a torrent op under a
// dead binding applies as before.
func TestDeviceTokenPushAccountScopedPassesDeadBinding(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	profile := seedPairingProfile(t, account)
	session := ts.token(t, account)
	_, devToken := seedDeviceWithToken(t, account, "TV One", "tizen", &profile)
	infohash := randomInfohash(t)
	t.Cleanup(func() {
		mustExec(t, `DELETE FROM torrents WHERE infohash = $1`, infohash)
	})

	pushOneDev := func(t *testing.T, token string, op PushOp) PushResultItem {
		t.Helper()
		resp := ts.post(t, "/v1/sync/push", token, map[string]any{"ops": []PushOp{op}})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("push status = %d (body: %s)", resp.StatusCode, readRespBody(t, resp))
		}
		var body PushResponse
		if err := json.Unmarshal([]byte(readRespBody(t, resp)), &body); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(body.Results) != 1 {
			t.Fatalf("results = %+v, want exactly 1", body.Results)
		}
		return body.Results[0]
	}

	// Tombstone the bound profile (session path).
	if r := pushOneDev(t, session, mkProfileDeleteOp(profile)); r.Status != "applied" {
		t.Fatalf("session profile delete = %+v, want applied", r)
	}

	// Account-scoped torrent under the dead binding: applied (the gate keeps
	// torrents out of scope - owner decision п.6 / ADR-031 D5).
	torrentRes := pushOneDev(t, devToken, PushOp{
		OpID:      uuid.NewString(),
		Entity:    "torrent",
		EntityKey: infohash,
		Intent:    "update",
		Fields: map[string]any{
			"title": "Device TV", "sizeBytes": float64(10), "addedAt": float64(1700000002),
		},
	})
	if torrentRes.Status != "applied" {
		t.Fatalf("torrent under dead binding = %+v, want applied (account-scoped)", torrentRes)
	}
}

// TestDeviceTokenPushUnboundUnchangedDeadBinding: D5 boundary - an UNBOUND
// device's behaviour is unchanged under a dead binding: a profile-scoped op
// is still rejected PROFILE_SCOPE_MISMATCH (fail closed), NOT the liveness
// code, and a session write under the dead profile follows the usual rules
// (the liveness gate is device-token only).
func TestDeviceTokenPushUnboundUnchangedDeadBinding(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	profile := seedPairingProfile(t, account)
	session := ts.token(t, account)
	_, unboundToken := seedDeviceWithToken(t, account, "Speaker", "webos", nil)

	pushOneDev := func(t *testing.T, token string, op PushOp) PushResultItem {
		t.Helper()
		resp := ts.post(t, "/v1/sync/push", token, map[string]any{"ops": []PushOp{op}})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("push status = %d (body: %s)", resp.StatusCode, readRespBody(t, resp))
		}
		var body PushResponse
		if err := json.Unmarshal([]byte(readRespBody(t, resp)), &body); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(body.Results) != 1 {
			t.Fatalf("results = %+v, want exactly 1", body.Results)
		}
		return body.Results[0]
	}

	// Tombstone the profile (session path).
	if r := pushOneDev(t, session, mkProfileDeleteOp(profile)); r.Status != "applied" {
		t.Fatalf("session profile delete = %+v, want applied", r)
	}

	// Unbound device, lists op under the dead profile: still
	// PROFILE_SCOPE_MISMATCH - NOT the liveness code (unbound behaviour is
	// unchanged, D5).
	unboundList := pushOneDev(t, unboundToken, PushOp{
		OpID:      uuid.NewString(),
		Entity:    "lists",
		EntityKey: newUUID().String(),
		Fields: map[string]any{
			"profileId": profile.String(), "name": "Unbound", "createdAt": float64(1700000005),
		},
	})
	if unboundList.Status != "rejected" || unboundList.Code != CodeProfileScopeMismatch {
		t.Fatalf("unbound lists under dead binding = %+v, want rejected %s", unboundList, CodeProfileScopeMismatch)
	}

	// Session write under the dead profile: applied per the usual rules (the
	// session is not subject to the liveness gate, D5).
	sessWatch := pushOneDev(t, session, mkWatchlistOp(uuid.NewString(), watchlistKey(profile, 8), 8, 1700000008))
	if sessWatch.Status != "applied" {
		t.Fatalf("session watchlist under dead profile = %+v, want applied (usual rules)", sessWatch)
	}
}

// TestDeviceTokenPushIntraBatchDeleteHoldsRest: ADR-031 D1 (builder check
// Q1) - the bound profile's delete commits INSIDE the same batch as a later
// write. The liveness verdict is computed once per request (before the batch
// starts, while the binding is still live), so the delete-op's commit flips
// the request's verdict dead mid-batch: every later op in the SAME batch sees
// the binding as dead and is held. This closes the window where a delete-op +
// write-op under the same UUID in one batch would let the write commit rows
// WITHOUT a cascade_deleted_by marker - a future revival (cascade restore by
// marker) could then resurrect data the user deleted.
func TestDeviceTokenPushIntraBatchDeleteHoldsRest(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	profile := seedPairingProfile(t, account)
	session := ts.token(t, account)
	_, devToken := seedDeviceWithToken(t, account, "TV One", "tizen", &profile)

	newListID := newUUID()
	t.Cleanup(func() {
		mustExec(t, `DELETE FROM user_lists WHERE account_id = $1 AND list_id = $2`, account, newListID)
	})

	pushOneDev := func(t *testing.T, token string, op PushOp) PushResultItem {
		t.Helper()
		resp := ts.post(t, "/v1/sync/push", token, map[string]any{"ops": []PushOp{op}})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("push status = %d (body: %s)", resp.StatusCode, readRespBody(t, resp))
		}
		var body PushResponse
		if err := json.Unmarshal([]byte(readRespBody(t, resp)), &body); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(body.Results) != 1 {
			t.Fatalf("results = %+v, want exactly 1", body.Results)
		}
		return body.Results[0]
	}

	// ONE device push, TWO ops in one batch (order matters): first the delete
	// of the BOUND profile, then a fresh list under the same UUID. At verdict
	// time the binding was live; without the intra-batch flip the list op
	// would pass every gate and commit.
	resp := ts.post(t, "/v1/sync/push", devToken, map[string]any{
		"ops": []PushOp{
			mkProfileDeleteOp(profile),
			{
				OpID:      uuid.NewString(),
				Entity:    "lists",
				EntityKey: newListID.String(),
				Fields: map[string]any{
					"profileId": profile.String(), "name": "Leak Probe", "createdAt": float64(1700000000),
				},
			},
		},
	})
	if resp.StatusCode != http.StatusOK {
		t.Fatalf("batch push status = %d (body: %s)", resp.StatusCode, readRespBody(t, resp))
	}
	var body PushResponse
	if err := json.Unmarshal([]byte(readRespBody(t, resp)), &body); err != nil {
		t.Fatalf("decode: %v", err)
	}
	if len(body.Results) != 2 {
		t.Fatalf("results = %+v, want exactly 2", body.Results)
	}
	if r := body.Results[0]; r.Status != "applied" {
		t.Fatalf("in-batch profile delete = %+v, want applied", r)
	}
	if r := body.Results[1]; r.Status != "rejected" || r.Code != CodeDeviceProfileNotLive {
		t.Fatalf("post-delete list result = %+v, want rejected %s", r, CodeDeviceProfileNotLive)
	}

	// The window is closed: the list row was never created (a committed row
	// would carry no cascade_deleted_by marker and could leak into a revival).
	var lists int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM user_lists WHERE account_id = $1 AND list_id = $2`,
		account, newListID).Scan(&lists); err != nil {
		t.Fatalf("count leak-probe lists: %v", err)
	}
	if lists != 0 {
		t.Fatalf("intra-batch list committed %d rows, want 0 (the window must stay closed)", lists)
	}

	// Revival leak control: revive the profile through the session (BaseSeq =
	// the tombstone seq carried by the batch's delete result), then pull with
	// the device token: the injected list row must be ABSENT from the changes
	// - it never existed, so the revival cascade has nothing to resurrect for
	// it. (The seeded profile row itself may legitimately appear.)
	revive := PushOp{
		OpID:      uuid.NewString(),
		Entity:    "profile",
		EntityKey: profile.String(),
		Intent:    "add",
		Revive:    ptr(true),
		BaseSeq:   ptr(body.Results[0].Seq),
		Fields: map[string]any{
			"name": "Seed", "kind": "adult", "familyVisible": true, "dataEpoch": "1",
		},
	}
	if r := pushOneDev(t, session, revive); r.Status != "applied" {
		t.Fatalf("profile revival = %+v, want applied", r)
	}
	pullResp := ts.get(t, "/v1/sync/pull?cursor=0", devToken)
	if pullResp.StatusCode != http.StatusOK {
		t.Fatalf("device pull status = %d (body: %s)", pullResp.StatusCode, readRespBody(t, pullResp))
	}
	var pullBody PullResponse
	if err := json.Unmarshal([]byte(readRespBody(t, pullResp)), &pullBody); err != nil {
		t.Fatalf("decode pull: %v", err)
	}
	for _, ch := range pullBody.Changes {
		if ch.Entity == "lists" && ch.EntityKey == newListID.String() {
			t.Fatalf("revival delivered the injected list row %q: %+v (row must never exist)",
				ch.EntityKey, ch)
		}
	}
}

// TestDeviceTokenPushListItemsDeadBindingHeld: the liveness branch of the
// stored-owner gate (the lists/listItems block in commitOp) is the ONLY
// liveness check a listItems op can reach: listItems own no profile owner
// (Nil), so the owner-match liveness gate above never fires for them, and
// they are not profile-scoped, so the device-scope gate skips them too.
// Without this branch a listItems op under a dead binding would pass the
// stored-owner gate - the cascade-tombstoned parent list row still resolves
// to the binding's profile - and commit an item row with NO
// cascade_deleted_by marker: the same unmarked-row revival-leak class the
// intra-batch flip closes (final whole-branch review Minor #1).
func TestDeviceTokenPushListItemsDeadBindingHeld(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	profile := seedPairingProfile(t, account)
	session := ts.token(t, account)
	_, devToken := seedDeviceWithToken(t, account, "TV One", "tizen", &profile)

	// A live list under P seeded BEFORE the tombstone: the cascade leaves
	// the row in place (deleted + cascade_deleted_by), so the stored-owner
	// query inside the gate still resolves it to P.
	listID := seedUserList(t, account, profile, "Dead List Items")
	heldOpID := newUUID()
	t.Cleanup(func() {
		mustExec(t, `DELETE FROM user_list_items WHERE account_id = $1 AND list_id = $2`, account, listID)
		mustExec(t, `DELETE FROM user_lists WHERE account_id = $1 AND list_id = $2`, account, listID)
	})

	pushOneDev := func(t *testing.T, token string, op PushOp) PushResultItem {
		t.Helper()
		resp := ts.post(t, "/v1/sync/push", token, map[string]any{"ops": []PushOp{op}})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("push status = %d (body: %s)", resp.StatusCode, readRespBody(t, resp))
		}
		var body PushResponse
		if err := json.Unmarshal([]byte(readRespBody(t, resp)), &body); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(body.Results) != 1 {
			t.Fatalf("results = %+v, want exactly 1", body.Results)
		}
		return body.Results[0]
	}

	// Tombstone the bound profile through the SESSION: the session path is
	// not gated (D5), so the delete applies as before.
	if r := pushOneDev(t, session, mkProfileDeleteOp(profile)); r.Status != "applied" {
		t.Fatalf("session profile delete = %+v, want applied", r)
	}

	// The listItems op under the dead binding: held with the liveness code,
	// and no item row is created.
	itemRes := pushOneDev(t, devToken, PushOp{
		OpID:      heldOpID.String(),
		Entity:    "listItems",
		EntityKey: composite(listID.String(), "movie", 550),
		Fields:    map[string]any{"addedAt": float64(1700000001)},
	})
	if itemRes.Status != "rejected" || itemRes.Code != CodeDeviceProfileNotLive {
		t.Fatalf("dead-binding listItems result = %+v, want rejected %s", itemRes, CodeDeviceProfileNotLive)
	}
	var items int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM user_list_items WHERE account_id = $1 AND list_id = $2`,
		account, listID).Scan(&items); err != nil {
		t.Fatalf("count dead-binding listItems: %v", err)
	}
	if items != 0 {
		t.Fatalf("dead binding committed %d item rows, want 0 (held op must not write)", items)
	}

	// Hold semantics D2 (T1-M3): the held op is NOT cached - sync_ops holds
	// no row for its opId, so the client's later replay still applies.
	var cached int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM sync_ops WHERE account_id = $1 AND op_id = $2`,
		account, heldOpID).Scan(&cached); err != nil {
		t.Fatalf("count held-op cache rows: %v", err)
	}
	if cached != 0 {
		t.Fatalf("held op cached %d sync_ops rows, want 0 (D2: holds are not cached)", cached)
	}
}

// TestDeviceTokenPushDeadBindingForeignProfileHeld: ADR-031 D1 precedence -
// the liveness verdict applies to EVERY profile-scoped op of a dead-bound
// device, BEFORE the owner comparison: an op targeting a DIFFERENT (live)
// profile is held with DEVICE_PROFILE_NOT_LIVE, not PROFILE_SCOPE_MISMATCH -
// a dead binding is a more fundamental failure than a scope mismatch, and
// the op stays held (D2) until re-pairing/revival instead of being dropped
// as a plain rejection.
func TestDeviceTokenPushDeadBindingForeignProfileHeld(t *testing.T) {
	ts := newTestServer(t, 1000)
	account := newUUID()
	bound := seedPairingProfile(t, account)
	other := seedPairingProfile(t, account)
	session := ts.token(t, account)
	_, devToken := seedDeviceWithToken(t, account, "TV One", "tizen", &bound)

	pushOneDev := func(t *testing.T, token string, op PushOp) PushResultItem {
		t.Helper()
		resp := ts.post(t, "/v1/sync/push", token, map[string]any{"ops": []PushOp{op}})
		if resp.StatusCode != http.StatusOK {
			t.Fatalf("push status = %d (body: %s)", resp.StatusCode, readRespBody(t, resp))
		}
		var body PushResponse
		if err := json.Unmarshal([]byte(readRespBody(t, resp)), &body); err != nil {
			t.Fatalf("decode: %v", err)
		}
		if len(body.Results) != 1 {
			t.Fatalf("results = %+v, want exactly 1", body.Results)
		}
		return body.Results[0]
	}

	// Tombstone the BOUND profile through the session (D5: ungated).
	if r := pushOneDev(t, session, mkProfileDeleteOp(bound)); r.Status != "applied" {
		t.Fatalf("session profile delete = %+v, want applied", r)
	}

	// A watchlist op under ANOTHER (live) profile: held with the liveness
	// code, and no row is committed under the other profile.
	wlRes := pushOneDev(t, devToken, mkWatchlistOp(uuid.NewString(), watchlistKey(other, 553), 553, 1700000007))
	if wlRes.Status != "rejected" || wlRes.Code != CodeDeviceProfileNotLive {
		t.Fatalf("dead-binding foreign-profile watchlist = %+v, want rejected %s", wlRes, CodeDeviceProfileNotLive)
	}
	var rows int
	if err := testPool.QueryRow(context.Background(),
		`SELECT count(*) FROM user_watchlist WHERE account_id = $1 AND profile_id = $2`,
		account, other).Scan(&rows); err != nil {
		t.Fatalf("count foreign watchlist rows: %v", err)
	}
	if rows != 0 {
		t.Fatalf("dead binding committed %d rows under the foreign profile, want 0 (held op must not write)", rows)
	}
}
