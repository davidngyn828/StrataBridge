#!/usr/bin/env bash
# Phase 4 smoke test: reconciler + load generator + control-plane UI proxy. Full stack must be up.
set -uo pipefail

UI=${UI_URL:-http://localhost:3000}
LEGACY=${LEGACY_URL:-http://localhost:8081}
MODERN=${MODERN_URL:-http://localhost:8082}
RUN=$(date +%s)
PASS=0; FAIL=0

check() { if [ "$2" == "$3" ]; then echo "  PASS  $1"; PASS=$((PASS+1)); else echo "  FAIL  $1 (expected '$2', got '$3')"; FAIL=$((FAIL+1)); fi; }
jget() { python3 -c "import sys,json; print(json.load(sys.stdin)$1)"; }
wait_for() { for _ in $(seq 1 ${3:-80}); do if eval "$2" >/dev/null 2>&1; then return 0; fi; sleep 0.5; done; echo "  (timed out waiting for: $1)"; return 1; }
lbal() { curl -s "$LEGACY/legacy/acct/$1" | jget "['BAL_AMT_CTS']"; }
mbal() { curl -s "$MODERN/api/v1/accounts/$1" | jget "['balanceCents']"; }
parity() { curl -s "$UI/api/worker/parity" | jget "$1"; }
runparity() { curl -s -X POST "$UI/api/worker/parity/run" >/dev/null; }
# Repairs ONE account's confirmed drift through the legitimate reverse-sync interface (SRC=MOD, so the ACL does not echo it).
N=0
repair() { N=$((N+1)); local d=$(( $(mbal "$1") - $(lbal "$1") )); [ "$d" -ne 0 ] && curl -s -X POST "$LEGACY/legacy/sync" -H 'content-type: application/json' -d "{\"TXN_ID\":\"FIX$RUN-$N\",\"ACCT_ID\":\"$1\",\"DELTA_CTS\":$d,\"SRC\":\"MOD\"}" >/dev/null; return 0; }

echo "== 0. Preconditions: let in-flight propagation settle, then repair only CONFIRMED drift =="
curl -s -X PUT $UI/api/router/config -H 'content-type: application/json' -d '{"mode":"LEGACY_ONLY","reason":"phase4-smoke"}' >/dev/null
# Earlier phases' tests leave deliberate/in-flight differences. Never "fix" something that is still propagating:
# wait until every remaining mismatch has persisted past the drift-confirmation window (no pending ones).
wait_for "no pending mismatches" "runparity; [ \"\$(parity \"['pending']\")\" == 0 ]" 120
for a in $(curl -s "$UI/api/worker/parity" | python3 -c "import sys,json;print(' '.join(m['accountId'] for m in json.load(sys.stdin)['mismatches'] if m['state']=='drift'))"); do repair "$a"; done
wait_for "parity 100%" "runparity; [ \"\$(parity \"['mismatched']\")\" == 0 ]" 30
check "parity clean after repairing confirmed drift" 0 "$(parity "['mismatched']")"

echo "== 1. Control plane serves and proxies =="
check "dashboard HTML served" 200 "$(curl -s -o /tmp/sb-ui.html -w '%{http_code}' $UI/)"
check "dashboard has expected title" yes "$(grep -q 'StrataBridge' /tmp/sb-ui.html && echo yes || echo no)"
check "router config via proxy" LEGACY_ONLY "$(curl -s $UI/api/router/config | jget "['capabilities']['transfers']['mode']")"
check "unlisted router path blocked" 404 "$(curl -s -o /dev/null -w '%{http_code}' $UI/api/router/secrets)"
check "unlisted worker path blocked" 404 "$(curl -s -o /dev/null -w '%{http_code}' $UI/api/worker/anything)"
check "mode change via proxy" CANARY_SPLIT "$(curl -s -X PUT $UI/api/router/config/transfers -H 'content-type: application/json' -d '{"mode":"CANARY_SPLIT","canaryPercent":40,"reason":"phase4-smoke"}' | jget "['capabilities']['transfers']['mode']")"
check "invalid mode rejected" 400 "$(curl -s -o /dev/null -w '%{http_code}' -X PUT $UI/api/router/config -H 'content-type: application/json' -d '{"mode":"BOGUS"}')"

echo "== 2. Reconciler detects penny-level drift and clears when repaired =="
curl -s -X POST "$LEGACY/legacy/sync" -H 'content-type: application/json' -d "{\"TXN_ID\":\"DRIFT$RUN\",\"ACCT_ID\":\"ACCT0000006\",\"DELTA_CTS\":1,\"SRC\":\"MOD\"}" >/dev/null
wait_for "drift seen" "runparity; [ \"\$(parity \"['mismatched']\")\" == 1 ]" 20
check "one account mismatched" 1 "$(parity "['mismatched']")"
check "it is ACCT0000006" ACCT0000006 "$(parity "['mismatches'][0]['accountId']")"
check "delta is exactly -1 cent (modern - legacy)" -1 "$(parity "['mismatches'][0]['deltaCents']")"
check "score is below 100" True "$(parity "['parityScore']<100")"
check "first seen as pending" pending "$(parity "['mismatches'][0]['state']")"
wait_for "promoted to confirmed drift" "runparity; [ \"\$(parity \"['confirmedDrift']\")\" == 1 ]" 70
check "persisting mismatch becomes confirmed drift" 1 "$(parity "['confirmedDrift']")"
repair ACCT0000006
wait_for "drift cleared" "runparity; [ \"\$(parity \"['mismatched']\")\" == 0 ]" 20
check "parity back to 100.00" 100 "$(parity "['parityScore']")"
check "double-entry ledger integrity holds" 0 "$(parity "['ledgerIntegrityViolations']" | python3 -c 'import sys,ast;print(len(ast.literal_eval(sys.stdin.read())))')"

echo "== 3. CDC probe =="
check "Debezium connector RUNNING" RUNNING "$(curl -s $UI/api/worker/cdc | jget "['connector']['state']")"
check "consumer lag reported as a number" int "$(curl -s $UI/api/worker/cdc | python3 -c "import sys,json;print(type(json.load(sys.stdin)['totalLag']).__name__)")"

echo "== 4. Load generator under live canary cutover: zero failed transactions =="
curl -s -X PUT $UI/api/router/config -H 'content-type: application/json' -d '{"mode":"CANARY_SPLIT","canaryPercent":50,"reason":"phase4-smoke"}' >/dev/null
curl -s -X POST $UI/api/worker/load/start -H 'content-type: application/json' -d '{"ratePerSec":25,"durationSec":10}' >/dev/null
sleep 5
# ramp the cutover while traffic is flowing
curl -s -X PUT $UI/api/router/config -H 'content-type: application/json' -d '{"mode":"CANARY_SPLIT","canaryPercent":100,"reason":"phase4-smoke"}' >/dev/null
wait_for "load finished" "[ \"\$(curl -s $UI/api/worker/load/status | jget \"['running']\")\" == False ]" 60
S=$(curl -s $UI/api/worker/load/status)
check "generator sent >= 200 requests" True "$(echo "$S" | jget "['totals']['sent']>=200")"
check "FAILED transactions" 0 "$(echo "$S" | jget "['totals']['failed']")"
check "traffic was served by both systems" True "$(echo "$S" | jget "['routedTo'].get('legacy',0)>0 and ['routedTo'].get('modern',0)>0" 2>/dev/null || echo "$S" | python3 -c "import sys,json;r=json.load(sys.stdin)['routedTo'];print(r.get('legacy',0)>0 and r.get('modern',0)>0)")"
check "latency stats populated" True "$(echo "$S" | jget "['latencyLast30s']['samples']>0")"
check "validation: absurd rate rejected" 400 "$(curl -s -o /dev/null -w '%{http_code}' -X POST $UI/api/worker/load/start -H 'content-type: application/json' -d '{"ratePerSec":100000}')"

echo "== 5. After load: both systems converge to exact parity =="
wait_for "parity 100 after load" "runparity; [ \"\$(parity \"['mismatched']\")\" == 0 ]" 60
check "parity score after load + cutover" 100 "$(parity "['parityScore']")"
check "confirmed drift after load" 0 "$(parity "['confirmedDrift']")"
check "ledger integrity after load" 0 "$(parity "['ledgerIntegrityViolations']" | python3 -c 'import sys,ast;print(len(ast.literal_eval(sys.stdin.read())))')"

curl -s -X PUT $UI/api/router/config -H 'content-type: application/json' -d '{"mode":"LEGACY_ONLY","reason":"phase4-smoke"}' >/dev/null
echo; echo "Result: $PASS passed, $FAIL failed"; [ "$FAIL" -eq 0 ]
