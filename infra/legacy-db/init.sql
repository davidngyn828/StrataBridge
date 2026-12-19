-- StrataBridge legacy_db: simulated mainframe-style core banking schema.
-- Unquoted identifiers fold to lower case in Postgres, so the Debezium topic
-- for ACCT_LDGR is `legacy.public.acct_ldgr`.

-- ---------------------------------------------------------------- customers
CREATE TABLE CUST_MSTR (
    CUST_NO     CHAR(10)    PRIMARY KEY,
    CUST_NM     VARCHAR(40) NOT NULL,
    STAT_CD     CHAR(1)     NOT NULL CHECK (STAT_CD IN ('A', 'I', 'F')),  -- Active / Inactive / Frozen
    CRT_DT_JUL  CHAR(7)     NOT NULL CHECK (CRT_DT_JUL ~ '^[0-9]{4}[0-9]{3}$')  -- Julian YYYYDDD
);

-- ----------------------------------------------------------------- accounts
CREATE TABLE ACCT_LDGR (
    ACCT_ID      VARCHAR(12) PRIMARY KEY,
    CUST_NO      CHAR(10)    NOT NULL REFERENCES CUST_MSTR (CUST_NO),
    BAL_AMT_CTS  BIGINT      NOT NULL,               -- signed cents
    OD_LMT_CTS   BIGINT      NOT NULL DEFAULT 0 CHECK (OD_LMT_CTS >= 0),
    LST_UPDT_SRC CHAR(3)     NOT NULL DEFAULT 'LEG' CHECK (LST_UPDT_SRC IN ('LEG', 'MOD')),
    LST_TXN_ID   VARCHAR(36),
    LST_UPDT_TS  TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX ACCT_LDGR_CUST_IX ON ACCT_LDGR (CUST_NO);

-- Without FULL, Debezium's "before" image would only carry the primary key.
-- CDC consumers (the ACL) need the whole previous row to compute deltas.
ALTER TABLE ACCT_LDGR REPLICA IDENTITY FULL;
ALTER TABLE CUST_MSTR REPLICA IDENTITY FULL;

-- Legacy-side transaction journal (duplicate-TXN_ID rejection). Not published to CDC.
CREATE TABLE TXN_JRNL (
    TXN_ID      VARCHAR(36) PRIMARY KEY,
    TXN_TYP     CHAR(3)     NOT NULL CHECK (TXN_TYP IN ('DEP', 'WDR', 'XFR')),
    ACCT_ID     VARCHAR(12) NOT NULL,
    TO_ACCT_ID  VARCHAR(12),
    AMT_CTS     BIGINT      NOT NULL CHECK (AMT_CTS > 0),
    POST_TS     TIMESTAMPTZ NOT NULL DEFAULT now()
);

-- Journal of modern-originated balance adjustments applied by the reverse-sync interface.
-- One row per (transfer, account); the PK makes redelivery harmless. Not published to CDC.
CREATE TABLE REV_SYNC_JRNL (
    TXN_ID      VARCHAR(36) NOT NULL,
    ACCT_ID     VARCHAR(12) NOT NULL,
    DELTA_CTS   BIGINT      NOT NULL,
    POST_TS     TIMESTAMPTZ NOT NULL DEFAULT now(),
    PRIMARY KEY (TXN_ID, ACCT_ID)
);

-- --------------------------------------------------------------------- seed
-- Julian dates: 2019-03-15 = 2019074, 2021-11-02 = 2021306, 2023-07-04 = 2023185,
--               2024-01-20 = 2024020, 2025-12-18 = 2025352
INSERT INTO CUST_MSTR (CUST_NO, CUST_NM, STAT_CD, CRT_DT_JUL) VALUES
    ('C000000001', 'ADA LOVELACE',    'A', '2019074'),
    ('C000000002', 'GRACE HOPPER',    'A', '2021306'),
    ('C000000003', 'ALAN TURING',     'A', '2023185'),
    ('C000000004', 'EDSGER DIJKSTRA', 'I', '2024020'),
    ('C000000005', 'MARGARET HAMILTON','F', '2025352');

INSERT INTO ACCT_LDGR (ACCT_ID, CUST_NO, BAL_AMT_CTS, OD_LMT_CTS, LST_UPDT_SRC, LST_TXN_ID) VALUES
    ('ACCT0000001', 'C000000001',  1250000,       0, 'LEG', 'SEED-0001'),   --  $12,500.00
    ('ACCT0000002', 'C000000001',   450075,  100000, 'LEG', 'SEED-0002'),   --   $4,500.75, $1,000 overdraft
    ('ACCT0000003', 'C000000002',  9900000,       0, 'LEG', 'SEED-0003'),   -- $99,000.00
    ('ACCT0000004', 'C000000002',        0,   50000, 'LEG', 'SEED-0004'),   --       $0.00,   $500 overdraft
    ('ACCT0000005', 'C000000003',   150025,       0, 'LEG', 'SEED-0005'),   --   $1,500.25
    ('ACCT0000006', 'C000000003',  -20000,   100000, 'LEG', 'SEED-0006'),   --    -$200.00 (inside overdraft)
    ('ACCT0000007', 'C000000004',   500000,       0, 'LEG', 'SEED-0007'),   -- inactive customer
    ('ACCT0000008', 'C000000005',  2500000,       0, 'LEG', 'SEED-0008');   -- frozen customer

-- ---------------------------------------------------------------------- CDC
-- Dedicated replication role for Debezium (least privilege vs. the app user).
CREATE ROLE debezium WITH LOGIN REPLICATION PASSWORD 'debezium';
GRANT CONNECT ON DATABASE legacy_db TO debezium;
GRANT USAGE ON SCHEMA public TO debezium;
GRANT SELECT ON CUST_MSTR, ACCT_LDGR TO debezium;

-- Publication is created here (as superuser) so the connector can run with
-- publication.autocreate.mode=disabled and does not need table ownership.
CREATE PUBLICATION stratabridge_pub FOR TABLE CUST_MSTR, ACCT_LDGR;
