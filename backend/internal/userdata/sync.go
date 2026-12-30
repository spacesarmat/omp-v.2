package userdata

import (
	"context"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"math"
	"reflect"
	"regexp"
	"sort"
	"strconv"
	"strings"
	"time"
	"unicode/utf8"

	"github.com/google/uuid"
	"github.com/jackc/pgx/v5"
	"github.com/jackc/pgx/v5/pgxpool"
	"golang.org/x/text/unicode/norm"
)

// ---- /v1/sync/* wire contract (spec «Контракт /v1/sync/*», client
// modules/userdata/src/types.ts is the reference shape). ----

// PushRequest is the POST /v1/sync/push body. Generation is the last
// wipe_generation the client observed (ADR-029); a mismatch with the
// server value rejects the whole batch with ErrFullResyncRequired.
type PushRequest struct {
	DeviceID   string   `json:"deviceId"`
	Cursor     int64    `json:"cursor"`
	Generation int64    `json:"generation"`
	Ops        []PushOp `json:"ops"`

	// deviceScope carries the server-side device-token binding into the push
	// pipeline (task 4.8, owner decision п.6). The handler sets it for
	// device-token principals; it stays nil for user sessions and for every
	// direct Service.Push caller (the test suite). Unexported on purpose:
	// encoding/json never populates it, so a wire body cannot smuggle a
	// scope in (the account always comes from the authenticated principal).
	deviceScope *pushScope

	// clientVersion carries the push request's X-Client-Version header
	// (ADR-030 phase 3, D5.2/F4): the client's self-declared app version
	// that gates the deviceId verification. Unexported on purpose:
	// encoding/json never populates it - only the handler sets it from the
	// header - so a wire body cannot smuggle a version into the gate. Empty
	// means the client declared no version (legacy: the gate stays off for
	// it).
	clientVersion string
	// principalDeviceID is the device a device-token principal authenticates
	// with (the token's own device); the handler sets it for device-token
	// principals, it stays nil for user sessions and for every direct
	// Service.Push caller. Under an active verification gate the body's
	// deviceId must equal it (owner decision 3: attribution + consent rule
	// 15). Unexported for the same reason as clientVersion: never taken
	// from the wire body.
	principalDeviceID *uuid.UUID
}

// pushScope is the device-token binding a push runs under. ProfileID is
// uuid.Nil for an unbound device: profile-scoped ops then fail closed
// (PROFILE_SCOPE_MISMATCH - the pairing flow always binds a profile, so an
// unbound token can only originate from direct DB seeding), while
// account-scoped entities (torrents, torrent links, list items) stay allowed.
type pushScope struct {
	profileID uuid.UUID
	// bindingLive is the per-request liveness verdict (ADR-031 D1): true
	// while the bound profile row exists and is not tombstoned. Computed
	// once per Push after lockAccount; flipped dead mid-batch when the
	// bound profile's delete-op commits (Task 2, builder check Q1). Never
	// read for an unbound scope (profileID == uuid.Nil) or a session.
	bindingLive bool
}

// PushOp is one op in the push body (wire shape; device-local metadata is
// stripped by the client before sending).
type PushOp struct {
	OpID             string         `json:"opId"`
	Entity           string         `json:"entity"`
	EntityKey        string         `json:"entityKey"`
	Fields           map[string]any `json:"fields"`
	Deleted          *bool          `json:"deleted,omitempty"`
	Intent           string         `json:"intent,omitempty"`
	Revive           *bool          `json:"revive,omitempty"`
	ConsentToken     *string        `json:"consentToken,omitempty"`
	ProfileDataEpoch *string        `json:"profileDataEpoch,omitempty"`
	ClientTime       *int64         `json:"clientTime,omitempty"`
	BaseSeq          *int64         `json:"baseSeq,omitempty"`
}

// PushResultItem is the per-op outcome (status: applied|conflict|rejected).
type PushResultItem struct {
	OpID   string         `json:"opId"`
	Status string         `json:"status"`
	Seq    int64          `json:"seq,omitempty"`
	Server map[string]any `json:"server,omitempty"`
	Code   string         `json:"code,omitempty"`
	// dataChanged is an INTERNAL marker (unexported: encoding/json ignores
	// it, the wire contract is unchanged): the op's result is not "applied",
	// but the transaction DID write the account's data - the torrent
	// conflict-raise flips metadata_conflict at a fresh seq. The handler owes
	// a userdata.changed notice when anyApplied sees it (CodeRabbit PR #52 /
	// Greptile PR #52 G3: a repeat conflict leaves it false - silent).
	dataChanged bool
}

// PushResponse is the push response. Cursor is the informational server seq
// at commit time - NOT a safe pull cursor (spec rule 6). Generation is the
// account's current wipe_generation (ADR-029): clients store it next to
// their cursor and send it with every sync request.
type PushResponse struct {
	Results    []PushResultItem `json:"results"`
	Cursor     int64            `json:"cursor"`
	Generation int64            `json:"generation"`
}

// PullChange is one delivered revision.
type PullChange struct {
	Entity    string         `json:"entity"`
	EntityKey string         `json:"entityKey"`
	Fields    map[string]any `json:"fields"`
	Deleted   bool           `json:"deleted"`
	Seq       int64          `json:"seq"`
}

// PullResponse is the GET /v1/sync/pull response. Generation is the
// account's current wipe_generation (ADR-029).
type PullResponse struct {
	Changes    []PullChange `json:"changes"`
	NextCursor int64        `json:"nextCursor"`
	HasMore    bool         `json:"hasMore"`
	Generation int64        `json:"generation"`
}

// SyncStateResponse is the GET /v1/sync/state response: the account's
// current sync cursor, the number of live WS connections (devices) and the
// server time. Informational only: clients must NOT use Cursor for sync
// decisions - pull/push/bootstrap remain the source of truth (spec).
type SyncStateResponse struct {
	Cursor     int64     `json:"cursor"`
	Devices    int       `json:"devices"`
	ServerTime time.Time `json:"serverTime"`
}

// BootstrapResponse is the POST /v1/sync/bootstrap response: one
// transactional snapshot slice (latest revision per entity key) + cursor.
// Generation is the account's current wipe_generation (ADR-029): the
// bootstrap response never gates on the client's value - recovery must
// always succeed - it only refreshes the client's stored generation.
type BootstrapResponse struct {
	Snapshot   map[string][]map[string]any `json:"snapshot"`
	Cursor     int64                       `json:"cursor"`
	Generation int64                       `json:"generation"`
}

// Service limits (plan task 4.2: batch limit 200, body limit 256 KiB;
// plan task 4.5: personal profile limit - spec «Профили»: до 8 на аккаунт).
const (
	MaxPushOps       = 200
	MaxPushBodyBytes = 256 * 1024
	// MaxPersonalProfiles: live (non-deleted) profiles per account; a
	// tombstoned profile frees its slot.
	MaxPersonalProfiles = 8
)

// Rejection codes (spec rules; the client drops plain rejections with a
// persisted reason log).
const (
	CodeEntityUnknown  = "ENTITY_UNKNOWN"
	CodeFamilyReadOnly = "PROFILE_FAMILY_READONLY"
	CodeEpochRequired  = "PROFILE_DATA_EPOCH_REQUIRED"
	CodeTombstoned     = "TOMBSTONED"
	CodeStaleRevival   = "STALE_REVIVAL"
	// Rule 7/12: an update-op to an entity that does not exist on the server.
	CodeEntityNotFound = "ENTITY_NOT_FOUND"
	// Rule 16 (rule 2 exception): a progress/history op with a stale epoch.
	CodeStaleEpoch = "PROFILE_DATA_STALE_EPOCH"
	// ADR-039: malformed delete-op or invalid watchlist status/updatedAt.
	CodeDeleteOpInvalid           = "DELETE_OP_INVALID"
	CodeWatchlistStatusInvalid    = "WATCHLIST_STATUS_INVALID"
	CodeWatchlistUpdatedAtInvalid = "WATCHLIST_UPDATED_AT_INVALID"
	CodeDeviceNameInvalid         = "DEVICE_NAME_INVALID"
	// Spec «Профили» (plan task 4.5): server-side profile field format
	// validation - one code per invalid field.
	CodeProfileNameInvalid     = "PROFILE_NAME_INVALID"
	CodeProfileKindInvalid     = "PROFILE_KIND_INVALID"
	CodeProfileMaturityInvalid = "PROFILE_MATURITY_INVALID"
	CodeProfilePinHashInvalid  = "PROFILE_PIN_HASH_INVALID"
	// Spec «Профили» (plan task 4.5, task 2): profile create requirements -
	// case-insensitive name uniqueness among live profiles and the
	// per-account personal profile limit (MaxPersonalProfiles).
	CodeProfileNameTaken = "PROFILE_NAME_TAKEN"
	CodeProfileLimit     = "PROFILE_LIMIT"
	// Spec «Дубликаты торрентов» (plan task 4.6, ADR-019): torrent field
	// format validation - one code per invalid field, mirroring the profile
	// codes above - and the metadata-conflict result for a duplicate infohash
	// whose synced metadata diverges (decision 6: no intent qualifier).
	CodeTorrentTitleInvalid     = "TORRENT_TITLE_INVALID"
	CodeTorrentSizeInvalid      = "TORRENT_SIZE_INVALID"
	CodeTorrentCategoryInvalid  = "TORRENT_CATEGORY_INVALID"
	CodeTorrentFileIndexInvalid = "TORRENT_FILE_INDEX_INVALID"
	CodeTorrentMetadataMismatch = "TORRENT_METADATA_MISMATCH"
	// ADR-019 amendment (ackMetadataConflict): the ack field is an op-level
	// instruction that must be a JSON boolean when present - a non-boolean is
	// rejected per-op instead of being silently coerced (same raw-field
	// rationale as the TORRENT_*_INVALID codes above).
	CodeTorrentAckInvalid = "TORRENT_ACK_INVALID"
	// Owner decision п.6 (task 4.8): a device token is bound to ONE profile
	// server-side at approve; a profile-scoped op whose owner differs from
	// the token's binding is rejected per-op. SCREAMING like every other
	// per-op reject code above.
	CodeProfileScopeMismatch = "PROFILE_SCOPE_MISMATCH"
	// ADR-031 D1/D2: a device token bound to a profile that is no longer live
	// (tombstoned or wiped) loses write authority: every profile-scoped op that
	// the device-scope gate would otherwise judge is rejected per-op with this
	// HOLD code (the op is NOT cached; the client keeps it in the outbox and
	// surfaces "profile deleted - re-pairing required"). Session and unbound
	// devices are unaffected (D5); reads are unaffected (D4).
	CodeDeviceProfileNotLive = "DEVICE_PROFILE_NOT_LIVE"
	// ADR-030 phase 3 (D5.2/F4): under an ACTIVE verification gate, a push
	// whose deviceId is not a registered device of the actor's account - or,
	// for a device-token principal, whose body deviceId is not the token's own
	// device (owner decision 3) - holds the WHOLE batch under this code. Like
	// the consent/staleEpoch holds above, the op is NOT discarded: the client
	// keeps it in the outbox and retries after registering the device (D7.4:
	// an unparseable/empty deviceId fails closed as unknown). Sessions and
	// ungated (legacy) clients are unaffected.
	CodeDeviceUnknown = "DEVICE_UNKNOWN"
)

var (
	// ErrBatchTooLarge: more ops than MaxPushOps in one push.
	ErrBatchTooLarge = errors.New("userdata: push batch too large")
	// ErrBodyTooLarge: serialized push payload over MaxPushBodyBytes.
	ErrBodyTooLarge = errors.New("userdata: push body too large")
	// ErrFullResyncRequired: the client sits OUTSIDE the deliverable state -
	// either its cursor is below retained_seq (rule 6: purged revisions can
	// no longer be delivered by pull), or above last_seq (Greptile PR #46
	// P1: server-issued cursors never exceed last_seq and only a privacy
	// wipe lowers it, so an ahead cursor is a pre-wipe device or a broken
	// client), or its wipe_generation differs from the server's (ADR-029:
	// the device predates a privacy wipe, or is broken - post-wipe pushes
	// can raise last_seq back above a stale cursor, so the cursor gates
	// alone leave that window open). Push applies nothing and Push/Pull
	// return this sentinel as-is: this package does NOT wire it to any
	// status code. The HTTP transport owns that mapping - it must surface
	// the sentinel as HTTP 409 + code FULL_RESYNC_REQUIRED; the client
	// checks the code, not the status, and accepts any error carrying it
	// (modules/userdata/src/sync/pull.ts isFullResyncRequired).
	ErrFullResyncRequired = errors.New("userdata: client cursor outside deliverable range; full resync required")
)

// PostCommitAuditError reports that a push COMMITTED but the post-commit
// deletion audit flush failed (CodeRabbit PR #43). Push returns the committed
// result ALONGSIDE this error so the transport can still publish the change
// notice before answering 5xx; the audit stays incomplete - never false - and
// an opId retry is idempotent. Only post-commit sinks can produce it: task
// 4.4 in-transaction sinks (TxDeletionAuditor) fail INSIDE the transaction,
// so their failures roll the push back and never reach this state.
type PostCommitAuditError struct {
	Err error
}

func (e *PostCommitAuditError) Error() string { return e.Err.Error() }

// Unwrap exposes the underlying sink failure for errors.Is/As.
func (e *PostCommitAuditError) Unwrap() error { return e.Err }

// Service is the server-side sync engine: seq allocation, op commit with
// LWW/tombstone/revival gating, pull delivery and bootstrap snapshots.
type Service struct {
	pool    *pgxpool.Pool
	auditor DeletionAuditor
	// deviceVerifyMinVersion is the minimum client version subject to push
	// deviceId verification (ADR-030 phase 3, D5.2/F4). Empty (default) =
	// the gate is OFF: every client keeps the legacy behavior (no
	// verification). Dark launch: no client sends X-Client-Version yet.
	deviceVerifyMinVersion string
}

// NewService builds the sync service over a pgx pool.
func NewService(pool *pgxpool.Pool) *Service { return &Service{pool: pool} }

// SetDeletionAuditor installs the deletion audit sink (task 4.3). Sinks
// implementing TxDeletionAuditor (task 4.4, e.g. PGDeletionAuditor) are
// recorded INSIDE the push transaction: audit and deletions commit together
// or not at all - a sink failure rolls the push back. Post-commit sinks are
// called AFTER the push commit for every op that applied a deletion:
// entries are buffered inside the transaction and discarded on rollback, so
// the sink never records a deletion that was not committed. A sink error
// after the commit aborts nothing (the deletions are durable) and surfaces
// as a *PostCommitAuditError carrying the committed result. Entries carry
// account / entity / seq / timestamp ONLY - never personal data (privacy
// rule).
func (s *Service) SetDeletionAuditor(a DeletionAuditor) { s.auditor = a }

// SetDeviceVerifyMinVersion installs the minimum client version subject to
// push deviceId verification (ADR-030 phase 3, D5.2/F4): a push is
// verified only when it declares X-Client-Version >= v (versionAtLeast).
// Empty (the default) disables verification entirely - legacy behavior for
// every client. Called at production wiring; tests call it directly.
func (s *Service) SetDeviceVerifyMinVersion(v string) { s.deviceVerifyMinVersion = v }

// ---- entity registry: wire entity <-> typed table mapping ----

// fieldKind drives wire (camelCase JSON) <-> column conversions.
type fieldKind int

const (
	kindStr   fieldKind = iota // text (nullable on wire: omitted when NULL)
	kindInt                    // integer
	kindBool                   // boolean
	kindTS                     // timestamptz <-> epoch-ms number
	kindEpoch                  // bigint <-> decimal string (profile data epoch)
	kindJSON                   // jsonb <-> arbitrary JSON value
)

type wireField struct {
	wire string // camelCase key in fields
	col  string // column name
	kind fieldKind
}

type keyPart struct {
	wire string // wire field name reconstructed from this key column
	col  string // key column
	str  bool   // string part (true) or integer part (false)
	uuid bool   // uuid key column (profile_id/id/list_id): decode as uuid.UUID
}

