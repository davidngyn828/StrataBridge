# StrataBridge on AWS (CDK, TypeScript)

Reference deployment of the local stack. **Nothing here has been deployed by the authors**: it is verified by `cdk synth`
and 26 template assertions (`npm test`), not by a live AWS run. Read the "Limits" section and run `cdk diff` before deploying.

## Stacks

| Stack | Contents |
| :-- | :-- |
| `StrataBridge-<stage>-Network` | VPC (public / private-egress / isolated), S3 endpoint, REJECT flow logs, **all** security groups |
| `...-Data` | Legacy RDS Postgres 16 (logical replication), Aurora Serverless v2 (modern ledger), ElastiCache Redis, MSK, secrets |
| `...-Platform` | ECS Fargate cluster + 6-7 services, Debezium Connect, internal ALB (router), UI ALB, two one-off bootstrap task defs |
| `...-Edge` | API Gateway HTTP API, VPC link, SNS alarm topic + 3 alarms |

Local component to AWS mapping: Redpanda to MSK; legacy-db to RDS; modern-db to Aurora Serverless v2; redis to ElastiCache;
every service to Fargate (x86_64 images built from this repo); Debezium to the same image on Fargate; edge to API Gateway.

## Prerequisites

Node 20+, Docker (images are built locally, `linux/amd64`, so Apple-silicon works but is slow), AWS credentials, and a one-time
`npx cdk bootstrap aws://<account>/<region>`.

```bash
cd infra/aws-cdk && npm ci
npm test            # 26 assertions, no AWS calls
npx cdk synth       # needs credentials only to look up AZs
```

Always pass an explicit account/region (`CDK_DEFAULT_ACCOUNT/REGION`, i.e. a configured profile). A prod stack needs 3 AZs, and
an environment-agnostic synth only sees 2, so it is refused with an actionable error rather than producing an invalid MSK cluster.

## Context options (`-c key=value`)

| Key | Default | Meaning |
| :-- | :-- | :-- |
| `stage` | `dev` | `dev` (small, single NAT, 2 brokers) or `prod` (3 AZ, HA, deletion protection, retained data) |
| `prefix` | `StrataBridge` | Stack name prefix |
| `edgeAuth` | `iam` | `iam` (SigV4), `jwt` (needs `jwtIssuer`, `jwtAudience`), or `none` (**dev only**, refused for prod) |
| `publicControlPlane` | `false` | UI ALB internet-facing. Requires `controlPlaneCidrs` (comma list, no `0.0.0.0/0`) and `controlPlaneCertificateArn` |
| `externalLegacyDbSecretArn` + `externalLegacyApiUrl` | unset | Point at a real legacy DB/API instead of the simulator (give both) |
| `alarmEmail` | unset | Subscribes this address to the alarm topic |

## Deploy order

Services start before the legacy schema exists, so deploy in two steps and run the bootstrap tasks in between.

```bash
npx cdk deploy StrataBridge-dev-Network StrataBridge-dev-Data     # databases take 15-30 min (MSK, RDS)
npx cdk deploy --all                                                # platform + edge; services may restart until bootstrap runs
../../scripts/aws-bootstrap.sh dev                                  # legacy-db-init (simulated legacy only), then register-connector
```

`aws-bootstrap.sh` is idempotent: init skips if `acct_ldgr` exists and connector registration treats HTTP 409 as success.
Afterwards open the `ControlPlaneUrl` output (VPC-internal by default: use VPN or SSM port-forwarding). The router admin token is in
the secret named by the `AdminTokenSecretArn` output.

## Deliberate deviations from the original AWS mapping

- **Debezium runs on Fargate, not MSK Connect.** The reconciler probes the Connect REST API and the image is the one already tested locally.
- **No AppConfig**: the router keeps its live config in Redis, as locally.
- **No S3/CloudFront for the UI**: the Next.js app has server-side proxy routes, so it runs on Fargate behind an ALB.
- **No WAF** on the edge: HTTP APIs do not support it. Move to a REST API or CloudFront if you need it.
- Only `GET /api/v1/accounts/{id}` and `POST /api/v1/transfers` are published. `/admin/*` is never routed.

## Limits and hardening you should do before real traffic

- DB connections use TLS but **certificates are not verified** (`rejectUnauthorized:false`); add the RDS CA bundle to the images.
- MSK uses TLS with **unauthenticated clients**, restricted by security group. Move to IAM/SASL for production.
- One shared app security group for all services. Split per service for least privilege.
- Traffic between API Gateway, the ALB and the router is plain HTTP inside the VPC.
- The circuit breaker is per router instance; with more than one router task, trip decisions are not shared.
- `legacy-db-init` rewrites one line of `init.sql` (the `REPLICATION` role attribute is not allowed on RDS; it uses `rds_replication`).
  The script fails loudly if that line changes. It was tested against a local Postgres with an `rds_replication` role, not against RDS.
- Throttling defaults: 50 rps (dev) / 500 rps (prod) at the edge.

## Cost and teardown

Dev is not free: 2 MSK brokers, a NAT gateway, RDS, Aurora (0.5 ACU minimum), ElastiCache and ~7 Fargate tasks run continuously
(order of a few hundred USD/month; prod is several times that). `cdk destroy --all` removes dev. In prod the legacy RDS instance is
retained, Aurora takes a final snapshot, and deletion protection is on, so destroy is deliberately incomplete.
