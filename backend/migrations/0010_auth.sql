-- 0010_auth.sql — accounts + passwordless email login schema (ADR-005 MVP).
-- Sources: design docs/superpowers/specs/2026-12-21-adr005-auth-mvp-design.md
-- §2 (owner-approved 2026-12-21).
-- Numbering note: the design doc originally named this migration
-- 0004_auth.sql, but 0004-0009 landed on main BEFORE the ADR-005 branch
-- was cut (verified 2026-12-21), so the next free number is 0010; the
-- design doc and plan were corrected accordingly.
-- Conventions: secrets are stored as SHA-256 hex only (token_hash /
-- poll_secret_hash pattern, 0002); audit rows carry the email HASH, never
-- plaintext (privacy rule, 0003 deletion_audit); email is normalized
-- (trim + lowercase) by the service layer before it reaches the database.

CREATE TABLE accounts (
    id         uuid        PRIMARY KEY,
    email      text        UNIQUE,          -- normalized email; NULL allowed
    created_at timestamptz NOT NULL DEFAULT now()
);
-- email NULL is legal and repeats (Postgres UNIQUE admits multiple NULLs):
-- a telegram-only account can arrive in a later task WITHOUT a schema change
-- (design §1: the schema is forward-compatible for email+telegram; the MVP
-- implements email only, telegram is a follow-up task).

CREATE TABLE email_login_codes (
    id          uuid        PRIMARY KEY,
    email       text        NOT NULL,       -- normalized email
    code_hash   text        NOT NULL,       -- SHA-256 hex (device_tokens pattern)
    attempts    int         NOT NULL DEFAULT 0,
    expires_at  timestamptz NOT NULL,
    created_at  timestamptz NOT NULL DEFAULT now(),
    consumed_at timestamptz
);
CREATE INDEX email_login_codes_email ON email_login_codes (email);
-- One active code per email: requesting a new code deactivates the previous
-- one (consumed_at = now()), mirroring the pairing quarantine rule (0002,
-- device_pairings_code comment). The code service enforces the invariant;
-- the index serves the per-email lookup of the active code.
-- DATABASE BACKSTOP (PR #65 review): a PARTIAL unique index makes the
-- invariant schema-enforced - at most ONE unconsumed row per email. The code
-- service serializes replacement per email (advisory xact lock inside the
-- requestCode transaction), so the constraint never fires in normal
-- operation; it turns a future logic bug into a loud 23505 instead of two
-- simultaneously usable codes. Expired-but-unconsumed rows are deactivated
-- by the same UPDATE before the new INSERT, so they cannot block it.
CREATE UNIQUE INDEX email_login_codes_one_active
    ON email_login_codes (email) WHERE consumed_at IS NULL;

CREATE TABLE sessions (
    token_hash   text        PRIMARY KEY,    -- SHA-256 hex of 32 CSPRNG bytes
    account_id   uuid        NOT NULL REFERENCES accounts (id),
    device_id    text,                       -- NULL = user session, else device session
    created_at   timestamptz NOT NULL DEFAULT now(),
    last_seen_at timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX sessions_account ON sessions (account_id);
-- Sliding 30-day TTL: lifetime = last_seen_at + 30d, evaluated at Lookup;
-- renewal = updating last_seen_at (write-coalesced, design §5). No explicit
-- expires_at column: expiry is lazy (Lookup deletes) + a janitor sweep.
-- device_id is nullable: user sessions and device sessions share this table.

CREATE TABLE auth_audit (
    id         uuid        PRIMARY KEY,
    event      text        NOT NULL,  -- code_requested|code_verified|login|logout|rate_limited|code_rejected
    email_hash text,                  -- SHA-256 of the normalized email (data minimization)
    account_id uuid,
    ip         text,
    created_at timestamptz NOT NULL DEFAULT now()
);
-- Append-only audit of sensitive auth operations (Security Principles:
-- rate limits + audit of sensitive operations). PRIVACY RULE (0003
-- precedent): email is stored as a hash only, never in plaintext. No FK on
-- account_id: the audit log is append-only and outlives account deletion
-- (deletion_audit carries account_id the same way, without an FK).