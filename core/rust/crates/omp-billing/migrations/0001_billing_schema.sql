-- 0001_billing_schema.sql — billing payment schema skeleton (TABLES ONLY).
-- Sources: docs/superpowers/specs/2026-12-25-billing-server-design.md §5.2
-- (plans / subscriptions / payment_orders / entitlements / billing_audit)
-- and ADR-037 decision 1 (billing_* tables in pgrust).
-- ADR-009 GATE: NO payment-provider code or endpoints exist yet (the
-- jurisdiction + legal preconditions are not passed); this file creates the
-- tables ONLY, as a skeleton for the future billing domain.
-- pgrust v0.4-beta note (ADR-034): DELETE ... USING and UPDATE ... FROM
-- (CTE) shapes are refused — this file is pure DDL and uses neither.

CREATE TABLE IF NOT EXISTS billing_plans (
    id            text        PRIMARY KEY,
    name          text        NOT NULL,
    plan_interval text        NOT NULL CHECK (plan_interval IN ('monthly', 'yearly')),
    -- Prices are NOT set yet (billing spec §7 builder-check Q4-a: one
    -- tariff "OMP Cloud", monthly + yearly; prices filled in the DB later):
    -- both columns stay NULL until the owner sets them.
    price_cents   bigint,
    currency      text,
    active        boolean     NOT NULL DEFAULT true,
    created_at    timestamptz NOT NULL DEFAULT now(),
    updated_at    timestamptz NOT NULL DEFAULT now()
);

CREATE TABLE IF NOT EXISTS billing_subscriptions (
    id                   text        PRIMARY KEY,
    account_id           text        NOT NULL,
    plan_id              text        NOT NULL REFERENCES billing_plans (id),
    status               text        NOT NULL CHECK (status IN ('active', 'past_due', 'canceled', 'expired')),
    current_period_start timestamptz,
    current_period_end   timestamptz,
    created_at           timestamptz NOT NULL DEFAULT now(),
    updated_at           timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX billing_subscriptions_account ON billing_subscriptions (account_id);

CREATE TABLE IF NOT EXISTS billing_payment_orders (
    id                text        PRIMARY KEY,
    account_id        text        NOT NULL,
    plan_id           text        NOT NULL REFERENCES billing_plans (id),
    provider_order_id text,
    amount_cents      bigint      NOT NULL,
    currency          text        NOT NULL,
    status            text        NOT NULL CHECK (status IN ('pending', 'paid', 'failed', 'canceled', 'expired')),
    -- Idempotency: provider callbacks are idempotent by order id
    -- (billing spec §5.3); the key is unique per order creation attempt.
    idempotency_key   text        NOT NULL UNIQUE,
    created_at        timestamptz NOT NULL DEFAULT now(),
    updated_at        timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX billing_payment_orders_account ON billing_payment_orders (account_id);

CREATE TABLE IF NOT EXISTS billing_entitlements (
    account_id      text        PRIMARY KEY,
    subscription_id text        NOT NULL REFERENCES billing_subscriptions (id),
    granted_at      timestamptz NOT NULL DEFAULT now(),
    expires_at      timestamptz,
    updated_at      timestamptz NOT NULL DEFAULT now()
);

-- Append-only audit (precedent backend/migrations/0003_deletion_audit.sql).
-- PRIVACY RULE (0003/0010 precedent, billing spec §5.2): rows carry HASHES
-- only — never plaintext personal data (email_hash, never the email).
CREATE TABLE IF NOT EXISTS billing_audit (
    id         bigint      GENERATED ALWAYS AS IDENTITY PRIMARY KEY,
    account_id text,
    action     text        NOT NULL,
    email_hash text,
    at         timestamptz NOT NULL DEFAULT now()
);
CREATE INDEX billing_audit_account ON billing_audit (account_id);