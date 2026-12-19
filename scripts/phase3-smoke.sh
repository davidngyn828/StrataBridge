#!/usr/bin/env bash
# Phase 3 end-to-end smoke test for the strangler router. Requires the full stack (docker compose up).
# NOTE: stops and restarts the modern-ledger container to exercise the circuit breaker.
set -uo pipefail

EDGE=${EDGE_URL:-http://localhost:8080}
LEGACY=${LEGACY_URL:-http://localhost:8081}
MODERN=${MODERN_URL:-http://localhost:8082}
RUN=$(date +%s)
PASS=0; FAIL=0

check() { if [ "$2" == "$3" ]; then echo "  PASS  $1"; PASS=$((PASS+1)); else echo "  FAIL  $1 (expected '$2', got '$3')"; FAIL=$((FAIL+1)); fi; }
jget() { python3 -c "import sys,json; print(json.load(sys.stdin)$1)"; }
lbal() { curl -s "$LEGACY/legacy/acct/$1" | jget "['BAL_AMT_CTS']"; }
mbal() { curl -s "$MODERN/api/v1/accounts/$1" | jget "['balanceCents']"; }
wait_for() { for _ in $(seq 1 60); do if eval "$2" >/dev/null 2>&1; then return 0; fi; sleep 0.5; done; echo "  (timed out waiting for: $1)"; return 1; }
setmode() { curl -s -X PUT "$EDGE/admin/config" -H 'content-type: application/json' -d "{\"mode\":\"$1\",\"canaryPercent\":${2:-0},\"reason\":\"smoke\"}" >/dev/null; sleep 0.4; }
xfer() { # key from to amount -> prints "status routed-to"
  curl -s -o /tmp/sb-x.json -D /tmp/sb-x.h -w '%{http_code}' -X POST "$EDGE/api/v1/transfers" -H "Idempotency-Key: $1" \
    -H 'content-type: application/json' -d "{\"fromAccountId\":\"$2\",\"toAccountId\":\"$3\",\"amountCents\":$4}"
  echo -n " "; tr -d '\r' </tmp/sb-x.h | awk -F': ' 'tolower($1)=="x-routed-to"{print $2}'
}
converge() { wait_for "legacy==modern for $1" "[ \"\$(lbal $1)\" == \"\$(mbal $1)\" ]"; }

# Need both systems in sync before we start. ACCT0000002 is skipped: the Phase 2 loop-guard test leaves it drifted on purpose.
for a in 1 3 4 5 6; do converge ACCT000000$a; done
curl -s -X DELETE "$EDGE/admin/diffs" >/dev/null

echo "== 1. LEGACY_ONLY: edge API served by the legacy core, same shape as modern =="
setmode LEGACY_ONLY
R=$(curl -s -D- "$EDGE/api/v1/accounts/ACCT0000001" -o /tmp/sb-a.json); 
check "account routed to legacy" legacy "$(echo "$R" | tr -d '\r' | awk -F': ' 'tolower($1)=="x-routed-to"{print $2}')"
check "legacy fields translated (status)" ACTIVE "$(jget "['status']" </tmp/sb-a.json)"
check "same keys as modern" "$(curl -s $MODERN/api/v1/accounts/ACCT0000001 | python3 -c 'import sys,json;d=json.load(sys.stdin);print(sorted(k for k in d if k not in ("version","updatedAt")))')" "$(python3 -c "import json;print(sorted(json.load(open('/tmp/sb-a.json'))))")"
check "transfer via legacy -> 201 legacy" "201 legacy" "$(xfer "r3-$RUN-1" ACCT0000001 ACCT0000005 1000)"
check "legacy rejects overdraw with edge error code" insufficient-funds "$(xfer "r3-$RUN-nsf" ACCT0000005 ACCT0000001 999999999 >/dev/null; jget "['code']" </tmp/sb-x.json)"
converge ACCT0000001; converge ACCT0000005

echo "== 2. Idempotency at the edge =="
A1=$(lbal ACCT0000001)
check "replay of completed key -> 200 (flagged)" "200 legacy" "$(xfer "r3-$RUN-1" ACCT0000001 ACCT0000005 1000)"
check "replay did not move money again" "$A1" "$(lbal ACCT0000001)"
check "key reuse with different body -> 422" "422" "$(xfer "r3-$RUN-1" ACCT0000001 ACCT0000005 5 | cut -d' ' -f1)"

echo "== 3. SHADOW_MODE: client sees legacy; modern evaluates side-effect-free; diffs recorded =="
setmode SHADOW_MODE
M1=$(mbal ACCT0000003); L1=$(lbal ACCT0000003)
check "shadow transfer served by legacy" "201 legacy" "$(xfer "r3-$RUN-sh1" ACCT0000003 ACCT0000004 2500)"
check "shadow nsf rejection served by legacy" "422 legacy" "$(xfer "r3-$RUN-sh2" ACCT0000005 ACCT0000003 999999999)"
curl -s -o /dev/null "$EDGE/api/v1/accounts/ACCT0000002"
wait_for "3 shadow diffs" "[ \"\$(curl -s $EDGE/admin/stats | python3 -c \"import sys,json;print(json.load(sys.stdin)['shadow'].get('total',0))\")\" -ge 3 ]"
check "no behavioural mismatches in shadow" 0 "$(curl -s $EDGE/admin/stats | python3 -c "import sys,json;print(json.load(sys.stdin)['shadow'].get('mismatch',0))")"
converge ACCT0000003; converge ACCT0000004
check "modern balance == legacy (dry-run did not double-apply)" "$(lbal ACCT0000003)" "$(mbal ACCT0000003)"
TXN="R$(printf %s "r3-$RUN-sh1" | shasum -a 256 | cut -c1-35)"   # legacy TXN_ID the router derives from the key
check "modern journal has exactly one entry for that txn (from CDC)" 1 "$(curl -s "$MODERN/api/v1/accounts/ACCT0000003/entries?limit=50" | python3 -c "import sys,json;print(sum(1 for e in json.load(sys.stdin) if e['txnId']=='$TXN'))")"

echo "== 4. CANARY_SPLIT: deterministic per-account routing; modern writes reverse-synced to legacy =="
setmode CANARY_SPLIT 0
check "0% -> legacy" "201 legacy" "$(xfer "r3-$RUN-c0" ACCT0000001 ACCT0000005 100)"
setmode CANARY_SPLIT 100
check "100% -> modern" "201 modern" "$(xfer "r3-$RUN-c1" ACCT0000001 ACCT0000005 300)"
check "read at 100% -> modern" modern "$(curl -s -D- -o /dev/null $EDGE/api/v1/accounts/ACCT0000001 | tr -d '\r' | awk -F': ' 'tolower($1)=="x-routed-to"{print $2}')"
wait_for "reverse sync lands in legacy" "[ \"\$(lbal ACCT0000001)\" == \"\$(mbal ACCT0000001)\" ]"
check "legacy sees the modern transfer (ACCT0000001)" "$(mbal ACCT0000001)" "$(lbal ACCT0000001)"
check "legacy sees the modern transfer (ACCT0000005)" "$(mbal ACCT0000005)" "$(lbal ACCT0000005)"
check "legacy row tagged MOD" MOD "$(curl -s $LEGACY/legacy/acct/ACCT0000001 | jget "['LST_UPDT_SRC']")"
sleep 3
check "no echo: modern balance not double-applied" "$(lbal ACCT0000001)" "$(mbal ACCT0000001)"
setmode CANARY_SPLIT 50
SPLIT=""; for a in 1 2 3 4 5 6; do SPLIT="$SPLIT$(curl -s -D- -o /dev/null $EDGE/api/v1/accounts/ACCT000000$a | tr -d '\r' | awk -F': ' 'tolower($1)=="x-routed-to"{print substr($2,1,1)}')"; done
SPLIT2=""; for a in 1 2 3 4 5 6; do SPLIT2="$SPLIT2$(curl -s -D- -o /dev/null $EDGE/api/v1/accounts/ACCT000000$a | tr -d '\r' | awk -F': ' 'tolower($1)=="x-routed-to"{print substr($2,1,1)}')"; done
check "50% split is stable across calls ($SPLIT)" "$SPLIT" "$SPLIT2"

echo "== 5. MODERN_ONLY =="
setmode MODERN_ONLY
check "all traffic to modern" "201 modern" "$(xfer "r3-$RUN-m1" ACCT0000003 ACCT0000004 50)"
wait_for "reverse sync" "[ \"\$(lbal ACCT0000003)\" == \"\$(mbal ACCT0000003)\" ]"

echo "== 6. Idempotency survives a mode change =="
setmode LEGACY_ONLY
check "key first used on modern, retried after switching to legacy -> replay, not re-executed" "200 modern" "$(xfer "r3-$RUN-m1" ACCT0000003 ACCT0000004 50)"

echo "== 7. Circuit breaker: modern goes down during live traffic =="
setmode MODERN_ONLY
docker stop sb-modern-ledger >/dev/null
FAILS=0; for i in $(seq 1 25); do
  c=$(curl -s -o /dev/null -w '%{http_code}' "$EDGE/api/v1/accounts/ACCT0000002"); [ "$c" == "200" ] || FAILS=$((FAILS+1))
done
check "25 reads while modern is down: 0 client-visible failures (fallback to legacy)" 0 "$FAILS"
check "breaker tripped" true "$(curl -s $EDGE/admin/config | python3 -c "import sys,json;print(str(json.load(sys.stdin)['breaker']['tripped']).lower())")"
check "transfers auto-rolled back to LEGACY_ONLY" LEGACY_ONLY "$(curl -s $EDGE/admin/config | jget "['capabilities']['transfers']['mode']")"
check "accounts auto-rolled back to LEGACY_ONLY" LEGACY_ONLY "$(curl -s $EDGE/admin/config | jget "['capabilities']['accounts']['mode']")"
check "rollback reason recorded" circuit-breaker "$(curl -s $EDGE/admin/config | jget "['capabilities']['accounts']['reason']" | cut -d: -f1)"
check "transfer after rollback served by legacy" "201 legacy" "$(xfer "r3-$RUN-after" ACCT0000001 ACCT0000005 10)"
docker start sb-modern-ledger >/dev/null
wait_for "modern-ledger healthy again" "curl -sf $MODERN/actuator/health"
for a in 1 3 4 5 6; do converge ACCT000000$a; done
check "books converge after recovery (ACCT0000001)" "$(lbal ACCT0000001)" "$(mbal ACCT0000001)"

setmode LEGACY_ONLY
echo; echo "Result: $PASS passed, $FAIL failed"; [ "$FAIL" -eq 0 ]
