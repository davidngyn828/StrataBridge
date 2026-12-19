#!/usr/bin/env bash
# Phase 2 end-to-end smoke test. Requires: docker compose up (all services healthy), curl, python3.
set -uo pipefail

LEGACY=${LEGACY_URL:-http://localhost:8081}
MODERN=${MODERN_URL:-http://localhost:8082}
ACL=${ACL_URL:-http://localhost:8084}
RUN=$(date +%s)
PASS=0; FAIL=0

check() { # name expected actual
  if [ "$2" == "$3" ]; then echo "  PASS  $1"; PASS=$((PASS+1)); else echo "  FAIL  $1 (expected '$2', got '$3')"; FAIL=$((FAIL+1)); fi
}
jget() { python3 -c "import sys,json; print(json.load(sys.stdin)$1)"; }
legacy_bal() { curl -s "$LEGACY/legacy/acct/$1" | jget "['BAL_AMT_CTS']"; }
modern_bal() { curl -s "$MODERN/api/v1/accounts/$1" | jget "['balanceCents']"; }
wait_for() { # description, command that must succeed
  for _ in $(seq 1 40); do if eval "$2" >/dev/null 2>&1; then return 0; fi; sleep 0.5; done
  echo "  (timed out waiting for: $1)"; return 1
}
ltxn() { curl -s -X POST "$LEGACY/legacy/txn" -H 'content-type: application/json' -d "$1" >/dev/null; }

echo "== 1. Snapshot: legacy accounts and customers are mirrored into modern-ledger =="
wait_for "snapshot" "[ \"\$(modern_bal ACCT0000001)\" != '' ] && curl -sf $MODERN/api/v1/accounts/ACCT0000008"
check "translated status of ACCT0000001 (customer A -> ACTIVE)" ACTIVE "$(curl -s $MODERN/api/v1/accounts/ACCT0000001 | jget "['status']")"
check "translated status of ACCT0000007 (customer I -> INACTIVE)" INACTIVE "$(curl -s $MODERN/api/v1/accounts/ACCT0000007 | jget "['status']")"
check "translated status of ACCT0000008 (customer F -> FROZEN)" FROZEN "$(curl -s $MODERN/api/v1/accounts/ACCT0000008 | jget "['status']")"

echo "== 2. Live legacy writes flow through CDC -> ACL -> modern-ledger =="
ltxn "{\"TXN_ID\":\"S$RUN-1\",\"TXN_TYP\":\"DEP\",\"ACCT_ID\":\"ACCT0000003\",\"AMT_CTS\":7777}"
ltxn "{\"TXN_ID\":\"S$RUN-2\",\"TXN_TYP\":\"XFR\",\"ACCT_ID\":\"ACCT0000003\",\"TO_ACCT_ID\":\"ACCT0000004\",\"AMT_CTS\":2500}"
EXP3=$(legacy_bal ACCT0000003); EXP4=$(legacy_bal ACCT0000004)
wait_for "balances converge" "[ \"\$(modern_bal ACCT0000003)\" == '$EXP3' ] && [ \"\$(modern_bal ACCT0000004)\" == '$EXP4' ]"
check "ACCT0000003 parity (legacy == modern)" "$EXP3" "$(modern_bal ACCT0000003)"
check "ACCT0000004 parity (legacy == modern)" "$EXP4" "$(modern_bal ACCT0000004)"
check "journal records legacy txn id" "S$RUN-2" "$(curl -s "$MODERN/api/v1/accounts/ACCT0000003/entries?limit=1" | jget "[0]['txnId']")"

echo "== 3. Loop prevention: a row last written by MOD is dropped by the ACL =="
BEFORE=$(modern_bal ACCT0000002)
docker exec sb-legacy-db psql -U legacy -d legacy_db -qc \
  "UPDATE acct_ldgr SET bal_amt_cts = bal_amt_cts + 777, lst_updt_src = 'MOD', lst_txn_id = 'MOD-$RUN' WHERE acct_id = 'ACCT0000002'"
wait_for "drop counted" "curl -s $ACL/actuator/metrics/acl.events.dropped?tag=reason:LST_UPDT_SRC_MOD | grep -q '\"value\":[1-9]'"
check "modern balance of ACCT0000002 unchanged (no echo)" "$BEFORE" "$(modern_bal ACCT0000002)"

echo "== 4. Modern transfer API: Idempotency-Key =="
KEY="smoke-$RUN"
BODY='{"fromAccountId":"ACCT0000001","toAccountId":"ACCT0000005","amountCents":1000}'
F1=$(modern_bal ACCT0000001); T1=$(modern_bal ACCT0000005)
R1=$(curl -s -D- -o /tmp/sb-r1.json -X POST $MODERN/api/v1/transfers -H "Idempotency-Key: $KEY" -H 'content-type: application/json' -d "$BODY")
R2=$(curl -s -D- -o /tmp/sb-r2.json -X POST $MODERN/api/v1/transfers -H "Idempotency-Key: $KEY" -H 'content-type: application/json' -d "$BODY")
check "first call 201" 201 "$(echo "$R1" | head -1 | awk '{print $2}')"
check "replay 200" 200 "$(echo "$R2" | head -1 | awk '{print $2}')"
check "replay flagged" true "$(echo "$R2" | tr -d '\r' | awk -F': ' 'tolower($1)=="idempotent-replayed"{print $2}')"
check "replay returns same transferId" "$(jget "['transferId']" </tmp/sb-r1.json)" "$(jget "['transferId']" </tmp/sb-r2.json)"
check "debited exactly once" $((F1-1000)) "$(modern_bal ACCT0000001)"
check "credited exactly once" $((T1+1000)) "$(modern_bal ACCT0000005)"
check "key reuse with different body -> 422" 422 "$(curl -s -o /dev/null -w '%{http_code}' -X POST $MODERN/api/v1/transfers -H "Idempotency-Key: $KEY" -H 'content-type: application/json' -d '{"fromAccountId":"ACCT0000001","toAccountId":"ACCT0000005","amountCents":1}')"
check "missing Idempotency-Key -> 400" 400 "$(curl -s -o /dev/null -w '%{http_code}' -X POST $MODERN/api/v1/transfers -H 'content-type: application/json' -d "$BODY")"
check "insufficient funds -> 422" 422 "$(curl -s -o /dev/null -w '%{http_code}' -X POST $MODERN/api/v1/transfers -H "Idempotency-Key: nsf-$RUN" -H 'content-type: application/json' -d '{"fromAccountId":"ACCT0000005","toAccountId":"ACCT0000001","amountCents":999999999}')"
check "transfer from frozen customer -> 422" 422 "$(curl -s -o /dev/null -w '%{http_code}' -X POST $MODERN/api/v1/transfers -H "Idempotency-Key: frz-$RUN" -H 'content-type: application/json' -d '{"fromAccountId":"ACCT0000008","toAccountId":"ACCT0000001","amountCents":1}')"

echo "== 5. Concurrency: 20 parallel transfers on the same accounts keep the books balanced =="
S1=$(modern_bal ACCT0000003); S2=$(modern_bal ACCT0000006)
for i in $(seq 1 20); do
  curl -s -o /dev/null -X POST $MODERN/api/v1/transfers -H "Idempotency-Key: par-$RUN-$i" -H 'content-type: application/json' \
    -d '{"fromAccountId":"ACCT0000003","toAccountId":"ACCT0000006","amountCents":100}' &
done; wait
check "source debited 20 x 100" $((S1-2000)) "$(modern_bal ACCT0000003)"
check "target credited 20 x 100" $((S2+2000)) "$(modern_bal ACCT0000006)"

echo "== 6. Concurrency: opposite-direction transfers must not deadlock (regression) =="
O1=$(modern_bal ACCT0000004); O2=$(modern_bal ACCT0000005)
CODES=$(for i in $(seq 1 30); do
  if [ $((i % 2)) -eq 0 ]; then F=ACCT0000004; T=ACCT0000005; else F=ACCT0000005; T=ACCT0000004; fi
  curl -s -o /dev/null -w '%{http_code}\n' -X POST $MODERN/api/v1/transfers -H "Idempotency-Key: opp-$RUN-$i" -H 'content-type: application/json' \
    -d "{\"fromAccountId\":\"$F\",\"toAccountId\":\"$T\",\"amountCents\":100}" &
done; wait)
check "all 30 opposite-direction transfers succeeded (201)" 30 "$(echo "$CODES" | grep -c '^201$')"
check "money conserved across the pair" $((O1+O2)) $(( $(modern_bal ACCT0000004) + $(modern_bal ACCT0000005) ))
check "net effect is zero (15 each way)" "$O1" "$(modern_bal ACCT0000004)"

echo; echo "Result: $PASS passed, $FAIL failed"; [ "$FAIL" -eq 0 ]
