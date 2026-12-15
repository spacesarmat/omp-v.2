-- 0002_userdata.sql — backend schema for the userdata domain (plan 4, task 4.1).
-- Sources: plan Data Model (Backend/PostgreSQL) + spec docs/knowledge/06-Backend/
-- "User Data and Sync.md" (entities, backend schema, retention rules).
-- Conventions: account-scoped composite keys; seq = per-account monotonic sync
-- sequence issued through sync_seq; deleted rows are tombstones (never NULL);
-- data_epoch = server profile-data generation (rule 16), bumped per profile
-- deletion; (account_id, seq) index on every synced table for pull delivery.

CREATE TABLE profiles (
    account_id             uuid        NOT NULL,
    profile_id             uuid        NOT NULL,
    name                   text        NOT NULL,
    kind                   text        NOT NULL CHECK (kind IN ('adult', 'kids')),
    avatar                 text,
    maturity_rating        text,
    family_visible         boolean     NOT NULL DEFAULT true,
    pin_hash               text,
    data_epoch             bigint      NOT NULL DEFAULT 1,
    progress_history_wiped boolean     NOT NULL DEFAULT false,
    created_at             timestamptz NOT NULL DEFAULT now(),
    deleted                boolean     NOT NULL DEFAULT false,
    seq                    bigint      NOT NULL,
    PRIMARY KEY (account_id, profile_id)
);

CREATE UNIQUE INDEX profiles_name_unique
    ON profiles (account_id, lower(name))
    WHERE deleted = false;
CREATE INDEX profiles_account_seq ON profiles (account_id, seq);

CREATE TABLE user_progress (
    account_id  uuid        NOT NULL,
    profile_id  uuid        NOT NULL,
    media_type  text        NOT NULL CHECK (media_type IN ('movie', 'tv')),
    tmdb_id     integer     NOT NULL,
    season      integer     NOT NULL DEFAULT 0,
    episode     integer     NOT NULL DEFAULT 0,
    position_ms bigint      NOT NULL,
    duration_ms bigint      NOT NULL,
    completed   boolean     NOT NULL DEFAULT false,
    data_epoch  bigint      NOT NULL DEFAULT 1,
    seq         bigint      NOT NULL,
    updated_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (account_id, profile_id, media_type, tmdb_id, season, episode)
);
CREATE INDEX user_progress_account_seq ON user_progress (account_id, seq);

CREATE TABLE user_history (
    account_id  uuid        NOT NULL,
    id          uuid        NOT NULL,
    profile_id  uuid        NOT NULL,
    media_type  text        NOT NULL CHECK (media_type IN ('movie', 'tv')),
    tmdb_id     integer     NOT NULL,
    season      integer     NOT NULL DEFAULT 0,
    episode     integer     NOT NULL DEFAULT 0,
    position_ms bigint      NOT NULL,
    duration_ms bigint      NOT NULL,
    completed   boolean     NOT NULL DEFAULT false,
    started_at  timestamptz NOT NULL,
    ended_at    timestamptz,
    device_id   text,
    data_epoch  bigint      NOT NULL DEFAULT 1,
    seq         bigint      NOT NULL,
    PRIMARY KEY (account_id, id)
);
CREATE INDEX user_history_account_seq ON user_history (account_id, seq);
CREATE INDEX user_history_profile_started ON user_history (account_id, profile_id, started_at);

CREATE TABLE user_watchlist (
    account_id uuid        NOT NULL,
    profile_id uuid        NOT NULL,
    media_type text        NOT NULL CHECK (media_type IN ('movie', 'tv')),
    tmdb_id    integer     NOT NULL,
    added_at   timestamptz NOT NULL,
    deleted    boolean     NOT NULL DEFAULT false,
    seq        bigint      NOT NULL,
    PRIMARY KEY (account_id, profile_id, media_type, tmdb_id)
);
CREATE INDEX user_watchlist_account_seq ON user_watchlist (account_id, seq);

CREATE TABLE user_favorites (
    account_id uuid        NOT NULL,
    profile_id uuid        NOT NULL,
    media_type text        NOT NULL CHECK (media_type IN ('movie', 'tv')),
    tmdb_id    integer     NOT NULL,
    added_at   timestamptz NOT NULL,
    deleted    boolean     NOT NULL DEFAULT false,
    seq        bigint      NOT NULL,
    PRIMARY KEY (account_id, profile_id, media_type, tmdb_id)
);
CREATE INDEX user_favorites_account_seq ON user_favorites (account_id, seq);

CREATE TABLE user_ratings (
    account_id uuid        NOT NULL,
    profile_id uuid        NOT NULL,
    media_type text        NOT NULL CHECK (media_type IN ('movie', 'tv')),
    tmdb_id    integer     NOT NULL,
    value      integer     NOT NULL CHECK (value BETWEEN 1 AND 10),
    deleted    boolean     NOT NULL DEFAULT false,
    seq        bigint      NOT NULL,
    PRIMARY KEY (account_id, profile_id, media_type, tmdb_id)
);
CREATE INDEX user_ratings_account_seq ON user_ratings (account_id, seq);

CREATE TABLE user_lists (
    account_id uuid        NOT NULL,
    list_id    uuid        NOT NULL,
    profile_id uuid        NOT NULL,
    name       text        NOT NULL,
    created_at timestamptz NOT NULL,
    deleted    boolean     NOT NULL DEFAULT false,
    seq        bigint      NOT NULL,
    PRIMARY KEY (account_id, list_id)
);
CREATE INDEX user_lists_account_seq ON user_lists (account_id, seq);

