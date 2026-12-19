# One-off "bootstrap" tasks, run via `aws ecs run-task` (see scripts/aws-bootstrap.sh):
#   legacy-db-init       loads infra/legacy-db/init.sql into the (simulated) legacy RDS instance
#   register-connector   registers infra/debezium/register-connector.json with Debezium Connect
# Build context is the infra/ directory so the repo's own files are reused verbatim (no copies to drift).
FROM alpine:3.20
RUN apk add --no-cache postgresql16-client curl jq bash
COPY legacy-db/init.sql /opt/legacy-init.sql
COPY debezium/register-connector.json /opt/register-connector.json
COPY aws-cdk/bootstrap/entrypoint.sh /entrypoint.sh
RUN chmod +x /entrypoint.sh
ENTRYPOINT ["/entrypoint.sh"]