type entitySpec struct {
	entity    string      // wire entity name
	store     string      // client store name (bootstrap snapshot key)
	table     string      // typed table
	keys      []keyPart   // ordered key columns after account_id
	keyJSON   bool        // entityKey is a JSON array of key parts (else bare string)
	hasDelete bool        // table has a deleted column (tombstones)
	fields    []wireField // payload columns (account_id/key/seq/deleted excluded)
	appendOK  bool        // append-only (history): insert-only, conflict on existing
	cascade   bool        // cascade-capable table (cascade_deleted_by, migration
	// 0005): an explicit upsert clears a stale revival marker so a later
	// profile revival can never restore a row the user deleted individually
	// (Greptile PR #51 P1 / CodeRabbit PR #51)
}

var entitySpecs = map[string]entitySpec{
	"profile": {
		entity: "profile", store: "profiles", table: "profiles",
		keys:      []keyPart{{wire: "profileId", col: "profile_id", str: true}},
		hasDelete: true,
		fields: []wireField{
			{"name", "name", kindStr},
			{"kind", "kind", kindStr},
			{"avatar", "avatar", kindStr},
			{"maturityRating", "maturity_rating", kindStr},
			{"familyVisible", "family_visible", kindBool},
			{"pinHash", "pin_hash", kindStr},
			{"dataEpoch", "data_epoch", kindEpoch},
			{"progressHistoryWiped", "progress_history_wiped", kindBool},
			{"createdAt", "created_at", kindTS},
		},
	},
	"progress": {
		entity: "progress", store: "progress", table: "user_progress",
		keys: []keyPart{
			{wire: "profileId", col: "profile_id", str: true},
			{wire: "mediaType", col: "media_type", str: true},
			{wire: "tmdbId", col: "tmdb_id"},
			{wire: "season", col: "season"},
			{wire: "episode", col: "episode"},
		},
		keyJSON:   true,
		hasDelete: true,
		fields: []wireField{
			{"positionMs", "position_ms", kindInt},
			{"durationMs", "duration_ms", kindInt},
			{"completed", "completed", kindBool},
			{"dataEpoch", "data_epoch", kindEpoch},
			{"updatedAt", "updated_at", kindTS},
		},
	},
	"history": {
		entity: "history", store: "history", table: "user_history",
		// The client history store keys rows by `eventId` (schema.ts keyPath);
		// reconstructFields must emit it or the client apply aborts.
		keys:      []keyPart{{wire: "eventId", col: "id", str: true}},
		hasDelete: true,
		fields: []wireField{
			{"profileId", "profile_id", kindStr},
			{"mediaType", "media_type", kindStr},
			{"tmdbId", "tmdb_id", kindInt},
			{"season", "season", kindInt},
			{"episode", "episode", kindInt},
			{"positionMs", "position_ms", kindInt},
			{"durationMs", "duration_ms", kindInt},
			{"completed", "completed", kindBool},
			{"startedAt", "started_at", kindTS},
			{"endedAt", "ended_at", kindTS},
			{"deviceId", "device_id", kindStr},
			{"deviceName", "device_name", kindStr},
			{"dataEpoch", "data_epoch", kindEpoch},
		},
		appendOK: true,
	},
	"watchlist": {
		entity: "watchlist", store: "watchlist", table: "user_watchlist",
		keys: []keyPart{
			{wire: "profileId", col: "profile_id", str: true},
			{wire: "mediaType", col: "media_type", str: true},
			{wire: "tmdbId", col: "tmdb_id"},
		},
		keyJSON:   true,
		hasDelete: true,
		cascade:   true,
		fields: []wireField{
			{"addedAt", "added_at", kindTS},
			{"status", "status", kindStr},
			{"updatedAt", "updated_at", kindTS},
		},
	},
	"favorites": {
		entity: "favorites", store: "favorites", table: "user_favorites",
		keys: []keyPart{
			{wire: "profileId", col: "profile_id", str: true},
			{wire: "mediaType", col: "media_type", str: true},
			{wire: "tmdbId", col: "tmdb_id"},
		},
		keyJSON:   true,
		hasDelete: true,
		cascade:   true,
		fields:    []wireField{{"addedAt", "added_at", kindTS}},
	},
	"ratings": {
		entity: "ratings", store: "ratings", table: "user_ratings",
		keys: []keyPart{
			{wire: "profileId", col: "profile_id", str: true},
			{wire: "mediaType", col: "media_type", str: true},
			{wire: "tmdbId", col: "tmdb_id"},
		},
		keyJSON:   true,
		hasDelete: true,
		cascade:   true,
		fields:    []wireField{{"value", "value", kindInt}},
	},
	"lists": {
		entity: "lists", store: "lists", table: "user_lists",
		keys:      []keyPart{{wire: "listId", col: "list_id", str: true}},
		hasDelete: true,
		cascade:   true,
		fields: []wireField{
			{"profileId", "profile_id", kindStr},
			{"name", "name", kindStr},
			{"createdAt", "created_at", kindTS},
		},
	},
	"listItems": {
		entity: "listItems", store: "listItems", table: "user_list_items",
		keys: []keyPart{
			{wire: "listId", col: "list_id", str: true},
			{wire: "mediaType", col: "media_type", str: true},
			{wire: "tmdbId", col: "tmdb_id"},
		},
		keyJSON:   true,
		hasDelete: true,
		cascade:   true,
		fields:    []wireField{{"addedAt", "added_at", kindTS}},
	},
	"prefs": {
		entity: "prefs", store: "prefs", table: "user_prefs",
		// The client prefs store keys rows by [profileId, key] (schema.ts
		// keyPath); reconstructFields must emit `key` or the apply aborts.
		keys: []keyPart{
			{wire: "profileId", col: "profile_id", str: true},
			{wire: "key", col: "pref_key", str: true},
		},
		keyJSON:   true,
		hasDelete: true,
		cascade:   true,
		fields:    []wireField{{"value", "value_json", kindJSON}},
	},
	"torrent": {
		entity: "torrent", store: "torrents", table: "torrents",
		keys:      []keyPart{{wire: "infohash", col: "infohash", str: true}},
		hasDelete: true,
		fields: []wireField{
			{"title", "title", kindStr},
			{"sizeBytes", "size_bytes", kindInt},
			{"category", "category", kindStr},
			{"metadataConflict", "metadata_conflict", kindBool},
			{"addedAt", "added_at", kindTS},
			{"lastUsedAt", "last_used_at", kindTS},
		},
	},
	"torrentMediaLinks": {
		entity: "torrentMediaLinks", store: "torrentMediaLinks", table: "torrent_media_links",
		keys: []keyPart{
			{wire: "infohash", col: "infohash", str: true},
			{wire: "mediaType", col: "media_type", str: true},
			{wire: "tmdbId", col: "tmdb_id"},
			{wire: "season", col: "season"},
			{wire: "episode", col: "episode"},
		},
		keyJSON:   true,
		hasDelete: true,
		fields: []wireField{
			{"fileIndex", "file_index", kindInt},
			{"preferred", "preferred", kindBool},
			{"addedAt", "added_at", kindTS},
		},
	},
}

// init marks uuid key/payload columns so scanRow decodes them as uuid.UUID.
func init() {
	for name, spec := range entitySpecs {
		for i, kp := range spec.keys {
			if kp.col == "profile_id" || kp.col == "id" || kp.col == "list_id" {
				spec.keys[i].uuid = true
			}
		}
		entitySpecs[name] = spec
	}
}

// pushKey parses the canonical entityKey into typed key values, validating
// every part against the column type/range BEFORE PostgreSQL sees it: a
// non-UUID owner, a non-integer media ID or an out-of-int4 number would make
// PostgreSQL fail the whole push transaction (rolling back earlier valid
// ops), so noncanonical keys are rejected per-op instead (spec rule 7:
// «Невидомая сущность или неканонический ключ -> rejected с кодом»).
func pushKey(spec entitySpec, entityKey string) ([]any, error) {
	if !spec.keyJSON {
		if len(spec.keys) != 1 {
			return nil, fmt.Errorf("bare key with %d parts", len(spec.keys))
		}
		if entityKey == "" {
			return nil, errors.New("empty entity key")
		}
		v, err := validateKeyPart(spec.keys[0], entityKey)
		if err != nil {
			return nil, err
		}
		return []any{v}, nil
	}
	var parts []any
	if err := json.Unmarshal([]byte(entityKey), &parts); err != nil {
		return nil, fmt.Errorf("entity key is not a JSON array: %w", err)
	}
	if len(parts) != len(spec.keys) {
		return nil, fmt.Errorf("entity key has %d parts, want %d", len(parts), len(spec.keys))
	}
	out := make([]any, len(parts))
	for i, kp := range spec.keys {
		v, err := validateKeyPart(kp, parts[i])
		if err != nil {
			return nil, fmt.Errorf("key part %d (%s): %w", i, kp.col, err)
		}
		out[i] = v
	}
	return out, nil
}

// validateKeyPart checks one JSON key part against its column contract:
// uuid columns must parse as UUID (normalized to the canonical lowercase
// form), text columns must be strings (media_type also honors the DB CHECK),
// and integer columns must be JSON whole numbers within int4 range (the key
// columns are `integer`). Returns the normalized value.
func validateKeyPart(kp keyPart, v any) (any, error) {
	if kp.uuid {
		s, ok := v.(string)
		if !ok {
			return nil, fmt.Errorf("not a string")
		}
		u, err := uuid.Parse(s)
		if err != nil {
			return nil, fmt.Errorf("not a UUID")
		}
		return u, nil // keyString renders the canonical lowercase form
	}
	if kp.str {
		s, ok := v.(string)
		if !ok {
			return nil, fmt.Errorf("not a string")
		}
		if kp.col == "media_type" && s != "movie" && s != "tv" {
			return nil, fmt.Errorf("outside the media_type CHECK")
		}
		if kp.col == "infohash" {
			// ADR-019 decision 1: the canonical infohash is a 40-char
			// lowercase hex SHA-1. Upper-case hex is the SAME hash, so it is
			// normalized (lower-cased) and merged into the canonical record -
			// never rejected. Anything else (wrong length, non-hex chars,
			// base32-shaped) is a noncanonical key: the caller rejects the op
			// ENTITY_UNKNOWN (spec rule 7) instead of letting PostgreSQL fail
			// the whole batch. The server does NOT accept base32 - the client
			// converts base32 -> hex before pushing, and a 32-char base32 key
			// fails the length rule here.
			s = strings.ToLower(s)
			if len(s) != 40 || !isHex(s) {
				return nil, fmt.Errorf("not a 40-char hex infohash")
			}
		}
		return s, nil
	}
	n, ok := v.(float64)
	if !ok {
		return nil, fmt.Errorf("not a JSON number")
	}
	if n != math.Trunc(n) {
		return nil, fmt.Errorf("not a whole number")
	}
	if n > math.MaxInt32 || n < -math.MaxInt32-1 {
		return nil, fmt.Errorf("outside int4 range")
	}
	return int64(n), nil
}

// isHex reports whether s is composed solely of lowercase hexadecimal digits.
// Infohashes are lower-cased before this check (normalization), so upper-case
// letters are deliberately NOT accepted; any non-hex byte (including multi-byte
// UTF-8) fails. An empty string is trivially hex - the caller enforces the
// 40-char length separately.
func isHex(s string) bool {
	for i := 0; i < len(s); i++ {
		c := s[i]
		if (c >= '0' && c <= '9') || (c >= 'a' && c <= 'f') {
			continue
		}
		return false
	}
	return true
}

// buildEntityKey renders the canonical entityKey from typed key values.
func buildEntityKey(spec entitySpec, values []any) string {
	if !spec.keyJSON {
		return fmt.Sprint(values[0])
	}
	parts := make([]any, 0, len(values))
	for i, v := range values {
		if spec.keys[i].str {
			parts = append(parts, keyString(v))
		} else {
			parts = append(parts, toNum(v))
		}
	}
	buf, err := json.Marshal(parts)
	if err != nil {
		return ""
	}
	return string(buf)
}

// optionalTS marks the timestamp columns whose client field is OPTIONAL
// (modules/userdata/src/types.ts: HistoryEvent.endedAt?, the torrent
// lastUsedAt) and which are nullable in migrations/0002_userdata.sql. An
// omitted value is stored as SQL NULL - fieldValue then omits it from the
// wire - instead of a fabricated server-clock value (Greptile P2 /
// CodeRabbit YRCW: an event that has not ended yet must not come back from
// pull with an invented end time). Every other timestamp column is NOT NULL
// and the shipped clients always send it; its missing-value default stays
// the server clock ("required timestamp defaults unchanged", YRCW).
var optionalTS = map[string]bool{
	"ended_at":     true, // user_history.ended_at     (nullable)
	"last_used_at": true, // torrents.last_used_at     (nullable)
}

// wireValue converts a field value from the wire kind to a column value.
func wireValue(f wireField, v any) any {
	if v == nil {
		switch f.kind {
		case kindStr:
			return nil
		case kindTS:
			if optionalTS[f.col] {
				return nil // SQL NULL: the absence stays honest
			}
			return time.Now().UTC() // NOT NULL column: unchanged default
		case kindEpoch:
			return int64(1)
		case kindJSON:
			return []byte("null")
		default:
			return zeroForKind(f.kind)
		}
	}
	switch f.kind {
	case kindStr:
		return asString(v)
	case kindInt:
		n, _ := v.(float64)
		return int64(n)
	case kindBool:
		b, _ := v.(bool)
		return b
	case kindTS:
		ms, _ := v.(float64)
		return time.UnixMilli(int64(ms)).UTC()
	case kindEpoch:
		n, _ := strconv.ParseInt(asString(v), 10, 64)
		return n
	case kindJSON:
		buf, err := json.Marshal(v)
		if err != nil {
			return []byte("null")
		}
		return buf
	}
	return nil
}

func zeroForKind(k fieldKind) any {
	switch k {
	case kindInt:
		return int64(0)
	case kindBool:
		return false
	}
	return nil
}

func asString(v any) string {
	switch s := v.(type) {
	case string:
		return s
	case nil:
		return ""
	}
	if s, ok := v.(fmt.Stringer); ok {
		return s.String()
	}
	rv := reflect.ValueOf(v)
	if rv.IsValid() {
		switch rv.Kind() {
		case reflect.Slice, reflect.Array:
			if rv.Type().Elem().Kind() == reflect.Uint8 {
				b := make([]byte, rv.Len())
				reflect.Copy(reflect.ValueOf(b), rv)
				return string(b)
			}
		}
	}
	return fmt.Sprint(v)
}

// keyString renders a string key value. uuid columns decode as raw 16-byte
// values (arrays/slices/named types or Stringers), so normalize by kind.
func keyString(v any) string {
	if s, ok := v.(fmt.Stringer); ok {
		return s.String()
	}
	rv := reflect.ValueOf(v)
	if rv.IsValid() {
		switch rv.Kind() {
		case reflect.Slice, reflect.Array:
			if rv.Type().Elem().Kind() == reflect.Uint8 {
				b := make([]byte, rv.Len())
				reflect.Copy(reflect.ValueOf(b), rv)
				if len(b) == 16 {
					return uuid.UUID(b).String()
				}
				return string(b)
			}
		}
	}
	return asString(v)
}

// fieldValue converts a column value back to the wire kind. Nullable
// columns are scanned into double pointers (**T -> *T); a nil inner pointer
// is SQL NULL, which is absent from the wire (a typed nil is NOT a nil
// interface, so unwrap explicitly instead of fmt.Sprint's "<nil>").
func fieldValue(f wireField, v any) (any, bool) {
	if v != nil {
		if rv := reflect.ValueOf(v); rv.Kind() == reflect.Ptr {
			if rv.IsNil() {
				return nil, false // SQL NULL -> omit from fields
			}
			v = rv.Elem().Interface() // *T -> T
		}
	}
	if v == nil && f.kind != kindJSON {
		return nil, false // nullable: omit from fields when NULL
	}
	switch f.kind {
	case kindStr:
		return asString(v), true
	case kindInt:
		return toNum(v), true
	case kindTS:
		if t, ok := v.(time.Time); ok {
			return t.UnixMilli(), true
		}
		return nil, false
	case kindBool:
		b, _ := v.(bool)
		return b, true
	case kindEpoch:
		n, _ := v.(int64)
		return strconv.FormatInt(n, 10), true
	case kindJSON:
		var out any
		if err := json.Unmarshal(toBytes(v), &out); err != nil {
			return nil, false
		}
		return out, true
	}
	return nil, false
}

