#!/bin/bash
# Env (injected by ECS from Secrets Manager / task definition):
#   legacy-db-init:     DB_HOST DB_PORT DB_NAME DB_USER DB_PASSWORD DBZ_PASSWORD
#   register-connector: CONNECT_URL DB_HOST DB_PORT DB_NAME DBZ_USER DBZ_PASSWORD KAFKA_REPLICATION
set -euo pipefail

legacy_db_init() {
  export PGPASSWORD="$DB_PASSWORD" PGSSLMODE="${PGSSLMODE:-require}"
  local psql=(psql -h "$DB_HOST" -p "${DB_PORT:-5432}" -U "$DB_USER" -d "$DB_NAME" -v ON_ERROR_STOP=1 -X)

  if [ "$("${psql[@]}" -Atc "select to_regclass('public.acct_ldgr') is not null")" = "t" ]; then
    echo "[legacy-db-init] schema already present, nothing to do"
    return 0
  fi

  # The repo's init.sql targets a self-managed Postgres: REPLICATION is a role attribute there. RDS forbids it and
  # uses the rds_replication role instead. The password comes in as a psql variable so it is never in the file.
  local pattern="^CREATE ROLE debezium WITH LOGIN REPLICATION PASSWORD 'debezium';"
  grep -q "$pattern" /opt/legacy-init.sql || { echo "[legacy-db-init] init.sql no longer contains the expected debezium role line; update this script" >&2; exit 1; }
  sed "s/$pattern/CREATE ROLE debezium WITH LOGIN PASSWORD :'dbz_pw'; GRANT rds_replication TO debezium;/" /opt/legacy-init.sql \
    | "${psql[@]}" -v dbz_pw="$DBZ_PASSWORD" --single-transaction -f -
  echo "[legacy-db-init] schema, seed data, debezium role and publication created"
}

register_connector() {
  local body
  # Same connector definition as local dev, pointed at RDS with TLS and a cluster-sized replication factor.
  body=$(jq \
    --arg host "$DB_HOST" --arg port "${DB_PORT:-5432}" --arg db "$DB_NAME" \
    --arg user "$DBZ_USER" --arg pw "$DBZ_PASSWORD" --arg rf "${KAFKA_REPLICATION:-3}" \
    '.config += {
       "database.hostname": $host, "database.port": $port, "database.dbname": $db,
       "database.user": $user, "database.password": $pw, "database.sslmode": "require",
       "topic.creation.default.replication.factor": $rf
     }' /opt/register-connector.json)

  echo "[register-connector] waiting for Kafka Connect at $CONNECT_URL"
  for _ in $(seq 1 60); do curl -sf "$CONNECT_URL/connectors" >/dev/null && break; sleep 5; done
  curl -sf "$CONNECT_URL/connectors" >/dev/null || { echo "[register-connector] Kafka Connect unreachable" >&2; exit 1; }

  local status
  status=$(curl -s -o /tmp/resp.json -w '%{http_code}' -X POST -H 'Content-Type: application/json' --data "$body" "$CONNECT_URL/connectors")
  case "$status" in
    201) echo "[register-connector] created" ;;
    409) echo "[register-connector] already registered (409), nothing to do" ;;
    *)   echo "[register-connector] failed: HTTP $status" >&2; cat /tmp/resp.json >&2; exit 1 ;;
  esac
}

case "${1:-}" in
  legacy-db-init)     legacy_db_init ;;
  register-connector) register_connector ;;
  *) echo "usage: entrypoint.sh legacy-db-init|register-connector" >&2; exit 2 ;;
esac
