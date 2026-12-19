# StrataBridge

Zero-downtime core banking modernization reference platform: a Strangler Fig edge router, CDC pipeline,
anti-corruption layer and migration control plane, built in four phases.

| Phase | Scope | Status |
| :-- | :-- | :-- |
| 1 | Infra (Postgres x2, Redis, Redpanda, Debezium) + `legacy-core` | **done** |
| 2 | `modern-ledger` + `acl-service` | pending |
| 3 | `strangler-router` | pending |
| 4 | `reconciler-worker` + `control-plane-ui` | pending |

## Phase 1: quick start

```bash
docker compose up --build        # first run builds legacy-core and pulls images (~2-3 min)
```

`connector-init` registers the Debezium connector once Kafka Connect is healthy, then exits (code 0 is expected).

| Service | Host port | Notes |
| :-- | :-- | :-- |
| legacy-core | 8081 | simulated mainframe API, 150-300ms latency per call |
| legacy-db | 5440 | `legacy/legacy`, db `legacy_db`, `wal_level=logical` |
| modern-db | 5441 | `modern/modern`, db `modern_db` (used from Phase 2) |
| redis | 6390 | router config store (Phase 3) |
| redpanda | 19092 | Kafka API from the host (`redpanda:9092` inside compose) |
| debezium-connect | 8083 | REST API |

Host ports are deliberately off the defaults (5432/5433/6379) so StrataBridge coexists with other local stacks.

### Legacy API

```bash
# inquiry
curl localhost:8081/legacy/acct/ACCT0000001

# deposit | withdrawal | transfer (TXN_ID must be unique; AMT_CTS is positive integer cents)
curl -X POST localhost:8081/legacy/txn -H 'content-type: application/json' \
  -d '{"TXN_ID":"T-1","TXN_TYP":"DEP","ACCT_ID":"ACCT0000001","AMT_CTS":5000}'
curl -X POST localhost:8081/legacy/txn -H 'content-type: application/json' \
  -d '{"TXN_ID":"T-2","TXN_TYP":"XFR","ACCT_ID":"ACCT0000001","TO_ACCT_ID":"ACCT0000005","AMT_CTS":12345}'
```

Responses use mainframe-style codes in `RSP_CD`: `00` ok, `09` duplicate TXN_ID, `12` same-account transfer,
`14` account not found, `30` format error, `51` insufficient funds (balance + overdraft limit), `62` customer not
Active (`STAT_CD` `I` or `F`), `96` system error. Every write sets `LST_UPDT_SRC='LEG'`.

Seed data: `ACCT0000001..6` belong to Active customers; `ACCT0000007` (Inactive) and `ACCT0000008` (Frozen) reject all transactions.

### Verify CDC

```bash
curl -s localhost:8083/connectors/legacy-postgres-connector/status
docker exec sb-redpanda rpk topic consume legacy.public.acct_ldgr -o end   # then post a txn in another terminal
```

Each `UPDATE` event carries the full `before` and `after` row (`REPLICA IDENTITY FULL`). Topics:
`legacy.public.acct_ldgr`, `legacy.public.cust_mstr`.

To re-register the connector by hand: `./infra/debezium/register-connector.sh`. To reset everything: `docker compose down -v`.

## Layout

```
docker-compose.yml
infra/legacy-db/init.sql           schema, seed data, debezium role, publication
infra/debezium/                    connector JSON + idempotent register script
services/legacy-core/              Node.js/TypeScript + Fastify simulated monolith
```
