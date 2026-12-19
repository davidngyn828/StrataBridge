# StrataBridge

Zero-downtime core banking modernization reference platform: a Strangler Fig edge router, CDC pipeline,
anti-corruption layer and migration control plane, built in four phases.

| Phase | Scope | Status |
| :-- | :-- | :-- |
| 1 | Infra (Postgres x2, Redis, Redpanda, Debezium) + `legacy-core` | **done** |
| 2 | `modern-ledger` + `acl-service` | **done** |
| 3 | `strangler-router` + reverse sync | **done** |
| 4 | `reconciler-worker` + `control-plane-ui` | **done** |
| + | AWS CDK reference deployment (`infra/aws-cdk`) | **done**, synth/tests only, never deployed |

## Phase 1: quick start

```bash
docker compose up --build        # first run builds legacy-core and pulls images (~2-3 min)
```

`connector-init` registers the Debezium connector once Kafka Connect is healthy, then exits (code 0 is expected).

| Service | Host port | Notes |
| :-- | :-- | :-- |
| control-plane-ui | 3000 | **open this**: dashboard |
| reconciler-worker | 8085 | parity, CDC probe, load generator (the UI proxies it) |
| strangler-router | 8080 | **the edge**: `/api/v1/*` for clients, `/admin/*` for the control plane |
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
./scripts/phase2-smoke.sh        # 22 end-to-end checks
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

Reverse sync (modern -> legacy) arrived in Phase 3, see below.

## Phase 3: strangler-router

Clients talk only to the router (`localhost:8080`). It exposes one clean edge API and adapts it to either backend, so
responses have the same shape whichever system served them (`X-Routed-To` says which).

```bash
./scripts/phase3-smoke.sh        # 30 checks; stops/restarts modern-ledger to prove the breaker
# switch modes live, no restart (config lives in Redis):
curl -X PUT localhost:8080/admin/config -H 'content-type: application/json' -d '{"mode":"SHADOW_MODE"}'
curl -X PUT localhost:8080/admin/config/transfers -H 'content-type: application/json' -d '{"mode":"CANARY_SPLIT","canaryPercent":10}'
curl localhost:8080/admin/stats ; curl 'localhost:8080/admin/diffs?mismatchesOnly=true'
```

| Mode | Behaviour |
| :-- | :-- |
| `LEGACY_ONLY` | everything to legacy-core (default) |
| `SHADOW_MODE` | client gets legacy's answer; modern evaluates the same call **in parallel** and the comparison is stored. Writes use modern's `?dryRun=true`, which validates and computes balances but persists nothing, so shadowing can never double-apply a transfer |
| `CANARY_SPLIT` | `sha1(accountId) % 100 < canaryPercent` goes to modern. Deterministic: an account never flaps, and raising the % only ever moves accounts toward modern |
| `MODERN_ONLY` | everything to modern |

Modes are per capability (`accounts` reads, `transfers` writes). `PUT /admin/config` sets both.

**Circuit breaker.** Calls that serve live traffic from modern feed a 60s sliding window. Above 1% errors (connect, timeout, 5xx; never
business 4xx) or p99 above 2s, with at least 20 samples, every capability snaps to `LEGACY_ONLY` (reason recorded in
`/admin/config`). Limits are env-tunable (`BREAKER_*`). An operator choosing a non-legacy mode again resets it.

**Failure policy.** Reads fall back to legacy on any modern failure. Writes fall back only when modern provably never ran them
(connection refused / 503). A timeout is ambiguous, so the client gets a 5xx and the key is pinned to modern: a retry goes to
modern, which dedupes, even if the mode has changed since. This keeps "no double debit" ahead of "no failed request".

**Idempotency** is enforced at the edge in Redis (`Idempotency-Key` required): completed keys replay, concurrent duplicates get 409,
same key with a different body gets 422, and a key survives mode changes (a transfer first served by modern and retried after a
switch to legacy replays; it does not run again). Business rejections are not stored. If Redis is down, writes are refused with
503 instead of risking a double debit.

**Diff severities.** Behavioural disagreement (outcome, error code, status, overdraft limit, parties, amount) is a `mismatch`.
Balance skew is `info` (`balanceDrift` counter) because it is usually CDC lag; the Phase 4 reconciler is the judge of real drift.

**Reverse sync.** `modern-ledger` outbox -> `modern.integration-events` -> `acl-service` -> `legacy-core` `POST /legacy/sync`, which
applies the delta, tags the row `LST_UPDT_SRC='MOD'` and journals `(txn, account)` so redelivery is a no-op. The forward path drops
`MOD` rows, so nothing echoes. Verified: after a canary transfer legacy and modern balances match and modern is not double-applied.

