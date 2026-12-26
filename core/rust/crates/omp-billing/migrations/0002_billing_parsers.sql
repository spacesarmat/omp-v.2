-- 0002_billing_parsers.sql — parser registry (design 2026-12-26 §5.2).
-- Runtime registry for Ulov + Jackett parsers (owner decision 2026-12-26:
-- variant 1 "registry + status"). Seeding is RUNTIME logic from env
-- (senior decision Q3), not static SQL in this file.
-- NO api_key column — senior decision Q2 (builder-check): the source of
-- truth for the Jackett apikey stays in .env (JACKETT_API_KEY) and nginx
-- injects ?apikey= from its own env; the registry stores metadata + status
-- only, never secrets.

CREATE TABLE IF NOT EXISTS billing_parsers (
    id                text        PRIMARY KEY,
    kind              text        NOT NULL CHECK (kind IN ('ulov', 'jackett')),
    name              text        NOT NULL,
    internal_base_url text        NOT NULL,
    public_base_url   text        NOT NULL,
    enabled           boolean     NOT NULL DEFAULT true,
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now()
);