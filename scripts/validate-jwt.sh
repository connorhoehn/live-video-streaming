#!/usr/bin/env bash
# Phase F7 — JWKS published, participant tokens RS256 with kid.
set -euo pipefail

NS=live-streaming
# No default token: use $ADMIN_TOKEN, else the cluster's admin-token Secret.
ADMIN_TOKEN="${ADMIN_TOKEN:-$(kubectl -n live-streaming get secret admin-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d 2>/dev/null)}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN, or create the admin-token Secret with hack/genadmin.sh}"
# Delete test channel on exit so it does not pollute the admin UI.
cleanup_channel() {
  if [ -n "${ARN:-}" ] && [ -n "${SFU0_IP:-}" ]; then
    ARN_ENC_C=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
    TESTER_C=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}' 2>/dev/null)
    [ -n "$TESTER_C" ] && kubectl -n "$NS" exec "$TESTER_C" -- \
      curl -sS -X DELETE "http://$SFU0_IP:3001/api/channels/$ARN_ENC_C" -o /dev/null 2>/dev/null || true
  fi
}
trap cleanup_channel EXIT

TESTER=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}')
SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}')

echo "=== 1. fetch JWKS from sfu-0 ==="
JWKS=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS "http://$SFU0_IP:3001/api/.well-known/jwks.json")
echo "  $JWKS"

KEYS_LEN=$(echo "$JWKS" | jq '.keys | length')
ALL_RSA=$(echo "$JWKS" | jq '[.keys[] | select(.kty == "RSA" and .alg == "RS256" and (.kid|type=="string"))] | length')

echo "  keys.length=$KEYS_LEN  valid_RSA_RS256_with_kid=$ALL_RSA"

echo
echo "=== 2. create channel ==="
CHAN=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS -X POST "http://$SFU0_IP:3001/api/channels" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
-H 'Content-Type: application/json' -d '{"name":"jwt-test"}')
echo "  $CHAN"
ARN=$(echo "$CHAN" | jq -r '.arn')
KEY=$(echo "$CHAN" | jq -r '.streamKey')
ARN_ENC=$(printf '%s' "$ARN" | jq -sRr @uri)

echo
echo "=== 3. mint participant token (subscriber) ==="
TOK_RESP=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS -X POST \
  "http://$SFU0_IP:3001/api/channels/$ARN_ENC/participant-tokens" \
  -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -d '{"role":"subscriber"}')
echo "  $TOK_RESP"
TOK=$(echo "$TOK_RESP" | jq -r '.token')

echo
echo "=== 4. decode JWT header ==="
HEADER_B64=$(printf '%s' "$TOK" | cut -d. -f1)
# base64url -> base64 with padding
PAD=$(( (4 - ${#HEADER_B64} % 4) % 4 ))
B64=$(printf '%s' "$HEADER_B64" | tr '_-' '/+')
for _ in $(seq 1 $PAD); do B64="${B64}="; done
HEADER_JSON=$(printf '%s' "$B64" | base64 -d 2>/dev/null || printf '%s' "$B64" | base64 --decode)
echo "  $HEADER_JSON"
ALG=$(echo "$HEADER_JSON" | jq -r '.alg')
KID=$(echo "$HEADER_JSON" | jq -r '.kid // empty')

echo
PASS=true
if [ "$KEYS_LEN" -lt 1 ]; then echo "❌ FAIL: JWKS has 0 keys"; PASS=false; fi
if [ "$ALL_RSA" != "$KEYS_LEN" ]; then echo "❌ FAIL: not every JWKS entry is RSA/RS256/kid"; PASS=false; fi
if [ "$ALG" != "RS256" ]; then echo "❌ FAIL: token alg=$ALG (expected RS256)"; PASS=false; fi
if [ -z "$KID" ]; then echo "❌ FAIL: token header missing kid"; PASS=false; fi

if $PASS; then
  echo "✅ JWT RS256 + JWKS OK — $KEYS_LEN public key(s), token alg=$ALG kid=$KID"
else
  exit 1
fi
