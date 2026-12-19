-- modern-ledger: clean domain model. English names, ISO timestamps, no legacy encodings.

-- Customers are synced from the legacy core by the ACL. Status lives here (not on the
-- account) and is joined at read time, so customer/account events may arrive in any order.
CREATE TABLE customer (
    id          VARCHAR(10) PRIMARY KEY,
    name        VARCHAR(40) NOT NULL,
    status      VARCHAR(10) NOT NULL CHECK (status IN ('ACTIVE', 'INACTIVE', 'FROZEN')),
    created_at  TIMESTAMPTZ NOT NULL,
    updated_at  TIMESTAMPTZ NOT NULL DEFAULT now()
);

CREATE TABLE account (
    id                    VARCHAR(12) PRIMARY KEY,
    customer_id           VARCHAR(10) NOT NULL,
    balance_cents         BIGINT      NOT NULL,
    overdraft_limit_cents BIGINT      NOT NULL DEFAULT 0 CHECK (overdraft_limit_cents >= 0),
    closed                BOOLEAN     NOT NULL DEFAULT FALSE,
    version               BIGINT      NOT NULL DEFAULT 0,   -- optimistic lock
    created_at            TIMESTAMPTZ NOT NULL DEFAULT now(),
    updated_at            TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX account_customer_ix ON account (customer_id);

-- Immutable, append-only journal. One row per side of a movement.
CREATE TABLE ledger_entry (
    id                      UUID        PRIMARY KEY,
    event_id                VARCHAR(96) NOT NULL UNIQUE,    -- dedupe key (CloudEvent id / transfer side)
    account_id              VARCHAR(12) NOT NULL REFERENCES account (id),
    txn_id                  VARCHAR(64) NOT NULL,           -- transfer id, or legacy TXN_ID
    direction               VARCHAR(6)  NOT NULL CHECK (direction IN ('DEBIT', 'CREDIT')),
    amount_cents            BIGINT      NOT NULL CHECK (amount_cents > 0),
    balance_after_cents     BIGINT      NOT NULL,
    source                  VARCHAR(6)  NOT NULL CHECK (source IN ('LEGACY', 'MODERN')),
    counterparty_account_id VARCHAR(12),
    created_at              TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ledger_entry_account_ix ON ledger_entry (account_id, created_at);
CREATE INDEX ledger_entry_txn_ix ON ledger_entry (txn_id);

CREATE FUNCTION forbid_ledger_mutation() RETURNS trigger AS $$
BEGIN
    RAISE EXCEPTION 'ledger_entry is append-only';
END;
$$ LANGUAGE plpgsql;

CREATE TRIGGER ledger_entry_append_only
    BEFORE UPDATE OR DELETE ON ledger_entry
    FOR EACH ROW EXECUTE FUNCTION forbid_ledger_mutation();

CREATE TABLE idempotency_key (
    key              VARCHAR(128) PRIMARY KEY,
    request_hash     CHAR(64)     NOT NULL,
    response_status  INT          NOT NULL,
    response_body    TEXT         NOT NULL,
    created_at       TIMESTAMPTZ  NOT NULL DEFAULT now()
);

-- Transactional outbox: integration events for reverse sync to the legacy core.
CREATE TABLE outbox_event (
    id            UUID        PRIMARY KEY,
    aggregate_id  VARCHAR(64) NOT NULL,
    type          VARCHAR(96) NOT NULL,
    payload       JSONB       NOT NULL,
    created_at    TIMESTAMPTZ NOT NULL DEFAULT now(),
    published_at  TIMESTAMPTZ
);
CREATE INDEX outbox_unpublished_ix ON outbox_event (created_at) WHERE published_at IS NULL;