CREATE TABLE user_list_items (
    account_id uuid        NOT NULL,
    list_id    uuid        NOT NULL,
    media_type text        NOT NULL CHECK (media_type IN ('movie', 'tv')),
    tmdb_id    integer     NOT NULL,
    added_at   timestamptz NOT NULL,
    deleted    boolean     NOT NULL DEFAULT false,
    seq        bigint      NOT NULL,
    PRIMARY KEY (account_id, list_id, media_type, tmdb_id)
);
CREATE INDEX user_list_items_account_seq ON user_list_items (account_id, seq);

CREATE TABLE user_prefs (
    account_id uuid        NOT NULL,
    profile_id uuid        NOT NULL,
    pref_key   text        NOT NULL,
    value_json jsonb       NOT NULL,
    deleted    boolean     NOT NULL DEFAULT false,
    seq        bigint      NOT NULL,
    PRIMARY KEY (account_id, profile_id, pref_key)
);
CREATE INDEX user_prefs_account_seq ON user_prefs (account_id, seq);

CREATE TABLE torrents (
    account_id         uuid        NOT NULL,
    infohash           text        NOT NULL,
    title              text        NOT NULL,
    size_bytes         bigint      NOT NULL CHECK (size_bytes >= 0),
    category           text,
    metadata_conflict  boolean     NOT NULL DEFAULT false,
    added_at           timestamptz NOT NULL,
    last_used_at       timestamptz,
    deleted            boolean     NOT NULL DEFAULT false,
    seq                bigint      NOT NULL,
    PRIMARY KEY (account_id, infohash)
);
CREATE INDEX torrents_account_seq ON torrents (account_id, seq);

CREATE TABLE torrent_media_links (
    account_id uuid        NOT NULL,
    infohash   text        NOT NULL,
    media_type text        NOT NULL CHECK (media_type IN ('movie', 'tv')),
    tmdb_id    integer     NOT NULL,
    season     integer     NOT NULL DEFAULT 0,
    episode    integer     NOT NULL DEFAULT 0,
    file_index integer     NOT NULL DEFAULT 0 CHECK (file_index >= 0),
    preferred  boolean     NOT NULL DEFAULT false,
    added_at   timestamptz NOT NULL,
    deleted    boolean     NOT NULL DEFAULT false,
    seq        bigint      NOT NULL,
    PRIMARY KEY (account_id, infohash, media_type, tmdb_id, season, episode),
    FOREIGN KEY (account_id, infohash) REFERENCES torrents (account_id, infohash)
);
CREATE INDEX torrent_media_links_account_seq ON torrent_media_links (account_id, seq);
CREATE INDEX torrent_media_links_media ON torrent_media_links (account_id, media_type, tmdb_id);

-- Per-account sync sequence. last_seq: monotonic counter, the ONLY ordering
-- source (rule 1). retained_seq: oldest seq still delivered by pull; the purge
-- job raises it only together with the physical tombstone removal (rules 6/10)
-- - a cursor below it forces full_resync_required -> bootstrap.
CREATE TABLE sync_seq (
    account_id   uuid    PRIMARY KEY,
    last_seq     bigint  NOT NULL DEFAULT 0,
    retained_seq bigint  NOT NULL DEFAULT 0
);

-- opId idempotence (rule 2): a repeated push of the same opId returns the
-- stored applied_seq instead of committing a second revision.
CREATE TABLE sync_ops (
    account_id  uuid        NOT NULL,
    op_id       uuid        NOT NULL,
    applied_seq bigint      NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    PRIMARY KEY (account_id, op_id)
);

CREATE TABLE devices (
    id           uuid        PRIMARY KEY,
    account_id   uuid        NOT NULL,
    name         text        NOT NULL,
    platform     text        NOT NULL,
    last_seen_at timestamptz
);
CREATE INDEX devices_account ON devices (account_id);

CREATE TABLE device_tokens (
    id         uuid        PRIMARY KEY,
    device_id  uuid        NOT NULL REFERENCES devices (id),
    token_hash text        NOT NULL,
    token_enc  bytea,
    status     text        NOT NULL DEFAULT 'active',
    created_at timestamptz NOT NULL DEFAULT now(),
    revoked_at timestamptz
);
CREATE INDEX device_tokens_device ON device_tokens (device_id);

CREATE TABLE device_pairings (
    pairing_id            uuid        PRIMARY KEY,
    user_code            text        NOT NULL,
    device_name          text        NOT NULL,
    platform             text        NOT NULL,
    app_version          text,
    account_id           uuid,
    profile_id           uuid,
    source_url           text,
    status               text        NOT NULL,
    expires_at           timestamptz NOT NULL,
    poll_secret_hash     text        NOT NULL,
    poll_secret_expires_at timestamptz,
    device_token_id      uuid REFERENCES device_tokens (id),
    approved_at          timestamptz,
    created_at           timestamptz NOT NULL DEFAULT now()
);

-- One pending pairing per code; the code is released when the pairing leaves
-- 'pending' and re-enters quarantine (spec pairing rule 1 - quarantine window
-- is enforced by the pairing service, the index only guarantees uniqueness).
CREATE UNIQUE INDEX device_pairings_code
    ON device_pairings (user_code)
    WHERE status = 'pending';