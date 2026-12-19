# StrataBridge

Zero-downtime core banking modernization reference platform: a Strangler Fig edge router, CDC pipeline,
anti-corruption layer and migration control plane, built in four phases.

| Phase | Scope | Status |
| :-- | :-- | :-- |
| 1 | Infra (Postgres x2, Redis, Redpanda, Debezium) + `legacy-core` | **done** |
| 2 | `modern-ledger` + `acl-service` | **done** |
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
| modern-ledger | 8082 | Java 21 / Spring Boot, `/api/v1/*` public, `/internal/v1/events` ACL-only |
| acl-service | 8084 | actuator only (`/actuator/metrics/acl.events.*`) |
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

## Phase 2: modern-ledger + ACL

```
legacy-db --WAL--> Debezium --> Redpanda --> acl-service --CloudEvents/HTTP--> modern-ledger --> modern-db
                                                 |  \--> legacy.dlq                  \--outbox--> modern.integration-events
                                                 \--> Redis (dedup cache)
```

```bash
docker compose up --build        # first build downloads Maven deps (~5 min), then cached
./scripts/phase2-smoke.sh        # 19 end-to-end checks
curl localhost:8082/api/v1/accounts/ACCT0000001
curl -X POST localhost:8082/api/v1/transfers -H 'Idempotency-Key: demo-1' -H 'content-type: application/json' \
  -d '{"fromAccountId":"ACCT0000001","toAccountId":"ACCT0000005","amountCents":1000}'
```

**ACL translation** (all legacy knowledge lives in `LegacyTranslator`): `STAT_CD` A/I/F -> ACTIVE/INACTIVE/FROZEN,
Julian `2026352` -> `2026-12-18T00:00:00Z`, balance updates -> `account.credited.v1` / `account.debited.v1` (delta),
snapshot rows -> `account.opened.v1`, customers -> `customer.synced.v1`. Customer status is joined at read time,
so customer and account events may arrive in any order.

**Safety nets:** rows with `LST_UPDT_SRC='MOD'` are dropped (no echo loop, counted in `acl.events.dropped`); duplicates are
suppressed twice (Redis cache in the ACL, unique CloudEvent id in `ledger_entry.event_id`; Redis down = fail open);
untranslatable or permanently rejected records go to `legacy.dlq` after 0 retries, transient failures after 3.

**modern-ledger:** append-only `ledger_entry` (DB trigger blocks UPDATE/DELETE), optimistic locking via `account.version`
with automatic retry, `Idempotency-Key` replay (201 first, 200 + `Idempotent-Replayed: true` after; same key with a
different body -> 422). Native transfers write an outbox row in the same transaction; a relay publishes it to
`modern.integration-events`.

**Not in Phase 2:** nothing consumes `modern.integration-events` yet, so modern writes are not applied back to the legacy
DB (and `legacy-core` never writes `MOD`). That reverse-sync consumer belongs with the canary routing in Phase 3; the
loop guard is exercised in the smoke test by writing `MOD` straight into `legacy-db`.

## Layout

```
docker-compose.yml
infra/legacy-db/init.sql           schema, seed data, debezium role, publication
infra/debezium/                    connector JSON + idempotent register script
services/legacy-core/              Node.js/TypeScript + Fastify simulated monolith
services/modern-ledger/            Java 21 / Spring Boot, Flyway, JdbcClient
services/acl-service/              Java 21 / Spring Boot Kafka consumer, translator + unit tests
scripts/phase2-smoke.sh            end-to-end verification
```
