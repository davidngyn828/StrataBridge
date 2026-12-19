#!/bin/sh
# Registers the Debezium Postgres connector with Kafka Connect.
# Idempotent: an existing connector (HTTP 409) is treated as success.
#
# Runs inside the `connector-init` compose service, or from the host:
#   ./infra/debezium/register-connector.sh
# Env: CONNECT_URL (default http://localhost:8083), CONNECTOR_FILE (default: next to this script)
set -eu

CONNECT_URL="${CONNECT_URL:-http://localhost:8083}"
CONNECTOR_FILE="${CONNECTOR_FILE:-$(dirname "$0")/register-connector.json}"

echo "[register-connector] waiting for Kafka Connect at ${CONNECT_URL} ..."
i=0
until curl -sf "${CONNECT_URL}/connectors" >/dev/null; do
  i=$((i + 1))
  if [ "$i" -ge 60 ]; then
    echo "[register-connector] Kafka Connect not reachable after 60 attempts" >&2
    exit 1
  fi
  sleep 3
done

echo "[register-connector] registering connector from ${CONNECTOR_FILE}"
status=$(curl -s -o /tmp/register-response.json -w '%{http_code}' \
  -X POST -H 'Content-Type: application/json' \
  --data @"${CONNECTOR_FILE}" "${CONNECT_URL}/connectors")

case "$status" in
  201) echo "[register-connector] created" ;;
  409) echo "[register-connector] already registered (409) - nothing to do" ;;
  *)   echo "[register-connector] failed with HTTP ${status}:" >&2
       cat /tmp/register-response.json >&2; echo >&2
       exit 1 ;;
esac