**Known limits.** Breaker state and counters are per router instance (run one, or move them to Redis before scaling out).
Canary routing is keyed by the *source* account; the destination account is updated in legacy by reverse sync a moment later, so a
legacy-routed read of it can briefly lag. The router duplicates a little legacy knowledge (status codes, response codes) in its
adapter to present one edge API; the ACL remains the only place that translates the data stream.

## Phase 4: reconciler-worker + control-plane-ui

Open **http://localhost:3000**. One screen: cutover controls, data parity, load simulator, CDC pipeline health, shadow diff
inspector, and an event log of every cutover and automatic rollback.

```bash
./scripts/phase4-smoke.sh        # 26 checks through the UI's own proxy
```

**Cutover.** Stage a step (Legacy only, Shadow, Canary with a 0-100% slider, Modern only), choose both capabilities or one, and
press *Apply cutover* (Modern only asks for confirmation). Staging never changes traffic; only Apply does. A tripped breaker shows
a banner with the reason.

**Parity** (`reconciler-worker`) reads both databases directly every 5s, compares balance and overdraft limit per account, then
re-reads any mismatching account after a 1.5s settle window so propagation in flight is not reported. The score is strict
(every mismatch counts, and it never rounds up to 100.00 unless it is exactly 100). Mismatches are `pending` until they have
persisted 15s **and the sync pipeline is idle**; only then do they become confirmed drift. While CDC or reverse-sync messages are
queued, a difference is propagation, however old. The reconciler also checks double-entry integrity (each modern balance must equal
the sum of its ledger entries). It never writes; fixing drift is an operator decision.

**Load simulator.** Transfers and reads go through the router; deposits and withdrawals go straight to legacy-core (channels that
bypass the edge during a migration), so forward CDC, reverse sync and shadowing are all exercised together. "Failed" means an
infrastructure error; business rejections (insufficient funds) are counted separately as "rejected".

**What the stress test showed** (80 req/s for 30s while ramping Shadow, 25%, 75%, Modern only; 2,384 requests): 0 failed
transactions, no deadlocks, and exactly 100.00% parity with zero net delta once the pipeline drained (~27s).

- *Reverse sync is rate-limited by the legacy core.* Each modern transfer needs two `/legacy/sync` calls at the simulated 150-300ms,
  so write-back runs at roughly 6-10 transfers/s per consumer thread. Sustained modern write rates above that build a backlog (169
  messages in the test). Nothing is lost, and the UI shows it as `modern.integration-events` lag. Real deployments would batch
  this feed or raise partitions/consumers.
- *Shadow `$outcome` mismatches can occur near funds boundaries.* If legacy-channel deposits/withdrawals are still propagating, the
  two systems can briefly disagree about "insufficient funds" on an account near its overdraft limit. These are real disagreements
  at that instant, so they stay mismatches; a persistent pattern on healthy accounts is the thing to investigate.

**Bug found by this phase's load test (fixed in modern-ledger):** concurrent opposite-direction transfers (A to B and B to A)
deadlocked, because each updated its source row first. Accounts are now always updated in id order, and a deadlock victim is
retried like a version conflict. `phase2-smoke.sh` has a regression check for it.

## AWS deployment

`infra/aws-cdk/` maps this stack onto AWS (MSK, RDS, Aurora Serverless v2, ElastiCache, ECS Fargate, API Gateway). It is verified by
`cdk synth` and template tests only; it has not been deployed. Runbook, options and known limits: [infra/aws-cdk/README.md](infra/aws-cdk/README.md).
The services accept discrete `DB_HOST/DB_PORT/...` settings (plus `DB_SSL`, `KAFKA_SSL`) in addition to the URLs compose uses.

## Layout

```
docker-compose.yml
infra/legacy-db/init.sql           schema, seed data, debezium role, publication
infra/debezium/                    connector JSON + idempotent register script
services/legacy-core/              Node.js/TypeScript + Fastify simulated monolith
services/reconciler-worker/       Node.js/TypeScript parity checker, CDC probe, load generator (npm test)
apps/control-plane-ui/             Next.js 15 (App Router) + Tailwind dashboard; server-side proxy to router/worker
services/strangler-router/        Node.js/TypeScript + Fastify + ioredis edge router (unit tests: npm test)
services/modern-ledger/            Java 21 / Spring Boot, Flyway, JdbcClient
services/acl-service/              Java 21 / Spring Boot Kafka consumer, translator + unit tests
scripts/phase2-smoke.sh            end-to-end verification (22 checks)
scripts/phase3-smoke.sh            router verification (30 checks)
scripts/phase4-smoke.sh            reconciler / load / UI verification (26 checks)
scripts/aws-bootstrap.sh           runs the one-off ECS bootstrap tasks after a CDK deploy
infra/aws-cdk/                     TypeScript CDK: Network, Data, Platform, Edge stacks (see its README)
```