func toBytes(v any) []byte {
	switch b := v.(type) {
	case []byte:
		return b
	case string:
		return []byte(b)
	}
	return nil
}

// reconstructFields builds the wire fields for one row (keys + payload +
// deleted), used by pull/bootstrap and conflict server states.
func reconstructFields(spec entitySpec, keyValues []any, cols []any) map[string]any {
	out := make(map[string]any, len(spec.keys)+len(spec.fields)+1)
	for i, kp := range spec.keys {
		if kp.wire == "" {
			continue
		}
		if kp.str {
			out[kp.wire] = keyString(keyValues[i])
		} else {
			out[kp.wire] = toNum(keyValues[i])
		}
	}
	for j, f := range spec.fields {
		if v, ok := fieldValue(f, cols[j]); ok {
			out[f.wire] = v
		}
	}
	if spec.hasDelete {
		d, _ := cols[len(cols)-1].(bool) // deleted column scanned last
		out["deleted"] = d
	}
	return out
}

// ---- Push ----

// retainedSeqFor reads the account's retained_seq (rules 6/10): the oldest
// seq pull still delivers. A missing sync_seq row means nothing was ever
// allocated for the account, so the horizon is 0 and the gate never fires.
func retainedSeqFor(ctx context.Context, tx pgx.Tx, accountID uuid.UUID) (int64, error) {
	var retained int64
	err := tx.QueryRow(ctx,
		`SELECT retained_seq FROM sync_seq WHERE account_id = $1`, accountID).Scan(&retained)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil
	}
	return retained, err
}

// lastSeqFor reads the account's last_seq (the highest seq allocated so
// far). A missing sync_seq row means nothing was ever allocated for the
// account, so the horizon is 0.
func lastSeqFor(ctx context.Context, tx pgx.Tx, accountID uuid.UUID) (int64, error) {
	var last int64
	err := tx.QueryRow(ctx,
		`SELECT last_seq FROM sync_seq WHERE account_id = $1`, accountID).Scan(&last)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil
	}
	return last, err
}

// wipeGenerationFor reads the account's wipe_generation (ADR-029): the
// number of real privacy wipes the account has seen. A missing sync_seq row
// means no wipe has ever happened, so the generation is 0.
func wipeGenerationFor(ctx context.Context, tx pgx.Tx, accountID uuid.UUID) (int64, error) {
	var gen int64
	err := tx.QueryRow(ctx,
		`SELECT wipe_generation FROM sync_seq WHERE account_id = $1`, accountID).Scan(&gen)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil
	}
	return gen, err
}

// lockAccount takes the per-account advisory lock (the two int32 halves of
// the account UUID) for the lifetime of the transaction. It serializes the
// account's writes - Push (baseSeq/tombstone races, the sync_ops PK race,
// profile-name uniqueness) and WipeUserData - so every check below reads
// the state as of the lock acquisition.
func lockAccount(ctx context.Context, tx pgx.Tx, accountID uuid.UUID) error {
	_, err := tx.Exec(ctx,
		`SELECT pg_advisory_xact_lock($1::int, $2::int)`,
		int32(binary.BigEndian.Uint32(accountID[0:4])),
		int32(binary.BigEndian.Uint32(accountID[4:8])))
	return err
}

// Push commits a batch of ops in one transaction. Per-op outcomes:
// applied (new seq), conflict (LWW loser / append-only violation, with the
// server state) or rejected (with a code). opId idempotence (rule 2): a
// cached applied op returns its stored seq without a second revision.
// Rule 6 / wipe signal: a request whose cursor is below retained_seq, or
// above last_seq (the post-wipe / broken-client signal, Greptile PR #46
// P1), or whose wipe_generation differs from the server's (ADR-029: the
// device predates a privacy wipe - the residual window the cursor gates
// alone leave open), is rejected WHOLE with ErrFullResyncRequired - no op
// is applied.
func (s *Service) Push(ctx context.Context, accountID uuid.UUID, req PushRequest) (PushResponse, error) {
	if len(req.Ops) > MaxPushOps {
		return PushResponse{}, ErrBatchTooLarge
	}
	body, err := json.Marshal(req.Ops)
	if err != nil {
		return PushResponse{}, err
	}
	if len(body) > MaxPushBodyBytes {
		return PushResponse{}, ErrBodyTooLarge
	}

	tx, err := s.pool.Begin(ctx)
	if err != nil {
		return PushResponse{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Serialize pushes per account (spec rules 3/11): two devices must not
	// both read the same revision, pass the baseSeq check, and have the
	// second overwrite the first (or a newly committed tombstone). The lock
	// is held until the transaction ends, so every op below reads the state
	// as of the lock acquisition. It also closes the sync_ops PK race.
	if err := lockAccount(ctx, tx, accountID); err != nil {
		return PushResponse{}, err
	}

	// ADR-030 phase 3 (D5.2/F4): push deviceId verification. The gate is
	// ACTIVE only when a minimum version is configured AND the request
	// declares a version at or above it (dark launch: clients that do not
	// send X-Client-Version keep the legacy behavior). Under an active gate
	// the push's deviceId must be a registered device of the actor's
	// account; a device-token principal must ALSO push under its own
	// token's device (owner decision 3). An unknown/malformed/mismatched
	// deviceId holds EVERY op of the batch with DEVICE_UNKNOWN: nothing
	// commits and the response renders the account's CURRENT cursor/
	// generation exactly like the other non-committing outcomes - the
	// client keeps the ops in its outbox and retries after registering the
	// device (hold semantics, ADR-030 F4). Identity is checked before the
	// sync-state gates below: a push from an unknown device has no
	// authority over the account's state at all. Read inside the lock: one
	// consistent read point, like every other gate.
	if s.deviceVerifyMinVersion != "" && versionAtLeast(req.clientVersion, s.deviceVerifyMinVersion) {
		unknown, err := pushDeviceUnknown(ctx, tx, accountID, req)
		if err != nil {
			return PushResponse{}, err
		}
		if unknown {
			return deviceUnknownHold(ctx, tx, accountID, req.Ops)
		}
	}

	// Rule 6: a push whose cursor is below retained_seq sits behind purged
	// revisions - the client can never reconcile them by pulling, so the
	// WHOLE batch is rejected with the full-resync signal instead of being
	// applied. A cursor equal to retained_seq still proceeds. Read inside
	// the lock: the purge job raises retained_seq together with the
	// physical removal, and the gate must see one consistent horizon.
	retained, err := retainedSeqFor(ctx, tx, accountID)
	if err != nil {
		return PushResponse{}, err
	}
	if req.Cursor < retained {
		return PushResponse{}, ErrFullResyncRequired
	}

	// Wipe signal (Greptile PR #46 P1 / CodeRabbit PR #46 Major):
	// server-issued cursors never exceed last_seq (seq is monotonic per
	// account; only a privacy wipe lowers it). A push cursor beyond
	// last_seq is therefore a pre-wipe cursor - the client still believes
	// in the deleted seq space - or a broken client; either way the WHOLE
	// batch is rejected with the full-resync signal, so the device
	// bootstraps into the post-wipe state instead of committing against a
	// seq space it never saw. A cursor equal to last_seq still proceeds.
	// Read inside the lock: a concurrent wipe holds the same lock, so the
	// gate sees one consistent value.
	last, err := lastSeqFor(ctx, tx, accountID)
	if err != nil {
		return PushResponse{}, err
	}
	if req.Cursor > last {
		return PushResponse{}, ErrFullResyncRequired
	}

	// Generation gate (ADR-029, PR #46 residual window): the client must
	// carry the wipe_generation it last observed. A mismatch - stale (the
	// device predates a privacy wipe) or impossible (a future generation,
	// e.g. a restored database) - rejects the WHOLE batch with the
	// full-resync signal. This closes the window the cursor gate leaves
	// open: post-wipe pushes climb last_seq back up, so a stale cursor can
	// sit BELOW last_seq while the device still believes in the pre-wipe
	// state. Read inside the lock: a concurrent wipe holds the same lock,
	// so the gate sees one consistent value.
	serverGen, err := wipeGenerationFor(ctx, tx, accountID)
	if err != nil {
		return PushResponse{}, err
	}
	if req.Generation != serverGen {
		return PushResponse{}, ErrFullResyncRequired
	}

	// ADR-031 D1: compute the binding liveness verdict ONCE per request,
	// inside the transaction and under lockAccount (single consistent read
	// point, like every other gate). A missing row (privacy wipe hard-deletes
	// profiles) or deleted=true (tombstone) means the bound profile is not
	// live: the device keeps authentication and reads (D4) but loses write
	// authority (the gates in commitOp hold such ops).
	if req.deviceScope != nil && req.deviceScope.profileID != uuid.Nil {
		var deleted bool
		err = tx.QueryRow(ctx,
			`SELECT deleted FROM profiles WHERE account_id = $1 AND profile_id = $2`,
			accountID, req.deviceScope.profileID).Scan(&deleted)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
			req.deviceScope.bindingLive = false
		case err != nil:
			return PushResponse{}, err
		default:
			req.deviceScope.bindingLive = !deleted
		}
	}

	results := make([]PushResultItem, 0, len(req.Ops))
	// Task 4.3/4.4: deletion audit. Sinks implementing TxDeletionAuditor
	// (task 4.4, e.g. PGDeletionAuditor) are recorded INTO this transaction
	// as the deletions commit: audit and deletions land together or not at
	// all - a sink failure rolls the push back, closing the post-commit gap.
	// Post-commit sinks (task 4.3 memory sink, tests) keep the buffered
	// flush: entries are discarded on rollback, so the audit can never claim
	// a deletion that was not committed; a sink failure AFTER the commit
	// leaves the audit incomplete - never false - and surfaces as a
	// *PostCommitAuditError carrying the committed result. Entries carry
	// account/entity/seq/timestamp only, never personal data.
	var auditEntries []DeletionAuditEntry
	txSink, inTxAudit := s.auditor.(TxDeletionAuditor)
	for _, op := range req.Ops {
		result, wasDeletion, err := commitOp(ctx, tx, accountID, op, req.deviceScope)
		if err != nil {
			return PushResponse{}, err
		}
		if wasDeletion {
			entry := DeletionAuditEntry{
				AccountID: accountID,
				Entity:    op.Entity,
				Seq:       result.Seq,
				At:        time.Now().UTC(),
			}
			if inTxAudit {
				if err := txSink.RecordInTx(ctx, tx, entry); err != nil {
					return PushResponse{}, fmt.Errorf("userdata: deletion audit: %w", err)
				}
			} else {
				// ADR-039: every tombstone with retention must have a
				// deletion_audit row in this transaction. Non-tx sinks
				// (memory/test hooks) still get their post-commit copy.
				if err := insertDeletionAudit(ctx, tx, entry); err != nil {
					return PushResponse{}, fmt.Errorf("userdata: deletion audit: %w", err)
				}
				if s.auditor != nil {
					auditEntries = append(auditEntries, entry)
				}
			}
		}
		results = append(results, result)
	}

	var cursor, committedGen int64
	_ = tx.QueryRow(ctx, `SELECT last_seq, wipe_generation FROM sync_seq WHERE account_id = $1`, accountID).Scan(&cursor, &committedGen)
	if err := tx.Commit(ctx); err != nil {
		return PushResponse{}, err
	}
	for _, entry := range auditEntries {
		if err := s.auditor.Record(entry); err != nil {
			// The commit SUCCEEDED: hand the committed result back WITH a
			// typed post-commit error so the transport can still publish
			// the change notice before answering 5xx (CodeRabbit PR #43).
			return PushResponse{Results: results, Cursor: cursor, Generation: committedGen},
				&PostCommitAuditError{Err: fmt.Errorf("userdata: deletion audit sink: %w", err)}
		}
	}
	return PushResponse{Results: results, Cursor: cursor, Generation: committedGen}, nil
}

// ---- Push deviceId verification (ADR-030 phase 3, D5/D7.4) ----

// pushDeviceUnknown reports whether a gated push's deviceId must be held:
// the body's deviceId must parse as a UUID (D7.4: malformed/empty fails
// closed as unknown - never a 500), a device-token principal must push
// under its OWN token's device (owner decision 3: attribution + consent
// rule 15 - a mismatch holds even when the claimed device is registered),
// and the device must be a row of the actor's account (id + account_id: a
// device UUID is not a credential, D7.2 - account ownership decides).
func pushDeviceUnknown(ctx context.Context, tx pgx.Tx, accountID uuid.UUID, req PushRequest) (bool, error) {
	bodyDevice, err := uuid.Parse(req.DeviceID)
	if err != nil {
		return true, nil // malformed/empty deviceId: unknown (fail closed, D7.4)
	}
	if req.principalDeviceID != nil && bodyDevice != *req.principalDeviceID {
		return true, nil // device token claiming another device (owner decision 3)
	}
	var one int
	err = tx.QueryRow(ctx,
		`SELECT 1 FROM devices WHERE id = $1 AND account_id = $2`,
		bodyDevice, accountID).Scan(&one)
	switch {
	case errors.Is(err, pgx.ErrNoRows):
		return true, nil // not a device of this account
	case err != nil:
		return false, err
	}
	return false, nil
}

// deviceUnknownHold renders the DEVICE_UNKNOWN hold for a whole batch:
// every op comes back rejected with CodeDeviceUnknown and no seq, and
// nothing commits - the transaction wrote nothing, so the account's
// CURRENT last_seq/wipe_generation are rendered exactly like the other
// non-committing outcomes (the per-op rejection paths in commitOp). The
// client keeps the ops in its outbox and retries after registering the
// device (ADR-030 F4: no silent drop).
func deviceUnknownHold(ctx context.Context, tx pgx.Tx, accountID uuid.UUID, ops []PushOp) (PushResponse, error) {
	results := make([]PushResultItem, 0, len(ops))
	for _, op := range ops {
		results = append(results, rejected(op.OpID, CodeDeviceUnknown))
	}
	var cursor, generation int64
	_ = tx.QueryRow(ctx, `SELECT last_seq, wipe_generation FROM sync_seq WHERE account_id = $1`, accountID).Scan(&cursor, &generation)
	if err := tx.Commit(ctx); err != nil {
		return PushResponse{}, err
	}
	return PushResponse{Results: results, Cursor: cursor, Generation: generation}, nil
}

// versionAtLeast reports whether client >= min under the server's own
// semver comparison (major.minor.patch, non-negative integers; own helper
// per ADR-030 phase 3 - no external dependency). An empty or malformed
// client version yields false: an unknown client never activates the gate
// (legacy behavior). An empty or malformed minimum also yields false: a
// misconfigured rollout knob disables verification instead of blocking
// every client (fail-safe for the dark-launch gate).
func versionAtLeast(client, min string) bool {
	cv, ok := parseVersion(client)
	if !ok {
		return false
	}
	mv, ok := parseVersion(min)
	if !ok {
		return false
	}
	for i := range cv {
		if cv[i] != mv[i] {
			return cv[i] > mv[i]
		}
	}
	return true
}

// parseVersion splits a dotted version into exactly three non-empty
// decimal parts (major.minor.patch). Anything else - a two-part version, a
// pre-release suffix, a sign, an overflow - is malformed.
func parseVersion(v string) ([3]uint64, bool) {
	var out [3]uint64
	parts := strings.Split(v, ".")
	if len(parts) != 3 {
		return out, false
	}
	for i, p := range parts {
		n, err := strconv.ParseUint(p, 10, 64)
		if err != nil {
			return out, false
		}
		out[i] = n
	}
	return out, true
}

// rowState is the current server state of one entity key: what commitOp
// gates against, and the winner returned on an insert-only conflict.
type rowState struct {
	hasRow  bool
	seq     int64
	deleted bool
	keys    []any
	payload []any
}

// readRow loads the current row for one entity key (key match), typed:
// uuid keys decode as uuid.UUID, payload columns through destFor (nullable
// double pointers). keyValues must already be validated (pushKey).
func readRow(ctx context.Context, tx pgx.Tx, spec entitySpec, accountID uuid.UUID, keyValues []any) (rowState, error) {
	where := []string{"account_id = $1"}
	args := []any{accountID}
	argN := 2
	for i, kp := range spec.keys {
		where = append(where, fmt.Sprintf("%s = $%d", kp.col, argN))
		args = append(args, keyArg(kp, keyValues[i]))
		argN++
	}
	selCols := append([]string{"seq"}, keyCols(spec)...)
	if spec.hasDelete {
		selCols = append(selCols, "deleted")
	}
	for _, f := range spec.fields {
		selCols = append(selCols, f.col)
	}
	query := fmt.Sprintf("SELECT %s FROM %s WHERE %s",
		strings.Join(selCols, ", "), spec.table, strings.Join(where, " AND "))
	var (
		st        rowState
		keyVals   = make([]any, len(spec.keys))
		payload   = make([]any, len(spec.fields))
		scanArgs  []any
		keyPtrs         = make([]any, len(keyVals))
		payloadPr []any = make([]any, len(payload))
	)
	scanArgs = append(scanArgs, &st.seq)
	for i, kp := range spec.keys {
		if kp.uuid {
			keyPtrs[i] = new(uuid.UUID)
		} else {
			keyPtrs[i] = &keyVals[i]
		}
		scanArgs = append(scanArgs, keyPtrs[i])
	}
	if spec.hasDelete {
		scanArgs = append(scanArgs, &st.deleted)
	}
	for i, f := range spec.fields {
		payloadPr[i] = destFor(f)
		scanArgs = append(scanArgs, payloadPr[i])
	}
	err := tx.QueryRow(ctx, query, args...).Scan(scanArgs...)
	switch {
	case err == nil:
		st.hasRow = true
		for i, kp := range spec.keys {
			if kp.uuid {
				keyVals[i] = deref(keyPtrs[i])
			}
		}
		st.keys = keyVals
		for i := range payload {
			payload[i] = deref(payloadPr[i])
		}
		st.payload = payload
	case errors.Is(err, pgx.ErrNoRows):
		// absent: nothing scanned
	default:
		return rowState{}, err
	}
	return st, nil
}

// ownerProfileID resolves the profile UUID an op stores data under: the
// first key part for profile-scoped entities (profile/progress/watchlist/
// favorites/ratings/prefs - validated and normalized by pushKey), or the
// payload owner for history and lists (a NOT NULL uuid column). listItems
// own no profile_id (ownership follows the parent list); torrents own none.
// An unparseable/missing payload owner is a per-op rejection instead of a
// PostgreSQL error, which would roll back the whole batch.
func ownerProfileID(spec entitySpec, op PushOp, keyValues []any) (uuid.UUID, error) {
	switch op.Entity {
	case "profile", "progress", "watchlist", "favorites", "ratings", "prefs":
		if u, ok := keyValues[0].(uuid.UUID); ok {
			return u, nil
		}
		return uuid.UUID{}, errors.New("owner key part is not a UUID")
	case "history", "lists":
		s, _ := op.Fields["profileId"].(string)
		u, err := uuid.Parse(s)
		if err != nil {
			return uuid.UUID{}, errors.New("fields.profileId is not a UUID")
		}
		return u, nil
	}
	return uuid.UUID{}, nil // listItems/torrents: no profile owner
}

// profileScopedEntity reports whether an entity stores data under a profile
// owner - exactly ownerProfileID's domain. The device-token push gate
// (task 4.8) checks its binding against these entities only; the list
// mirrors ownerProfileID's switch and must stay in sync with it.
func profileScopedEntity(entity string) bool {
	switch entity {
	case "profile", "progress", "history", "watchlist", "favorites", "ratings", "lists", "prefs":
		return true
	default:
		return false
	}
}

// Spec «Профили»: maturityRating allowlist (owner decision 2026-12-16):
// Russian age ratings; NULL/absent = no restriction.
var profileMaturityRatings = map[string]bool{"0+": true, "6+": true, "12+": true, "16+": true, "18+": true}

// Argon2id PHC string, format check only (no Argon2 library - the server
// never computes hashes; Dependency Control). v=19 is the current standard.
var profilePinHashPHC = regexp.MustCompile(`^\$argon2id\$v=19\$m=\d+,t=\d+,p=\d+\$[A-Za-z0-9+/]+=*\$[A-Za-z0-9+/]+=*$`)

func storedTimeMillis(v any) (float64, bool) {
	switch v := v.(type) {
	case time.Time:
		return float64(v.UnixMilli()), true
	case *time.Time:
		if v != nil {
			return float64(v.UnixMilli()), true
		}
	}
	return 0, false
}

func storedString(v any) (string, bool) {
	switch v := v.(type) {
	case string:
		return v, true
	case *string:
		if v != nil {
			return *v, true
		}
	}
	return "", false
}

// prepareWatchlistFields applies ADR-039 1.4/1.5 defaults and validation for
// the watchlist status/updatedAt pair. Absent fields preserve the stored
// values on update/delete and default to added/addedAt on create or revive.
func prepareWatchlistFields(op *PushOp, st rowState, wasRevive bool) string {
	if v, ok := op.Fields["status"]; ok {
		s, isStr := v.(string)
		if !isStr || (s != "added" && s != "watching" && s != "watched") {
			return CodeWatchlistStatusInvalid
		}
	}
	if v, ok := op.Fields["updatedAt"]; ok {
		if !validEpochMillis(v) {
			return CodeWatchlistUpdatedAtInvalid
		}
	}
	if _, ok := op.Fields["addedAt"]; !ok && st.hasRow && !wasRevive {
		if ms, ok := storedTimeMillis(st.payload[0]); ok {
			op.Fields["addedAt"] = ms
		}
	}
	if _, ok := op.Fields["status"]; !ok || wasRevive {
		status := "added"
		if !wasRevive && st.hasRow {
			if s, ok := storedString(st.payload[1]); ok {
				status = s
			}
		}
		op.Fields["status"] = status
	}
	if _, ok := op.Fields["updatedAt"]; !ok {
		if st.hasRow && !wasRevive {
			if ms, ok := storedTimeMillis(st.payload[2]); ok {
				op.Fields["updatedAt"] = ms
				return ""
			}
		}
		if validEpochMillis(op.Fields["addedAt"]) {
			op.Fields["updatedAt"] = op.Fields["addedAt"]
		} else {
			now := float64(time.Now().UTC().UnixMilli())
			op.Fields["addedAt"] = now
			op.Fields["updatedAt"] = now
		}
	}
	return ""
}

// prepareHistoryDeviceName validates and canonicalizes ADR-039 section 4:
// trim Unicode spaces, NFC, 1..100 runes, no control characters; empty or
// whitespace-only becomes NULL; explicit null is NULL. Rejects per op.
func prepareHistoryDeviceName(fields map[string]any) string {
	v, present := fields["deviceName"]
	if !present {
		return ""
	}
	if v == nil {
		delete(fields, "deviceName")
		return ""
	}
	s, ok := v.(string)
	if !ok {
		return CodeDeviceNameInvalid
	}
	s = norm.NFC.String(strings.TrimSpace(s))
	if s == "" {
		delete(fields, "deviceName")
		return ""
	}
	for _, r := range s {
		if r <= 0x1f || (r >= 0x7f && r <= 0x9f) {
			return CodeDeviceNameInvalid
		}
	}
	if utf8.RuneCountInString(s) > 100 {
		return CodeDeviceNameInvalid
	}
	fields["deviceName"] = s
	return ""
}

func validEpochMillis(v any) bool {
	const maxSafe = int64(9007199254740991)
	switch x := v.(type) {
	case float64:
		return x == math.Trunc(x) && x > 0 && x <= float64(maxSafe)
	case int64:
		return x > 0 && x <= maxSafe
	case int:
		return x > 0 && int64(x) <= maxSafe
	default:
		return false
	}
}

// validateProfileFields enforces the spec «Профили» field formats on a
// non-delete profile op (plan task 4.5). It returns the rejection code, or
// "" when every present field is valid. Rules:
//   - name: string, 1..40 runes after trimming; the trimmed value is written
//     back into op.Fields (the server stores the trimmed name). Rune count,
//     not UTF-16 units - the client counts UTF-16 code units and is always
//     stricter, so no client-accepted name can be server-rejected.
//   - kind: exactly "adult" or "kids".
//   - maturityRating: allowlisted Russian age rating (absent/null skipped).
//   - pinHash: Argon2id PHC format (absent/null skipped).
//
// name/kind are NOT NULL columns: an explicit null rejects per-op instead of
// reaching the upsert as a batch-rollback error. Non-string values reject
// strictly - no asString coercion. Absent keys are skipped; for the two
// nullable columns the upsert's own semantics decide absent vs null.
func validateProfileFields(op PushOp) string {
	if v, ok := op.Fields["name"]; ok {
		if v == nil {
			return CodeProfileNameInvalid // NOT NULL column: never a batch error
		}
		s, isStr := v.(string)
		if !isStr {
			return CodeProfileNameInvalid
		}
		s = strings.TrimSpace(s)
		if n := utf8.RuneCountInString(s); n < 1 || n > 40 {
			return CodeProfileNameInvalid
		}
		op.Fields["name"] = s // store the trimmed name
	}
	if v, ok := op.Fields["kind"]; ok {
		if v == nil {
			return CodeProfileKindInvalid // NOT NULL column: never a batch error
		}
		s, isStr := v.(string)
		if !isStr || (s != "adult" && s != "kids") {
			return CodeProfileKindInvalid
		}
	}
	// Nullable columns: absent or explicit null is skipped (null clears the
	// column through the generic upsert).
	if v, ok := op.Fields["maturityRating"]; ok && v != nil {
		s, isStr := v.(string)
		if !isStr || !profileMaturityRatings[s] {
			return CodeProfileMaturityInvalid
		}
	}
	if v, ok := op.Fields["pinHash"]; ok && v != nil {
		s, isStr := v.(string)
		if !isStr || !profilePinHashPHC.MatchString(s) {
			return CodeProfilePinHashInvalid
		}
	}
	return ""
}

// validateProfileCommit runs the DB-backed profile checks on a non-delete
// profile op (plan task 4.5, task 2): first the field-format rules
// (validateProfileFields), then the create requirements, the per-account
// limit and the case-insensitive name uniqueness. Returns the rejection code
// ("" = no rejection) or the transaction error.
//
//   - Create (no existing row) requires name and kind: both are NOT NULL
//     columns, so the check rejects per-op instead of letting the upsert hit
//     the constraint and roll the whole batch back (owner decision 4b).
//   - familyVisible defaults BY KIND when absent on a create (spec
//     «Профили»: adult true / kids false); an explicit value always wins.
//   - At most MaxPersonalProfiles LIVE profiles per account. The limit covers
//     every op that makes a row live: a create (insert) and a revive (a
//     tombstoned row flipped back via deleted=false) - gating on creates alone
//     would let tombstone-one + revive-one exceed the limit without any race.
//     The per-account advisory lock (lockAccount) serializes pushes, so the
//     check-then-write is race-free within a batch and across concurrent
//     devices.
//   - Name uniqueness is case-insensitive among live profiles, self excluded.
//     The check uses PostgreSQL's own lower() in SQL, in the same transaction
//     under the per-account advisory lock - engine-equivalent to the
//     profiles_name_unique index predicate, which stays the DB-level final
//     arbiter; a violation reaching it would mean a bug weakening this check
//     and surfaces as an honest batch error.
func validateProfileCommit(ctx context.Context, tx pgx.Tx, accountID, owner uuid.UUID,
	op PushOp, st rowState) (string, error) {
	if code := validateProfileFields(op); code != "" {
		return code, nil
	}
	creating := !st.hasRow
	if creating {
		// Create requires name + kind (owner decision 4b: per-op reject,
		// never a NOT NULL batch rollback).
		if v, ok := op.Fields["name"]; !ok || v == nil {
			return CodeProfileNameInvalid, nil
		}
		if v, ok := op.Fields["kind"]; !ok || v == nil {
			return CodeProfileKindInvalid, nil
		}
		// familyVisible default by kind (spec: adult true / kids false) when absent.
		if v, ok := op.Fields["familyVisible"]; !ok || v == nil {
			op.Fields["familyVisible"] = op.Fields["kind"] == "adult"
		}
	}
	// Limit 8 live profiles per account: EVERY op that makes a row live
	// counts - a create inserts one, a revive flips a tombstoned row back
	// (deleted=false). Gating on creates alone would leave a sequential
	// bypass: fill to 8, tombstone one, create a replacement, revive the
	// tombstoned row -> 9 live. The advisory lock makes the check-then-write
	// race-free within a batch and across concurrent devices.
	if !st.hasRow || st.deleted {
		var live int
		if err := tx.QueryRow(ctx,
			`SELECT count(*) FROM profiles WHERE account_id = $1 AND deleted = false`,
			accountID).Scan(&live); err != nil {
			return "", err
		}
		if live >= MaxPersonalProfiles {
			return CodeProfileLimit, nil
		}
	}
	// Case-insensitive uniqueness against live profiles (self excluded).
	// This check IS the authoritative app-level gate: PostgreSQL's own
	// lower() in the same transaction under the advisory lock (see doc
	// above); profiles_name_unique remains the DB-level final arbiter.
	if v, ok := op.Fields["name"]; ok && v != nil {
		name, _ := v.(string)
		var taken bool
		if err := tx.QueryRow(ctx,
			`SELECT true FROM profiles
			  WHERE account_id = $1 AND lower(name) = lower($2)
			    AND deleted = false AND profile_id <> $3 LIMIT 1`,
			accountID, name, owner).Scan(&taken); err != nil && !errors.Is(err, pgx.ErrNoRows) {
			return "", err
		}
		if taken {
			return CodeProfileNameTaken, nil
		}
	}
	return "", nil
}

// commitOp applies one op and caches applied ops in sync_ops (rule 2).
// Validation order (spec rules 2/7/11/16): entity -> family owner -> epoch
// format -> key parts -> owner UUID -> binding liveness (ADR-031 D1) ->
// device-token scope -> current row -> epoch staleness -> opId idempotence ->
// tombstone/revival -> intent ->
// baseSeq LWW -> write. The epoch checks run BEFORE the cached-result return
// (rule 2 exception: a stale-epoch progress/history replay is rejected, not
// acknowledged). wasDeletion reports whether THIS call committed a deletion
// (fresh commit only - a cached idempotent replay was already audited at its
// original commit); revival ops are not deletions.
//
// scope is the device-token binding (task 4.8, owner decision п.6) or nil
// for a user session / a direct service call.
func commitOp(ctx context.Context, tx pgx.Tx, accountID uuid.UUID, op PushOp, scope *pushScope) (PushResultItem, bool, error) {
	spec, ok := entitySpecs[op.Entity]
	if !ok {
		return rejected(op.OpID, CodeEntityUnknown), false, nil
	}

	// The virtual family screen never stores data (spec «Профили»).
	if asString(op.Fields["profileId"]) == FamilyProfileID.String() {
		return rejected(op.OpID, CodeFamilyReadOnly), false, nil
	}

	// Rule 16: progress/history ops REQUIRE a valid profile data epoch.
	// Missing, empty, unparseable or non-positive (no such generation
	// exists) -> PROFILE_DATA_EPOCH_REQUIRED. The parsed value is what gets
	// written - never the fields copy, never a default of 1.
	epochScoped := op.Entity == "progress" || op.Entity == "history"
	var opEpoch int64
	if epochScoped {
		if op.ProfileDataEpoch == nil {
			return rejected(op.OpID, CodeEpochRequired), false, nil
		}
		n, err := strconv.ParseInt(*op.ProfileDataEpoch, 10, 64)
		if err != nil || n < 1 {
			return rejected(op.OpID, CodeEpochRequired), false, nil
		}
		opEpoch = n
	}

	keyValues, err := pushKey(spec, op.EntityKey)
	if err != nil {
		return rejected(op.OpID, CodeEntityUnknown), false, nil
	}

	// Rule 8: the stored owner must be a real personal profile - validate
	// the PARSED owner by value, so every equivalent UUID spelling is
	// rejected even when fields.profileId is omitted.
	owner, err := ownerProfileID(spec, op, keyValues)
	if err != nil {
		return rejected(op.OpID, CodeEntityUnknown), false, nil
	}
	if err := ValidateDataProfileID(owner); err != nil {
		return rejected(op.OpID, CodeFamilyReadOnly), false, nil
	}

	// ADR-031 D1: a dead binding (tombstoned/wiped profile) is a more
	// fundamental failure than a scope mismatch: hold with the dedicated
	// code BEFORE the owner comparison, the epoch gate and rule 2. The
	// verdict applies to EVERY profile-scoped entity of the dead-bound
	// device (the same domain the device-scope gate below judges), so a
	// foreign-profile op is held with the liveness code too - not dropped
	// as a plain scope mismatch (D2 hold semantics; CodeRabbit PR #62).
	// listItems carry no owner of their own and are not profile-scoped
	// here; the stored-owner gate below holds them under a dead binding.
	if scope != nil && scope.profileID != uuid.Nil && !scope.bindingLive &&
		profileScopedEntity(op.Entity) {
		return rejected(op.OpID, CodeDeviceProfileNotLive), false, nil
	}

	// Device-token scope gate (task 4.8, owner decision п.6): a device token
	// is bound to ONE profile server-side at approve; every profile-scoped
	// op must target exactly that profile, otherwise it is rejected per-op
	// (the op is NOT cached, so a later session replay of the same opId still
	// applies). Account-scoped entities (torrent, torrentMediaLinks) pass -
	// the account comes from the token binding; listItems has no owner of its
	// own and is gated on the PARENT list's stored owner below. An unbound
	// device (scope.profileID == uuid.Nil) fails closed on every
	// profile-scoped op. The explicit uuid.Nil guard also blocks an op whose
	// owner is the all-zeros UUID from matching the nil binding and slipping
	// through (unreachable via the API - approve always binds a real profile -
	// but the gate must not depend on that).
	if scope != nil && profileScopedEntity(op.Entity) &&
		(scope.profileID == uuid.Nil || owner != scope.profileID) {
		return rejected(op.OpID, CodeProfileScopeMismatch), false, nil
	}

	// Stored-owner gate (Greptile PR #61 P1 / CodeRabbit PR #61): the check
	// above trusts the SUBMITTED fields.profileId, but the write targets the
	// row keyed by entityKey. A device bound to profile B could submit a
	// lists op with fields.profileId = B whose listId stores under profile A
	// - the upsert would MOVE A's list to B - and listItems carry no owner at
	// all, so they skipped the gate entirely and could write into ANY list of
	// the account. For both, the STORED parent owner decides (owner decision
	// A, 2026-12-18: fail closed). A lists op CREATING a new row (no stored
	// owner yet) falls through to the submitted-owner check above; a
	// listItems op whose parent list is missing is rejected outright.
	// keyValues[0] is the validated uuid listId key for both entities.
	if scope != nil && (op.Entity == "lists" || op.Entity == "listItems") {
		// ADR-031 D1: dead binding - hold before the stored-owner query;
		// lists/listItems writes are profile-scoped through the binding.
		if scope.profileID != uuid.Nil && !scope.bindingLive {
			return rejected(op.OpID, CodeDeviceProfileNotLive), false, nil
		}
		listID, _ := keyValues[0].(uuid.UUID)
		var storedOwner uuid.UUID
		err := tx.QueryRow(ctx, `
			SELECT profile_id FROM user_lists WHERE account_id = $1 AND list_id = $2`,
			accountID, listID).Scan(&storedOwner)
		switch {
		case errors.Is(err, pgx.ErrNoRows):
			if op.Entity == "listItems" {
				// Fail closed: an item without a parent list has no
				// owner to bind it to.
				return rejected(op.OpID, CodeProfileScopeMismatch), false, nil
			}
			// New list: nothing stored yet; the submitted-owner check
			// above already bound fields.profileId to the device scope.
		case err != nil:
			return PushResultItem{}, false, err
		case scope.profileID == uuid.Nil || storedOwner != scope.profileID:
			// The explicit uuid.Nil guard (CodeRabbit PR #61 wave-3
			// Minor) fails closed like the profile-scoped gate above:
			// the all-zeros UUID is not a real profile, so an unbound
			// device - or one bound to a zero-UUID profile row - must
			// not write into a list stored under the zero UUID either
			// (Nil == Nil would otherwise slip through the comparison).
			return rejected(op.OpID, CodeProfileScopeMismatch), false, nil
		}
	}

	st, err := readRow(ctx, tx, spec, accountID, keyValues)
	if err != nil {
		return PushResultItem{}, false, err
	}

	// Rule 16 staleness: an op whose epoch predates the profile's current
	// data generation was created before a profile deletion and must not
	// resurrect the wiped records. Any profile row counts (deletion bumps
	// the epoch on the tombstoned row); with no profile row there is no
	// current generation to compare against, so the op is not stale.
	if epochScoped {
		var curEpoch int64
		err := tx.QueryRow(ctx,
			`SELECT data_epoch FROM profiles WHERE account_id = $1 AND profile_id = $2`,
			accountID, owner).Scan(&curEpoch)
		switch {
		case err == nil:
			if opEpoch < curEpoch {
				return rejected(op.OpID, CodeStaleEpoch), false, nil
			}
		case errors.Is(err, pgx.ErrNoRows):
			// no profile row: nothing to compare
		default:
			return PushResultItem{}, false, err
		}
	}

	// Rule 2: opId idempotence - a cached applied op returns its stored seq.
	// Runs AFTER the epoch checks (rule 2 exception): a stale-epoch replay
	// is rejected PROFILE_DATA_STALE_EPOCH and stays held, not acknowledged.
	var cachedSeq int64
	err = tx.QueryRow(ctx,
		`SELECT applied_seq FROM sync_ops WHERE account_id = $1 AND op_id = $2`,
		accountID, op.OpID).Scan(&cachedSeq)
	if err == nil {
		return PushResultItem{OpID: op.OpID, Status: "applied", Seq: cachedSeq}, false, nil
	}
	if !errors.Is(err, pgx.ErrNoRows) {
		return PushResultItem{}, false, err
	}

	strictDelete := op.Entity == "history" || op.Entity == "progress"
	topDelete := op.Deleted != nil && *op.Deleted
	fieldsDelete := false
	if v, present := op.Fields["deleted"]; present {
		b, ok := v.(bool)
		if !ok {
			return rejected(op.OpID, CodeDeleteOpInvalid), false, nil
		}
		fieldsDelete = b
	}
	if strictDelete {
		// ADR-039 section 3/7.3: top-level deleted and fields.deleted must
		// agree, a delete needs both true, and delete-op never revives/adds.
		if topDelete != fieldsDelete {
			return rejected(op.OpID, CodeDeleteOpInvalid), false, nil
		}
		if topDelete && ((op.Revive != nil && *op.Revive) || op.Intent == "add") {
			return rejected(op.OpID, CodeDeleteOpInvalid), false, nil
		}
	}
	isDelete := topDelete || fieldsDelete
	if op.Entity == "history" && !isDelete {
		if code := prepareHistoryDeviceName(op.Fields); code != "" {
			return rejected(op.OpID, code), false, nil
		}
	}
	// Task 4.6: a revival is exempt from the torrent metadata-conflict check
	// (it overwrites the fields and resets the flag); the revive branch below
	// forces isDelete = false, so wasRevive is what distinguishes it there.
	wasRevive := op.Revive != nil && *op.Revive

	// Rules 11-13: revival is bound to the tombstone the user saw and is
	// checked INDEPENDENTLY of hasRow: a revive without a current matching
	// tombstone (absent, live, purged, or a newer deletion) -> STALE_REVIVAL.
	// Any other write into a tombstone -> TOMBSTONED; add does not bypass it.
	if strictDelete && isDelete {
		// ADR-039 delete-op for history/progress: only deleted and seq
		// change; history stays append-only for every other write, while
		// progress ordinary writes revive a tombstone by LWW below.
		if !st.hasRow {
			return rejected(op.OpID, CodeEntityNotFound), false, nil
		}
		if st.deleted {
			return rejected(op.OpID, CodeTombstoned), false, nil
		}
		if op.Entity == "progress" {
			pid, _ := op.Fields["profileId"].(string)
			p, err := uuid.Parse(pid)
			if err != nil || p != owner {
				return rejected(op.OpID, CodeEntityUnknown), false, nil
			}
		} else if stored, ok := st.payload[0].(uuid.UUID); !ok || stored != owner {
			return rejected(op.OpID, CodeEntityUnknown), false, nil
		}
		if op.BaseSeq != nil && *op.BaseSeq != st.seq {
			return stampWinnerSeq(conflictResult(op.OpID, spec, st.keys, st.payload, st.deleted), spec, st.seq), false, nil
		}
		seq, err := nextSeqInTx(ctx, tx, accountID)
		if err != nil {
			return PushResultItem{}, false, err
		}
		where := []string{"account_id = $1"}
		args := []any{accountID}
		for i, kp := range spec.keys {
			args = append(args, keyArg(kp, keyValues[i]))
			where = append(where, fmt.Sprintf("%s = $%d", kp.col, len(args)))
		}
		args = append(args, seq)
		query := fmt.Sprintf(
			"UPDATE %s SET deleted = true, seq = $%d WHERE %s AND deleted = false",
			spec.table, len(args), strings.Join(where, " AND "))
		tag, err := tx.Exec(ctx, query, args...)
		if err != nil {
			return PushResultItem{}, false, err
		}
		if tag.RowsAffected() != 1 {
			return PushResultItem{}, false, fmt.Errorf("userdata: delete-op %s affected %d rows", op.OpID, tag.RowsAffected())
		}
		if _, err := tx.Exec(ctx,
			`INSERT INTO sync_ops (account_id, op_id, applied_seq) VALUES ($1, $2, $3)`,
			accountID, op.OpID, seq); err != nil {
			return PushResultItem{}, false, err
		}
		return PushResultItem{OpID: op.OpID, Status: "applied", Seq: seq}, true, nil
	}

	if op.Revive != nil && *op.Revive {
		if !st.hasRow || !spec.hasDelete || !st.deleted ||
			op.BaseSeq == nil || *op.BaseSeq != st.seq {
			return rejected(op.OpID, CodeStaleRevival), false, nil
		}
		// Wire contract (spec: revival is an explicit re-add WITHIN
		// intent "add"): an update (or defaulted) intent writing into a
		// tombstone is not a revival and stays TOMBSTONED, matching
		// baseSeq or not. The shipped clients always send intent "add"
		// with revive.
		if op.Intent != "add" {
			return rejected(op.OpID, CodeTombstoned), false, nil
		}
		// Revival falls through to the upsert below (deleted=false).
		isDelete = false
	} else if st.hasRow && spec.hasDelete && st.deleted {
		// ADR-039 7.4: a normal progress write revives its tombstone by
		// LWW; history and all other entities stay TOMBSTONED.
		if !(op.Entity == "progress" && !isDelete) {
			return rejected(op.OpID, CodeTombstoned), false, nil
		}
	}

	// Rule 7: intent gates against the state at commit time. An add is an
	// atomic create-if-absent (it never overwrites a live record); an update
	// never creates (ENTITY_NOT_FOUND). The torrent entities keep their
	// documented exceptions (ADR-019 merge / duplicate idempotence, plan
	// task 4.6) and are not gated here.
	if op.Entity != "torrent" && op.Entity != "torrentMediaLinks" {
		switch op.Intent {
		case "add":
			if st.hasRow && !st.deleted {
				return conflictResult(op.OpID, spec, st.keys, st.payload, st.deleted), false, nil
			}
		case "update":
			if !st.hasRow {
				return rejected(op.OpID, CodeEntityNotFound), false, nil
			}
		}
		// No intent: the shipped clients (except the torrent entities) do not
		// send one; upsert semantics are kept for them (compatibility - the
		// strict default-update reading would reject every client create).
	}

	// CodeRabbit PR #52 (parent liveness): a non-delete link op whose parent
	// torrent is TOMBSTONED is rejected in the same transaction - the delete
	// cascade already tombstoned the links with the torrent, so a late or
	// stale link write must not recreate a link under a dead parent and must
	// not trigger preferred demotion. A link revival is a non-delete write
	// too: a link cannot outlive its torrent. A MISSING parent is
	// deliberately not gated here - the FK abort (a link without its parent
	// fails the batch) stays a documented follow-up, out of task 4.6 scope.
	if spec.entity == "torrentMediaLinks" && !isDelete {
		var parentDeleted bool
		scanErr := tx.QueryRow(ctx,
			`SELECT deleted FROM torrents WHERE account_id = $1 AND infohash = $2`,
			accountID, keyValues[0]).Scan(&parentDeleted)
		switch {
		case errors.Is(scanErr, pgx.ErrNoRows):
			// no parent row: fall through (the FK gate rejects at insert)
		case scanErr != nil:
			return PushResultItem{}, false, scanErr
		case parentDeleted:
			return rejected(op.OpID, CodeTombstoned), false, nil
		}
	}

	// Append-only (history): an existing event row is never overwritten.
	if st.hasRow && spec.appendOK {
		return conflictResult(op.OpID, spec, st.keys, st.payload, st.deleted), false, nil
	}

	// Rule 3: stale baseSeq -> conflict with the server winner (LWW). Torrent
	// conflict responses also carry the winner's seq (ADR-019 amendment) so a
	// revision-bound ack op can rebind immediately after a stale conflict.
	if op.BaseSeq != nil && st.hasRow && *op.BaseSeq != st.seq {
		return stampWinnerSeq(conflictResult(op.OpID, spec, st.keys, st.payload, st.deleted), spec, st.seq), false, nil
	}

	// Plan task 4.5: profile commit validation - field formats (task 1) plus
	// the DB-backed create requirements, limit and name uniqueness (task 2).
	// Runs after the state checks (idempotence/tombstone/intent/baseSeq) and
	// only for non-delete ops - a tombstone write carries no data to validate.
	// Replays already returned above, so they are never re-validated.
	if op.Entity == "profile" && !isDelete {
		code, err := validateProfileCommit(ctx, tx, accountID, owner, op, st)
		if err != nil {
			return PushResultItem{}, false, err
		}
		if code != "" {
			return rejected(op.OpID, code), false, nil
		}
	}

	// Plan task 4.6 (spec «Дубликаты торрентов», ADR-019): torrent field
	// format validation and the duplicate-infohash metadata-conflict contract.
	// Validation runs after the state checks for EVERY torrent/torrentMediaLinks
	// op, delete included: the upsert below writes the op's field values even
	// for a tombstone write, so a delete carrying a NUL title or an
	// out-of-range sizeBytes/fileIndex would make PostgreSQL fail the WHOLE
	// batch - the same per-op rejection rationale as pushKey (spec rule 7;
	// CodeRabbit PR #52 round-2 follow-ups on CR5/CR7). For deletes only the
	// STORAGE SAFETY checks apply: the title length rule (1-300 runes) is a
	// create rule, so a legacy torrent with a longer title stays deletable
	// (Greptile PR #52 round-3 P1). The shipped client always sends the full
	// tombstoned record, so a valid delete is unaffected. Only the MERGE check
	// below stays non-delete-only: a tombstone carries no metadata to merge.
	// Replays already returned above (the sync_ops cache), so they are never
	// re-validated. Validation inspects the RAW op.Fields: wireValue would
	// silently coerce a non-string title to its string form and a non-number
	// sizeBytes to 0, hiding the invalid op.
	if op.Entity == "torrent" || op.Entity == "torrentMediaLinks" {
		code := ""
		if op.Entity == "torrent" {
			code = validateTorrentFields(op.Fields, isDelete)
		} else {
			code = validateTorrentLinkFields(op.Fields)
		}
		if code != "" {
			return rejected(op.OpID, code), false, nil
		}
	}

	// ackMetadataConflict (ADR-019 amendment, owner-approved 2026-12-17): the
	// user confirmed the metadata conflict in the UI. On a live, non-revive,
	// non-delete write to a row whose flag is SET, the op's metadata IS the
	// confirmed version: it OVERWRITES the server's preserved metadata (the
	// keep-local branch writes the diverging version back) and the flag is
	// cleared at a fresh seq. An ack on an unflagged row is inert (a plain
	// write); a stale ack never reaches here - the rule-3 baseSeq gate above
	// rejects it with the CURRENT seq so the client can rebind.
	//
	// The ack MUST be revision-bound (BaseSeq): without the binding the
	// device never observed the flagged revision, so it has no proof it saw
	// the conflict it is confirming (CodeRabbit PR #52). An UNBOUND ack on a
	// flagged row gets no exemption: diverging metadata falls through to the
	// mismatch check below (the client rebinds to the winner's seq), identical
	// metadata merges inertly and the flag SURVIVES - the next pull delivers
	// the flag + seq so the confirmation can be redone bound.
	ackClears := false
	if op.Entity == "torrent" && !isDelete && !wasRevive && st.hasRow && !st.deleted &&
		op.BaseSeq != nil {
		if ack, _ := op.Fields["ackMetadataConflict"].(bool); ack {
			if flag, _ := st.payload[3].(bool); flag { // payload[3] = metadata_conflict
				ackClears = true
			}
		}
	}

	// ADR-019 decision 6 / spec «Дубликаты торрентов»: a duplicate infohash
	// whose synced metadata diverges is a TORRENT_METADATA_MISMATCH conflict -
	// the server record is preserved (the diverging fields are NOT written) and
	// metadata_conflict is raised. No intent qualifier (an update with different
	// metadata conflicts too); a revival is exempt (it overwrites and resets the
	// flag); a user-confirmed ack (ackClears above) is exempt too - it applies
	// the confirmed metadata and clears the flag. Only a live, non-revive,
	// non-delete torrent op reaches here with a live row; identical metadata
	// falls through to the plain upsert below (merge: one record, both opIds
	// applied). The flag is raised at a fresh seq once; a repeat conflict bumps
	// nothing (one revision). Conflict ops are not cached in sync_ops (the
	// early return below skips the cache insert).
	if op.Entity == "torrent" && !isDelete && !wasRevive && st.hasRow && !st.deleted &&
		!ackClears && torrentMetadataDiverges(st, op.Fields) {
		infohash, _ := keyValues[0].(string)
		dataChanged := false
		if set, _ := st.payload[3].(bool); !set {
			flagSeq, err := nextSeqInTx(ctx, tx, accountID)
			if err != nil {
				return PushResultItem{}, false, err
			}
			tag, err := tx.Exec(ctx,
				`UPDATE torrents SET metadata_conflict = true, seq = $3
				 WHERE account_id = $1 AND infohash = $2
				   AND deleted = false AND metadata_conflict = false`,
				accountID, infohash, flagSeq)
			if err != nil {
				return PushResultItem{}, false, err
			}
			// RowsAffected > 0: the flag flip is a committed data change -
			// the handler still owes a userdata.changed notice even though
			// no op is "applied" (CodeRabbit PR #52 / Greptile PR #52 G3).
			// A concurrent raiser would make it 0 (repeat conflict: silent).
			dataChanged = tag.RowsAffected() > 0
		}
		// Re-read the preserved server state (metadata_conflict = true now) and
		// report it as the conflict winner with the dedicated code. The server
		// payload carries the winner's seq (ADR-019 amendment): the flag flip
		// above advanced the row's seq, and the client needs the TRUE current
		// seq to bind a later ackMetadataConflict op (rule 3).
		winner, err := readRow(ctx, tx, spec, accountID, keyValues)
		if err != nil {
			return PushResultItem{}, false, err
		}
		res := stampWinnerSeq(conflictResult(op.OpID, spec, winner.keys, winner.payload, winner.deleted), spec, winner.seq)
		res.Code = CodeTorrentMetadataMismatch
		res.dataChanged = dataChanged
		return res, false, nil
	}

	if op.Entity == "watchlist" {
		if code := prepareWatchlistFields(&op, st, wasRevive); code != "" {
			return rejected(op.OpID, code), false, nil
		}
	}

	seq, err := nextSeqInTx(ctx, tx, accountID)
	if err != nil {
		return PushResultItem{}, false, err
	}

	// Insert the typed row (key columns are added by the key loop below).
	cols := []string{"account_id"}
	placeholders := []string{"$1"}
	valArgs := []any{accountID}
	n := 2
	for i, kp := range spec.keys {
		cols = append(cols, kp.col)
		placeholders = append(placeholders, fmt.Sprintf("$%d", n))
		valArgs = append(valArgs, keyArg(kp, keyValues[i]))
		n++
	}
	updates := []string{}
	for _, f := range spec.fields {
		cols = append(cols, f.col)
		placeholders = append(placeholders, fmt.Sprintf("$%d", n))
		switch {
		case epochScoped && f.col == "data_epoch":
			// Rule 16: the validated op epoch is what gets written.
			valArgs = append(valArgs, opEpoch)
		case (op.Entity == "history" || op.Entity == "lists") && f.col == "profile_id":
			// Rule 8: store the PARSED owner UUID by value. uuid.Parse
			// accepts urn:uuid: spellings that PostgreSQL rejects
			// verbatim, which would fail the write and roll back the
			// whole batch.
			valArgs = append(valArgs, owner)
		case spec.entity == "torrent" && f.col == "metadata_conflict":
			// Server-owned flag (CodeRabbit PR #52): a fresh insert always
			// starts at false regardless of the client payload; only the
			// conflict-raise path raises it and a revival resets it.
			valArgs = append(valArgs, false)
		default:
			valArgs = append(valArgs, wireValue(f, op.Fields[f.wire]))
		}
		// The profile data generation is server-owned (spec «Профили»:
		// the server dataEpoch rises with every profile deletion): an
		// edit must never replace data_epoch or the wipe marker - a
		// device queuing an edit with an older epoch copy must not
		// lower the stored generation (its epoch-1 progress/history
		// ops would then pass the stale check). The profile INSERT path
		// keeps the client's values.
		//
		// The torrent metadata-conflict flag is server-owned too
		// (CodeRabbit PR #52): its INSERT value is forced false (the
		// switch case above) and a merge must never overwrite the flag
		// the server raised - the client always sends its own copy
		// (false), so writing it would silently clear a real conflict.
		// Two explicit transitions reset it: a revival (an explicit
		// re-add starts clean) and a user-confirmed ack
		// (ackMetadataConflict, ADR-019 amendment - the write carries
		// the confirmed metadata and clears the flag at a fresh seq).
		serverOwned := (spec.entity == "profile" &&
			(f.col == "data_epoch" || f.col == "progress_history_wiped")) ||
			(spec.entity == "torrent" && f.col == "metadata_conflict")
		if !serverOwned {
			updates = append(updates, fmt.Sprintf("%s = EXCLUDED.%s", f.col, f.col))
		} else if spec.entity == "torrent" && f.col == "metadata_conflict" && (wasRevive || ackClears) {
			updates = append(updates, "metadata_conflict = false")
		}
		n++
	}
	if spec.hasDelete {
		cols = append(cols, "deleted")
		placeholders = append(placeholders, fmt.Sprintf("$%d", n))
		valArgs = append(valArgs, isDelete)
		updates = append(updates, "deleted = EXCLUDED.deleted")
		n++
	}
	cols = append(cols, "seq")
	placeholders = append(placeholders, fmt.Sprintf("$%d", n))
	valArgs = append(valArgs, seq)
	updates = append(updates, "seq = EXCLUDED.seq")

	// Greptile PR #51 P1 / CodeRabbit PR #51: an explicit write to a
	// cascade-capable table clears any stale cascade_deleted_by marker. A
	// row the user explicitly revived (or edited) is no longer a tombstone
	// awaiting the profile revival cascade; a later profile revival must
	// never resurrect rows the user deleted individually. Untouched cascade
	// tombstones keep their marker, so the revival still restores exactly
	// them. Only the upsert path (the insert-only history path has no
	// update list); only cascade-capable tables have the column.
	if spec.cascade {
		updates = append(updates, "cascade_deleted_by = NULL")
	}

	conflictKeys := make([]string, 0, len(spec.keys)+1)
	conflictKeys = append(conflictKeys, "account_id") // PK includes account_id
	for _, kp := range spec.keys {
		conflictKeys = append(conflictKeys, kp.col)
	}

	if spec.appendOK {
		// History (rule 4) is insert-only: a concurrent winner of the same
		// eventId must never be replaced. The per-account advisory lock
		// normally makes this unreachable (the append-only check above
		// already conflicts); DO NOTHING + RowsAffected is the
		// belt-and-braces path. A skipped insert consumes its seq - a
		// harmless gap: seq values are never reused, pull/bootstrap skip
		// gaps.
		insertOnly := fmt.Sprintf(
			"INSERT INTO %s (%s) VALUES (%s) ON CONFLICT DO NOTHING",
			spec.table, strings.Join(cols, ", "), strings.Join(placeholders, ", "))
		tag, err := tx.Exec(ctx, insertOnly, valArgs...)
		if err != nil {
			return PushResultItem{}, false, err
		}
		if tag.RowsAffected() == 0 {
			winner, err := readRow(ctx, tx, spec, accountID, keyValues)
			if err != nil {
				return PushResultItem{}, false, err
			}
			if !winner.hasRow {
				return PushResultItem{}, false, fmt.Errorf(
					"userdata: history insert %s lost to a conflicting row that is gone", op.OpID)
			}
			return conflictResult(op.OpID, spec, winner.keys, winner.payload, winner.deleted), false, nil
		}
	} else {
		upsert := fmt.Sprintf(
			"INSERT INTO %s (%s) VALUES (%s) ON CONFLICT (%s) DO UPDATE SET %s",
			spec.table, strings.Join(cols, ", "), strings.Join(placeholders, ", "),
			strings.Join(conflictKeys, ", "), strings.Join(updates, ", "))
		if _, err := tx.Exec(ctx, upsert, valArgs...); err != nil {
			return PushResultItem{}, false, err
		}
	}

	// Plan task 4.6 (spec «Дубликаты торрентов»): a torrent deletion
	// tombstones its media links in the SAME transaction (a dedicated cascade -
	// torrent_media_links owns no cascade_deleted_by marker), and a non-delete
	// link op committing preferred = true demotes the other live preferred
	// links of the same media (preferred-by-seq, ADR-019). Both run after the
	// row's own upsert and before the op is cached as applied, so idempotent
	// replays never re-run them. A torrent revival does NOT resurrect links.
	if spec.entity == "torrent" && isDelete {
		infohash, _ := keyValues[0].(string)
		if err := cascadeTorrentLinksDelete(ctx, tx, accountID, infohash); err != nil {
			return PushResultItem{}, false, err
		}
	}
	if spec.entity == "torrentMediaLinks" && !isDelete && preferredTrue(op.Fields) {
		infohash, _ := keyValues[0].(string)
		mediaType, _ := keyValues[1].(string)
		if err := demoteOtherPreferredLinks(ctx, tx, accountID, infohash, mediaType,
			toNum(keyValues[2]), toNum(keyValues[3]), toNum(keyValues[4])); err != nil {
			return PushResultItem{}, false, err
		}
	}

	// Spec «Профили» / rule 16: committing a profile deletion, in the SAME
	// transaction as the tombstone and before the op is cached as applied:
	// (a) privacy wipe - delete the profile's progress and history rows so
	// later pull/bootstrap never redeliver pre-deletion data; (b) bump the
	// server data generation - the shipped client sends its own (stale)
	// dataEpoch with the delete, so the stored generation would otherwise
	// stay behind and queued epoch-1 progress/history ops from other
	// devices would pass the stale check; (c) persist the wipe marker on
	// the profile record - it is server-owned (edits and revival never
	// clear it), so a device that pulls only AFTER a revival still sees
	// progressHistoryWiped=true and schedules the local wipe; (d) cascade -
	// tombstone every LIVE record the profile owns in the tombstone-capable
	// tables, stamped with cascade_deleted_by (the rule 16 revival marker).
	// Idempotent replays never reach here (the sync_ops cache returns
	// first), so wipe/bump/marker/cascade happen exactly once per deletion.
	if spec.entity == "profile" && isDelete {
		if _, err := tx.Exec(ctx,
			`DELETE FROM user_progress WHERE account_id = $1 AND profile_id = $2`,
			accountID, owner); err != nil {
			return PushResultItem{}, false, err
		}
		if _, err := tx.Exec(ctx,
			`DELETE FROM user_history WHERE account_id = $1 AND profile_id = $2`,
			accountID, owner); err != nil {
			return PushResultItem{}, false, err
		}
		if _, err := tx.Exec(ctx,
			`UPDATE profiles SET data_epoch = data_epoch + 1,
			 progress_history_wiped = true
			 WHERE account_id = $1 AND profile_id = $2`,
			accountID, owner); err != nil {
			return PushResultItem{}, false, err
		}
		if err := cascadeProfileDelete(ctx, tx, accountID, owner); err != nil {
			return PushResultItem{}, false, err
		}
		// ADR-031 D1 (builder check Q1): the bound profile's own delete committed
		// in THIS batch - every later op in the same batch must see the binding as
		// dead, even though the request started with a live verdict. Mutating the
		// scope needs no extra query: this commit IS the signal. (Scope is the
		// per-request pointer the handler built; mutation cannot leak across
		// requests.)
		if scope != nil && scope.profileID == owner {
			scope.bindingLive = false
		}
	}

	// Spec rule 16 / ADR-020 rule 13 (CodeRabbit PR #51): committing a
	// profile REVIVAL, in the SAME transaction and before the op is cached
	// as applied, resurrects exactly the rows the profile's deletion cascade
	// tombstoned (cascade_deleted_by = the revived profile): every such
	// tombstone becomes live again at a fresh seq with the marker cleared.
	// The gate is op.Revive, NOT isDelete (the revival branch above forces
	// isDelete = false); idempotent replays never reach here (the sync_ops
	// cache returns first), so the restore happens exactly once per revival.
	// Rows purged before the revival no longer exist and are not restored;
	// tombstones from earlier individual deletions carry no marker and stay
	// deleted; progress/history are not touched (physically purged - the
	// rule 16 privacy exception).
	if spec.entity == "profile" && op.Revive != nil && *op.Revive {
		if err := cascadeRestoreMarkedRows(ctx, tx, accountID, owner); err != nil {
			return PushResultItem{}, false, err
		}
	}

	if _, err := tx.Exec(ctx,
		`INSERT INTO sync_ops (account_id, op_id, applied_seq) VALUES ($1, $2, $3)`,
		accountID, op.OpID, seq); err != nil {
		return PushResultItem{}, false, err
	}
	// wasDeletion: this op committed a deletion (fresh, non-revival; tables
	// without a deleted column never tombstone).
	return PushResultItem{OpID: op.OpID, Status: "applied", Seq: seq}, spec.hasDelete && isDelete, nil
}

// cascadeProfileDelete tombstones every LIVE row the deleted profile owns in
// the tombstone-capable tables (spec rule 16; the client reference is the sim
// contract modules/userdata/src/sync/simServer.testutil.ts CASCADE_ENTITIES:
// watchlist, favorites, ratings, prefs, lists, listItems). progress/history
// were physically purged by the caller - no tombstones (the rule 16 privacy
// exception). Only LIVE rows are touched: a row tombstoned earlier keeps its
// own seq and cascade_deleted_by = NULL, so a later profile revival can
// resurrect exactly the rows this cascade stamps - and no earlier individual
// deletions. Each tombstone is a fresh revision (its own seq from the
// per-account sync sequence), so pull delivers it; the deleted profile's id
// is stamped as cascade_deleted_by (migration 0005), the marker the revival
// cascade binds to (cascadeRestoreMarkedRows). Wire exposure of the marker
// stays a registered follow-up.
func cascadeProfileDelete(ctx context.Context, tx pgx.Tx, accountID, profileID uuid.UUID) error {
	// user_list_items owns no profile_id (schema 0002): ownership follows the
	// parent list. ALL of the profile's list ids are collected BEFORE the
	// lists themselves are tombstoned below - DELETED ones included: an
	// individual list delete tombstones only the list row and leaves its
	// items live (Greptile PR #51 P1), so filtering the collection by
	// deleted = false would let those live items escape the cascade. The
	// item updates keep their own deleted = false filter (cascadeTombstoneLiveRows),
	// so item tombstones stamped earlier are never re-stamped.
	var liveLists []uuid.UUID
	rows, err := tx.Query(ctx,
		`SELECT list_id FROM user_lists
		 WHERE account_id = $1 AND profile_id = $2`,
		accountID, profileID)
	if err != nil {
		return err
	}
	for rows.Next() {
		var id uuid.UUID
		if err := rows.Scan(&id); err != nil {
			rows.Close()
			return err
		}
		liveLists = append(liveLists, id)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}

	// Profile-scoped tables: the UPDATE scope keeps profile_id (in whereSQL)
	// plus the row's full key, so it can never tombstone another profile's
	// row with the same media key.
	// ADR-039 6.1: every cascade tombstone writes its deletion_audit row in
	// the same transaction with the same seq, so retention can purge it.
	at := time.Now().UTC()
	scoped := []struct {
		entity string
		table  string
		keys   []string
	}{
		{"watchlist", "user_watchlist", []string{"media_type", "tmdb_id"}},
		{"favorites", "user_favorites", []string{"media_type", "tmdb_id"}},
		{"ratings", "user_ratings", []string{"media_type", "tmdb_id"}},
		{"prefs", "user_prefs", []string{"pref_key"}},
		{"lists", "user_lists", []string{"list_id"}},
	}
	for _, t := range scoped {
		if err := cascadeTombstoneLiveRows(ctx, tx, accountID, profileID, t.entity, t.table,
			"account_id = $1 AND profile_id = $2",
			[]any{accountID, profileID}, t.keys, at); err != nil {
			return err
		}
	}

	// List items: tombstone the live items of each profile list collected
	// above (the lists themselves are already tombstoned; ownership was
	// resolved through user_lists).
	for _, listID := range liveLists {
		if err := cascadeTombstoneLiveRows(ctx, tx, accountID, profileID, "listItems", "user_list_items",
			"account_id = $1 AND list_id = $2",
			[]any{accountID, listID}, []string{"media_type", "tmdb_id"}, at); err != nil {
			return err
		}
	}
	return nil
}

// cascadeTombstoneLiveRows tombstones every LIVE row of one table selected by
// whereSQL (the account/profile or account/list scope): per row it allocates
// a fresh seq and sets deleted = true + cascade_deleted_by = profileID,
// matching the row by the full identity (whereSQL scope + keyCols) so the
// UPDATE can never escape the selection. The deleted = false re-filter keeps
// an already-tombstoned row untouched (its own seq, no marker). The per-
// account advisory lock Push holds serializes writers, so the selected set
// is stable within the transaction.
func cascadeTombstoneLiveRows(ctx context.Context, tx pgx.Tx, accountID, profileID uuid.UUID,
	entity, table, whereSQL string, whereArgs []any, keyCols []string, at time.Time) error {
	rows, err := tx.Query(ctx,
		fmt.Sprintf("SELECT %s FROM %s WHERE %s AND deleted = false",
			strings.Join(keyCols, ", "), table, whereSQL),
		whereArgs...)
	if err != nil {
		return err
	}
	var live [][]any
	for rows.Next() {
		// Typed destinations: uuid keys decode as uuid.UUID and pass back as
		// query arguments; text keys as string; tmdb_id (integer) as int32.
		ptrs := make([]any, len(keyCols))
		for i, col := range keyCols {
			switch col {
			case "list_id":
				ptrs[i] = new(uuid.UUID)
			case "tmdb_id":
				ptrs[i] = new(int32)
			default: // media_type, pref_key (text)
				ptrs[i] = new(string)
			}
		}
		if err := rows.Scan(ptrs...); err != nil {
			rows.Close()
			return err
		}
		vals := make([]any, len(ptrs))
		for i, p := range ptrs {
			vals[i] = deref(p)
		}
		live = append(live, vals)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}

	for _, kv := range live {
		seq, err := nextSeqInTx(ctx, tx, accountID)
		if err != nil {
			return err
		}
		args := append(append([]any{}, whereArgs...), kv...)
		keyConds := make([]string, len(keyCols))
		for i, col := range keyCols {
			keyConds[i] = fmt.Sprintf("%s = $%d", col, len(whereArgs)+i+1)
		}
		args = append(args, seq, profileID)
		query := fmt.Sprintf(
			"UPDATE %s SET deleted = true, seq = $%d, cascade_deleted_by = $%d WHERE %s AND %s AND deleted = false",
			table, len(args)-1, len(args), whereSQL, strings.Join(keyConds, " AND "))
		tag, err := tx.Exec(ctx, query, args...)
		if err != nil {
			return err
		}
		if tag.RowsAffected() > 0 {
			if err := insertDeletionAudit(ctx, tx, DeletionAuditEntry{
				AccountID: accountID,
				Entity:    entity,
				Seq:       seq,
				At:        at,
			}); err != nil {
				return err
			}
		}
	}
	return nil
}

// cascadeRestoreMarkedRows resurrects exactly the rows the profile's deletion
// cascade tombstoned (spec rule 16 / ADR-020 rule 13, CodeRabbit PR #51):
// every tombstone-capable table row stamped cascade_deleted_by = profileID
// becomes live again at a fresh seq, and the marker is cleared - the
// invariant is that cascade_deleted_by is non-NULL only on tombstones
// AWAITING revival. Rows purged before the revival no longer exist and are
// not restored; tombstones from earlier individual deletions carry no marker
// and stay deleted; progress/history are not touched (physically purged -
// the rule 16 privacy exception).
func cascadeRestoreMarkedRows(ctx context.Context, tx pgx.Tx, accountID, profileID uuid.UUID) error {
	// Profile-scoped tables: the marker alone selects this profile's cascade
	// tombstones; the UPDATE scope keeps profile_id (in whereSQL) plus the
	// row's full key, so it can never restore another profile's row.
	scoped := []struct {
		table string
		keys  []string
	}{
		{"user_watchlist", []string{"media_type", "tmdb_id"}},
		{"user_favorites", []string{"media_type", "tmdb_id"}},
		{"user_ratings", []string{"media_type", "tmdb_id"}},
		{"user_prefs", []string{"pref_key"}},
		{"user_lists", []string{"list_id"}},
	}
	for _, t := range scoped {
		if err := cascadeRestoreRows(ctx, tx, accountID, t.table,
			"account_id = $1 AND profile_id = $2 AND cascade_deleted_by = $3",
			[]any{accountID, profileID, profileID}, t.keys); err != nil {
			return err
		}
	}
	// List items: user_list_items owns no profile_id (schema 0002), so the
	// CURRENT parent-list ownership is checked instead (CodeRabbit PR #51):
	// a list explicitly revived under a different live profile must not have
	// its items resurrected by the OLD owner's profile revival. No deleted
	// filter on the parent: a list deleted BEFORE its profile keeps its own
	// tombstone, the profile-delete cascade still stamps its items, and
	// those items belong to the SAME profile - the revival restores them.
	if err := cascadeRestoreRows(ctx, tx, accountID, "user_list_items",
		`account_id = $1 AND cascade_deleted_by = $2 AND EXISTS (SELECT 1 FROM user_lists l
	        WHERE l.account_id = user_list_items.account_id
	          AND l.list_id = user_list_items.list_id
	          AND l.profile_id = $3)`,
		[]any{accountID, profileID, profileID}, []string{"list_id", "media_type", "tmdb_id"}); err != nil {
		return err
	}
	return nil
}

// cascadeRestoreRows resurrects every marker-stamped tombstone of one table
// selected by whereSQL (which carries the cascade_deleted_by filter): per
// row it allocates a fresh seq, sets deleted = false and clears
// cascade_deleted_by, matching by the full identity (whereSQL scope +
// keyCols) so the UPDATE can never escape the selection. The deleted = true
// filter keeps live rows untouched. The per-account advisory lock Push
// holds serializes writers, so the selected set is stable within the
// transaction.
func cascadeRestoreRows(ctx context.Context, tx pgx.Tx, accountID uuid.UUID,
	table, whereSQL string, whereArgs []any, keyCols []string) error {
	rows, err := tx.Query(ctx,
		fmt.Sprintf("SELECT %s FROM %s WHERE %s AND deleted = true",
			strings.Join(keyCols, ", "), table, whereSQL),
		whereArgs...)
	if err != nil {
		return err
	}
	var marked [][]any
	for rows.Next() {
		// Typed destinations: uuid keys decode as uuid.UUID and pass back as
		// query arguments; text keys as string; tmdb_id (integer) as int32.
		ptrs := make([]any, len(keyCols))
		for i, col := range keyCols {
			switch col {
			case "list_id":
				ptrs[i] = new(uuid.UUID)
			case "tmdb_id":
				ptrs[i] = new(int32)
			default: // media_type, pref_key (text)
				ptrs[i] = new(string)
			}
		}
		if err := rows.Scan(ptrs...); err != nil {
			rows.Close()
			return err
		}
		vals := make([]any, len(ptrs))
		for i, p := range ptrs {
			vals[i] = deref(p)
		}
		marked = append(marked, vals)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}

	for _, kv := range marked {
		seq, err := nextSeqInTx(ctx, tx, accountID)
		if err != nil {
			return err
		}
		args := append(append([]any{}, whereArgs...), kv...)
		keyConds := make([]string, len(keyCols))
		for i, col := range keyCols {
			keyConds[i] = fmt.Sprintf("%s = $%d", col, len(whereArgs)+i+1)
		}
		args = append(args, seq)
		query := fmt.Sprintf(
			"UPDATE %s SET deleted = false, seq = $%d, cascade_deleted_by = NULL WHERE %s AND %s AND deleted = true",
			table, len(args), whereSQL, strings.Join(keyConds, " AND "))
		if _, err := tx.Exec(ctx, query, args...); err != nil {
			return err
		}
	}
	return nil
}

func keyArg(kp keyPart, v any) any {
	if kp.str {
		return keyString(v)
	}
	return toNum(v)
}

func keyCols(spec entitySpec) []string {
	cols := make([]string, 0, len(spec.keys))
	for _, kp := range spec.keys {
		cols = append(cols, kp.col)
	}
	return cols
}

// ---- Torrent library (plan task 4.6, spec «Дубликаты торрентов») ----

// validateTorrentFields checks the RAW fields of a torrent op against the
// column contracts (migrations/0002_userdata.sql): title is a required string
// of 1-300 runes after trim, sizeBytes is a required whole number >= 0, and
// category is an optional free-form string (the client-side torrent model
// carries no category enumeration - owner open question p.4, so there is NO
// server-side allowlist). It runs for delete ops too, but only the STORAGE
// SAFETY checks apply to a tombstone: the upsert writes the field values even
// for a tombstone write, so a missing/non-string title, a NUL, or an
// out-of-range number would make PostgreSQL fail the whole batch (CodeRabbit
// PR #52 round 2). The 1-300 rune length rule is a CREATE rule and is skipped
// for deletes: a legacy torrent stored by the pre-release server may carry a
// longer title (the column is unrestricted text), and such a row must remain
// deletable - the client lays down a local tombstone and receives the ACK, so
// a rejected delete would strand the server row as live forever (Greptile
// PR #52 round-3 P1 / CodeRabbit Minor). It inspects op.Fields directly, NOT
// the wireValue-coerced values: wireValue would turn a non-string title into
// its string form and a non-number sizeBytes into 0, hiding the invalid op.
// Returns the rejection code, or "" when the op is valid.
func validateTorrentFields(fields map[string]any, isDelete bool) string {
	title, ok := fields["title"].(string)
	if !ok {
		return CodeTorrentTitleInvalid
	}
	if !isDelete {
		if n := len([]rune(strings.TrimSpace(title))); n < 1 || n > 300 {
			return CodeTorrentTitleInvalid
		}
	}
	if strings.ContainsRune(title, 0) {
		// PostgreSQL text cannot store NUL (invalid byte sequence): the write
		// would fail and abort the WHOLE batch, so reject per-op first
		// (CodeRabbit PR #52).
		return CodeTorrentTitleInvalid
	}
	if !validWholeNonNeg(fields["sizeBytes"], float64(math.MaxInt64)) {
		return CodeTorrentSizeInvalid
	}
	if v, present := fields["category"]; present && v != nil {
		s, ok := v.(string)
		if !ok || strings.ContainsRune(s, 0) {
			return CodeTorrentCategoryInvalid
		}
	}
	// ackMetadataConflict (ADR-019 amendment): an op-level INSTRUCTION, not a
	// stored column - when present it must be a JSON boolean (null counts as
	// absent). A non-boolean is rejected per-op instead of being silently
	// coerced; the field is inert on deletes (a tombstone has no flag to
	// clear) but still type-checked here for contract consistency.
	if v, present := fields["ackMetadataConflict"]; present && v != nil {
		if _, ok := v.(bool); !ok {
			return CodeTorrentAckInvalid
		}
	}
	return ""
}

// validateTorrentLinkFields checks the RAW fields of a torrentMediaLinks op
// (delete ops too - the upsert writes the field values even for a tombstone
// write, CodeRabbit PR #52 round 2): fileIndex is optional (the column
// defaults to 0) and, when present, must be a whole number >= 0. Returns the
// rejection code, or "" when the op is valid.
func validateTorrentLinkFields(fields map[string]any) string {
	if v, present := fields["fileIndex"]; present && v != nil {
		if !validWholeNonNeg(v, float64(math.MaxInt32)+1) {
			return CodeTorrentFileIndexInvalid
		}
	}
	return ""
}

// validWholeNonNeg reports whether v is a JSON whole number in [0, bound) -
// wire numbers decode as float64, so a value representable in float64 but
// beyond the storage column (size_bytes bigint, file_index int4) would make
// PostgreSQL fail the whole batch; the EXCLUSIVE upper bound rejects it
// per-op instead (Greptile PR #52 G1/G2, CodeRabbit PR #52). The bounds are
// chosen so float64 represents them exactly: float64(math.MaxInt64) == 2^63
// (excludes the 2^63 value that overflows bigint) and float64(math.MaxInt32)+1
// == 2^31 (accepts the int4 max 2147483647).
func validWholeNonNeg(v any, bound float64) bool {
	n, ok := v.(float64)
	if !ok {
		return false
	}
	return n == math.Trunc(n) && n >= 0 && n < bound
}

// torrentMetadataDiverges reports whether an incoming torrent op's synced
// metadata (title, sizeBytes, category) differs from the stored live row - the
// ADR-019 decision 6 duplicate condition. Title is compared trimmed; category
// conflicts only when BOTH sides carry one and they differ (a missing category
// never conflicts - client rule, torrents.ts upsertTorrent). addedAt /
// lastUsedAt are NOT compared: a merge overwrites them LWW, and the sim's
// SYNCED_TORRENT_FIELDS "year" is not a synced column here.
func torrentMetadataDiverges(st rowState, fields map[string]any) bool {
	storedTitle := ""
	if p, ok := st.payload[0].(*string); ok && p != nil {
		storedTitle = *p
	}
	inTitle, _ := fields["title"].(string)
	if strings.TrimSpace(storedTitle) != strings.TrimSpace(inTitle) {
		return true
	}
	if toNum(st.payload[1]) != toNum(fields["sizeBytes"]) {
		return true
	}
	storedCat := (*string)(nil)
	if p, ok := st.payload[2].(*string); ok {
		storedCat = p
	}
	if v, present := fields["category"]; present && v != nil && storedCat != nil {
		if inCat, ok := v.(string); ok && *storedCat != inCat {
			return true
		}
	}
	return false
}

// preferredTrue reports whether a link op commits preferred = true (the raw
// wire value; absent or non-true means no demotion).
func preferredTrue(fields map[string]any) bool {
	b, _ := fields["preferred"].(bool)
	return b
}

// cascadeTorrentLinksDelete tombstones every LIVE media link of a deleted
// torrent in the SAME transaction (spec «Дубликаты торрентов»: removing a
// torrent removes its library links). torrent_media_links owns no
// cascade_deleted_by column, so this is a dedicated helper rather than
// cascadeTombstoneLiveRows: each row is stamped deleted = true at its OWN
// fresh seq (pull delivers every tombstone; seq stays unique per account,
// matching the cascadeTombstoneLiveRows pattern). A torrent revival does NOT
// resurrect these links - the client re-links explicitly with baseSeq
// (rule 11). The deletion audit records ONE entry per op (the torrent), not
// per cascaded link.
func cascadeTorrentLinksDelete(ctx context.Context, tx pgx.Tx, accountID uuid.UUID, infohash string) error {
	rows, err := tx.Query(ctx,
		`SELECT media_type, tmdb_id, season, episode FROM torrent_media_links
		 WHERE account_id = $1 AND infohash = $2 AND deleted = false`,
		accountID, infohash)
	if err != nil {
		return err
	}
	type linkKey struct {
		mediaType               string
		tmdbID, season, episode int32
	}
	var keys []linkKey
	for rows.Next() {
		var k linkKey
		if err := rows.Scan(&k.mediaType, &k.tmdbID, &k.season, &k.episode); err != nil {
			rows.Close()
			return err
		}
		keys = append(keys, k)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for _, k := range keys {
		seq, err := nextSeqInTx(ctx, tx, accountID)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx,
			`UPDATE torrent_media_links SET deleted = true, seq = $7
			 WHERE account_id = $1 AND infohash = $2 AND media_type = $3
			   AND tmdb_id = $4 AND season = $5 AND episode = $6
			   AND deleted = false`,
			accountID, infohash, k.mediaType, k.tmdbID, k.season, k.episode, seq); err != nil {
			return err
		}
	}
	return nil
}

// demoteOtherPreferredLinks implements the preferred-by-seq resolution
// (spec rule 7 / ADR-019): committing preferred = true on one media link
// demotes every OTHER live preferred link for the SAME media
// (media_type, tmdb_id, season, episode) at a LATER seq, so the newest
// preferred write wins. Links on other media and non-preferred links are
// untouched. Each demoted row gets its own fresh seq (pull delivery; seq
// uniqueness per account).
func demoteOtherPreferredLinks(ctx context.Context, tx pgx.Tx, accountID uuid.UUID,
	infohash, mediaType string, tmdbID, season, episode int64) error {
	rows, err := tx.Query(ctx,
		`SELECT infohash FROM torrent_media_links
		 WHERE account_id = $1 AND media_type = $2 AND tmdb_id = $3
		   AND season = $4 AND episode = $5 AND preferred = true
		   AND deleted = false AND infohash <> $6`,
		accountID, mediaType, tmdbID, season, episode, infohash)
	if err != nil {
		return err
	}
	var others []string
	for rows.Next() {
		var h string
		if err := rows.Scan(&h); err != nil {
			rows.Close()
			return err
		}
		others = append(others, h)
	}
	rows.Close()
	if err := rows.Err(); err != nil {
		return err
	}
	for _, h := range others {
		seq, err := nextSeqInTx(ctx, tx, accountID)
		if err != nil {
			return err
		}
		if _, err := tx.Exec(ctx,
			`UPDATE torrent_media_links SET preferred = false, seq = $7
			 WHERE account_id = $1 AND infohash = $2 AND media_type = $3
			   AND tmdb_id = $4 AND season = $5 AND episode = $6
			   AND deleted = false`,
			accountID, h, mediaType, tmdbID, season, episode, seq); err != nil {
			return err
		}
	}
	return nil
}

func rejected(opID, code string) PushResultItem {
	return PushResultItem{OpID: opID, Status: "rejected", Code: code}
}

func conflictResult(opID string, spec entitySpec, keyVals, payload []any, deleted bool) PushResultItem {
	cols := payload
	if spec.hasDelete {
		cols = append(append([]any(nil), payload...), deleted)
	}
	return PushResultItem{
		OpID:   opID,
		Status: "conflict",
		Server: reconstructFields(spec, keyVals, cols),
	}
}

// stampWinnerSeq carries the winner's seq on a torrent conflict's server
// payload (ADR-019 amendment): the conflict-raise path advances the row's
// seq (the flag flip), and a revision-bound ackMetadataConflict op must bind
// to the TRUE current seq. Pull/bootstrap already stamp seq on delivered
// rows; without this, the client's observed seq would be stale after a push
// conflict and every ack would conflict forever (until the next pull). Other
// entities are untouched (the client never acks their conflicts).
func stampWinnerSeq(res PushResultItem, spec entitySpec, seq int64) PushResultItem {
	if spec.entity == "torrent" && res.Server != nil {
		res.Server["seq"] = seq
	}
	return res
}

// ---- Pull ----

// Pull delivers every revision with seq > cursor in ascending seq order,
// paged by limit. Each synced table is queried separately (column layouts
// differ) and the rows are merge-sorted by seq in Go. All tables are read
// from ONE REPEATABLE READ READ-ONLY snapshot: a Push committing between
// two table queries can no longer make the page skip a revision while
// advancing NextCursor past it (the skipped item would then be lost for
// every later page).
// Rule 6: a cursor below retained_seq signals ErrFullResyncRequired (the
// purged revisions are gone); a cursor equal to retained_seq proceeds.
// Wipe signal (Greptile PR #46 P1): a cursor ABOVE last_seq signals
// ErrFullResyncRequired too - only a privacy wipe lowers last_seq, so an
// ahead cursor is a pre-wipe device or a broken client; a cursor equal to
// last_seq proceeds with an empty page.
// Generation gate (ADR-029): a generation different from the server's
// wipe_generation (the client's last observed value) signals
// ErrFullResyncRequired - the device predates a privacy wipe (or is
// broken), and paging it would silently skip the post-wipe rebuild even
// when its cursor happens to sit below last_seq (PR #46 residual window).
func (s *Service) Pull(ctx context.Context, accountID uuid.UUID, cursor int64, limit int, generation int64) (PullResponse, error) {
	if limit <= 0 {
		limit = MaxPushOps
	}
	// Greptile P2 (security): an unbounded positive limit lets any logged-in
	// device ask for the whole account in one request - every row of every
	// table loaded into memory, merge-sorted and marshalled at once. Cap the
	// page at MaxPushOps (the push-batch bound, and the client's
	// DEFAULT_PULL_LIMIT); larger backlogs arrive page by page through
	// hasMore/nextCursor.
	if limit > MaxPushOps {
		limit = MaxPushOps
	}
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{
		IsoLevel:   pgx.RepeatableRead,
		AccessMode: pgx.ReadOnly,
	})
	if err != nil {
		return PullResponse{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	// Rule 6, inside the SAME repeatable-read snapshot as the page: a
	// cursor below the retention horizon sits behind purged revisions no
	// page can deliver - signal full resync instead of paging.
	retained, err := retainedSeqFor(ctx, tx, accountID)
	if err != nil {
		return PullResponse{}, err
	}
	if cursor < retained {
		return PullResponse{}, ErrFullResyncRequired
	}

	// Wipe signal (Greptile PR #46 P1 / CodeRabbit PR #46 Major): a cursor
	// beyond last_seq is a pre-wipe cursor (server-issued cursors never
	// exceed last_seq; only a wipe lowers it) or a broken client. Paging
	// such a cursor would return an empty page at the stale cursor while
	// the device keeps its deleted local rows and misses every post-wipe
	// revision numbered below its cursor - signal full resync instead, so
	// the client bootstraps into the post-wipe state. A cursor equal to
	// last_seq proceeds (empty page, normal). Read inside the SAME
	// repeatable-read snapshot as the page.
	last, err := lastSeqFor(ctx, tx, accountID)
	if err != nil {
		return PullResponse{}, err
	}
	if cursor > last {
		return PullResponse{}, ErrFullResyncRequired
	}

	// Generation gate (ADR-029, PR #46 residual window): the puller must
	// carry the wipe_generation it last observed. A mismatch means the
	// device predates a privacy wipe (stale generation) or is broken
	// (future generation): paging it would return post-wipe revisions as
	// if they were incremental updates to pre-wipe local state, or an
	// empty page that leaves the device's deleted rows in place. Read
	// inside the SAME repeatable-read snapshot as the page.
	serverGen, err := wipeGenerationFor(ctx, tx, accountID)
	if err != nil {
		return PullResponse{}, err
	}
	if generation != serverGen {
		return PullResponse{}, ErrFullResyncRequired
	}

	all := make([]PullChange, 0, 64)
	for _, spec := range entitySpecs {
		sel := "seq"
		for _, kp := range spec.keys {
			sel += ", " + kp.col
		}
		if spec.hasDelete {
			sel += ", deleted"
		}
		for _, f := range spec.fields {
			sel += ", " + f.col
		}
		query := fmt.Sprintf("SELECT %s FROM %s WHERE account_id = $1 AND seq > $2 ORDER BY seq LIMIT $3",
			sel, spec.table)
		rows, err := tx.Query(ctx, query, accountID, cursor, limit+1)
		if err != nil {
			return PullResponse{}, err
		}
		for rows.Next() {
			change, err := scanRow(spec, rows)
			if err != nil {
				rows.Close()
				return PullResponse{}, err
			}
			all = append(all, change)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return PullResponse{}, err
		}
	}

	// Merge-sort by seq (seq is unique per account, so the order is total).
	sort.Slice(all, func(i, j int) bool { return all[i].Seq < all[j].Seq })
	hasMore := len(all) > limit
	if hasMore {
		all = all[:limit]
	}
	nextCursor := cursor
	if len(all) > 0 {
		nextCursor = all[len(all)-1].Seq
	}
	if err := tx.Commit(ctx); err != nil {
		return PullResponse{}, err
	}
	return PullResponse{Changes: all, NextCursor: nextCursor, HasMore: hasMore, Generation: serverGen}, nil
}

// scanRow scans one row of a spec-shaped query with typed destinations
// (uuid columns decode as uuid.UUID; ts as time.Time; jsonb as raw bytes)
// and rebuilds the wire change.
func scanRow(spec entitySpec, rows pgx.Rows) (PullChange, error) {
	n := 1 + len(spec.keys) + boolInt(spec.hasDelete) + len(spec.fields)
	ptrs := make([]any, n)
	ptrs[0] = new(int64)
	idx := 1
	for _, kp := range spec.keys {
		if kp.uuid {
			ptrs[idx] = new(uuid.UUID)
		} else {
			ptrs[idx] = new(any)
		}
		idx++
	}
	deleted := false
	if spec.hasDelete {
		ptrs[idx] = new(bool)
		idx++
	}
	for _, f := range spec.fields {
		ptrs[idx] = destFor(f)
		idx++
	}
	if err := rows.Scan(ptrs...); err != nil {
		return PullChange{}, err
	}

	seq := ptrs[0].(*int64)
	keyVals := make([]any, len(spec.keys))
	for i := range spec.keys {
		keyVals[i] = deref(ptrs[1+i])
	}
	off := 1 + len(spec.keys)
	if spec.hasDelete {
		deleted = *(ptrs[off].(*bool))
		off++
	}
	payload := make([]any, 0, len(spec.fields)+1)
	for i := range spec.fields {
		payload = append(payload, deref(ptrs[off+i]))
	}
	payload = append(payload, deleted) // deleted scanned last (reconstructFields)

	return PullChange{
		Entity:    spec.entity,
		EntityKey: buildEntityKey(spec, keyVals),
		Fields:    reconstructFields(spec, keyVals, payload),
		Deleted:   deleted,
		Seq:       *seq,
	}, nil
}

func deref(p any) any { return reflect.Indirect(reflect.ValueOf(p)).Interface() }

// destFor picks the scan destination for one payload column. Nullable text
// and timestamptz columns (profile avatar/maturity_rating/pin_hash, history
// ended_at/device_id, torrent category/last_used_at) are scanned into double
// pointers: pgx v5 rejects NULL for *string/*time.Time but accepts **T,
// leaving the inner pointer nil for NULL (fieldValue turns that into absence
// on the wire). Non-NULL values scan identically through **T.
func destFor(f wireField) any {
	if f.col == "profile_id" || f.col == "list_id" {
		return new(uuid.UUID) // uuid payload columns (NOT NULL)
	}
	switch f.kind {
	case kindStr:
		return new(*string)
	case kindInt:
		return new(int64)
	case kindBool:
		return new(bool)
	case kindTS:
		return new(*time.Time)
	case kindEpoch:
		return new(int64)
	case kindJSON:
		return new([]byte)
	}
	return new(any)
}

func boolInt(b bool) int {
	if b {
		return 1
	}
	return 0
}

// toNum normalizes integer decodings (int32/int64/float64) to int64.
func toNum(v any) int64 {
	switch n := v.(type) {
	case int64:
		return n
	case int32:
		return int64(n)
	case int:
		return int64(n)
	case float64:
		return int64(n)
	}
	return 0
}

// ---- Sync state ----

// CurrentSeq returns the account's current sync cursor (sync_seq.last_seq):
// the highest seq allocated so far. It backs GET /v1/sync/state. A missing
// sync_seq row means nothing was ever allocated for the account, so the
// cursor is 0 (same convention as lastSeqFor). Informational only: clients
// must NOT use it for sync decisions - pull/push/bootstrap remain the
// source of truth (spec).
func (s *Service) CurrentSeq(ctx context.Context, accountID uuid.UUID) (int64, error) {
	var last int64
	err := s.pool.QueryRow(ctx,
		`SELECT last_seq FROM sync_seq WHERE account_id = $1`, accountID).Scan(&last)
	if errors.Is(err, pgx.ErrNoRows) {
		return 0, nil
	}
	return last, err
}

// ---- Bootstrap ----

// Bootstrap returns the latest revision per entity key from ONE
// transactional slice plus the current cursor (spec: applied atomically).
// Rows and cursor are read from a single REPEATABLE READ READ-ONLY
// snapshot: a write committed after the snapshot started cannot appear in
// the cursor while missing from the rows (the client would then pull past
// the missing item forever).
//
// An account with zero live personal profiles bootstraps into an EMPTY
// snapshot without error (ADR-030 phase 2, D6.2c/Q6): the server no longer
// creates the first personal profile - the client owns creation via a push
// op, name collisions surface as PROFILE_NAME_TAKEN (client reconciliation,
// ADR-020 §16), and a tombstone-only snapshot is delivered as-is.
func (s *Service) Bootstrap(ctx context.Context, accountID uuid.UUID) (BootstrapResponse, error) {
	tx, err := s.pool.BeginTx(ctx, pgx.TxOptions{
		IsoLevel:   pgx.RepeatableRead,
		AccessMode: pgx.ReadOnly,
	})
	if err != nil {
		return BootstrapResponse{}, err
	}
	defer func() { _ = tx.Rollback(ctx) }()

	snapshot := make(map[string][]map[string]any)
	for _, spec := range entitySpecs {
		keyList := make([]string, 0, len(spec.keys))
		for _, kp := range spec.keys {
			keyList = append(keyList, kp.col)
		}
		sel := "seq"
		for _, kp := range spec.keys {
			sel += ", " + kp.col
		}
		if spec.hasDelete {
			sel += ", deleted"
		}
		for _, f := range spec.fields {
			sel += ", " + f.col
		}
		query := fmt.Sprintf(
			"SELECT DISTINCT ON (%s) %s FROM %s WHERE account_id = $1 ORDER BY %s, seq DESC",
			strings.Join(keyList, ", "), sel, spec.table, strings.Join(keyList, ", "))
		rows, err := tx.Query(ctx, query, accountID)
		if err != nil {
			return BootstrapResponse{}, err
		}
		for rows.Next() {
			change, err := scanRow(spec, rows)
			if err != nil {
				rows.Close()
				return BootstrapResponse{}, err
			}
			row := change.Fields
			if spec.entity == "torrent" || spec.entity == "torrentMediaLinks" || spec.entity == "watchlist" {
				// The client applies bootstrap rows as-is; torrent, torrent-link
				// and watchlist rows carry the server seq so a revival can bind to
				// the tombstone seq it saw (rule 11) - exactly what the
				// incremental pull does by stamping change.seq onto fields
				// (pull.ts).
				row = make(map[string]any, len(change.Fields)+1)
				for k, v := range change.Fields {
					row[k] = v
				}
				row["seq"] = change.Seq
			}
			snapshot[spec.store] = append(snapshot[spec.store], row)
		}
		rows.Close()
		if err := rows.Err(); err != nil {
			return BootstrapResponse{}, err
		}
	}

	var cursor, generation int64
	_ = tx.QueryRow(ctx, `SELECT last_seq, wipe_generation FROM sync_seq WHERE account_id = $1`, accountID).Scan(&cursor, &generation)
	if err := tx.Commit(ctx); err != nil {
		return BootstrapResponse{}, err
	}
	return BootstrapResponse{Snapshot: snapshot, Cursor: cursor, Generation: generation}, nil
}
