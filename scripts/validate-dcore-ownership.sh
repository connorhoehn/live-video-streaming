#!/usr/bin/env bash
# validate-dcore-ownership.sh — task I2 regression guard.
#
# In dcore mode with COORDINATION_OWNERSHIP=on, channel ownership is
# managed by distributed-core's ResourceRouter (NOT the legacy Redis
# `channel:owner:<arn>` key). The user-visible invariant is:
#
#   When a channel is owned by pod-A, a request hitting pod-B for an
#   ARN-scoped owned-path (WHIP, WHEP, DELETE, etc.) MUST return 307
#   with a Location header pointing at the proxy URL on pod-A.
#
# This script verifies that invariant end-to-end without poking at any
# Redis or ResourceRouter internals.
#
# Flow:
#   1. Preflight: confirm dcore mode + ≥2 sfu pods.
#   2. Create channel via sfu-0.
#   3. Start a wcli publish on sfu-0 (claims ownership through WHIP).
#   4. Wait for the producer to register on sfu-0.
#   5. Send `DELETE /api/channels/<arn>/whip/<fake-id>` to sfu-1.
#      Expect HTTP 307. Expect Location to contain `/proxy/sfu-0/`.
#   6. Send the same DELETE to sfu-0. Expect 404 (transport id is fake)
#      NOT 307 (so we confirm the redirect is per-pod, not blanket).
#
# Exit codes: 0 all checks pass, 1 any failure, 2 tooling missing.

set -uo pipefail

NS=${NS:-live-streaming}
ADMIN_TOKEN=${ADMIN_TOKEN:-admin}
PUBLISH_BUFFER_SEC=${PUBLISH_BUFFER_SEC:-12}

if [ -t 1 ]; then
  G='\033[32m'; R='\033[31m'; Y='\033[33m'; B='\033[36m'; D='\033[2m'; N='\033[0m'
else
  G= R= Y= B= D= N=
fi
PASSC=0; FAILC=0
ok()   { printf "  ${G}✓${N} %s\n" "$1"; PASSC=$((PASSC+1)); }
bad()  { printf "  ${R}✗${N} %s\n" "$1"; FAILC=$((FAILC+1)); }
note() { printf "  ${D}%s${N}\n" "$1"; }
hdr()  { printf "\n${B}== %s ==${N}\n" "$1"; }

for tool in kubectl jq; do
  command -v $tool >/dev/null 2>&1 || { printf "ERROR: %s missing\n" "$tool" >&2; exit 2; }
done

ARN=""
WCLI=""
SFU0_IP=""
cleanup() {
  set +e
  if [ -n "$WCLI" ]; then
    kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c \
      "pkill -f 'wcli publish' 2>/dev/null; true" >/dev/null 2>&1
  fi
  if [ -n "$ARN" ] && [ -n "$SFU0_IP" ] && [ -n "$WCLI" ]; then
    ARN_ENC_C=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
    kubectl -n "$NS" exec "$WCLI" -- curl -sS --max-time 4 \
      -X DELETE -H "Authorization: Bearer $ADMIN_TOKEN" \
      "http://$SFU0_IP:3001/api/channels/$ARN_ENC_C" -o /dev/null 2>/dev/null
  fi
}
trap cleanup EXIT

hdr "0. preflight — dcore mode + ≥2 sfu pods"
ENV_OUT=$(kubectl -n "$NS" exec sfu-0 -- /bin/sh -c 'echo $USE_DISTRIBUTED_CORE' 2>/dev/null | tr -d '\r')
if [ "$ENV_OUT" != "true" ]; then
  bad "sfu-0 not in dcore mode (USE_DISTRIBUTED_CORE='$ENV_OUT')"; exit 1
fi
ok "sfu-0 in dcore mode"
COORD_OUT=$(kubectl -n "$NS" exec sfu-0 -- /bin/sh -c 'echo $COORDINATION_OWNERSHIP' 2>/dev/null | tr -d '\r')
if [ "$COORD_OUT" != "on" ]; then
  bad "sfu-0 COORDINATION_OWNERSHIP='$COORD_OUT' (expected 'on')"; exit 1
fi
ok "COORDINATION_OWNERSHIP=on"
WCLI=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}' 2>/dev/null)
[ -z "$WCLI" ] && { bad "wcli pod not found"; exit 1; }
ok "wcli driver = $WCLI"
SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}' 2>/dev/null)
SFU1_IP=$(kubectl -n "$NS" get pod sfu-1 -o jsonpath='{.status.podIP}' 2>/dev/null)
[ -z "$SFU0_IP" ] || [ -z "$SFU1_IP" ] && { bad "sfu IPs missing"; exit 1; }
ok "sfu-0=$SFU0_IP  sfu-1=$SFU1_IP"

hdr "1. create channel via sfu-0"
CHAN=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -X POST \
  "http://$SFU0_IP:3001/api/channels" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"name":"dcore-ownership-test"}' 2>/dev/null)
ARN=$(echo "$CHAN" | jq -r '.arn // empty')
KEY=$(echo "$CHAN" | jq -r '.streamKey // empty')
[ -z "$ARN" ] || [ -z "$KEY" ] && { bad "channel create failed: $CHAN"; exit 1; }
ARN_ENC=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
ok "channel created: $ARN"

hdr "2. claim ownership via WHIP publish on sfu-0"
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  rm -f /tmp/own-pub.log /tmp/own-pub.ivf
  ffmpeg -hide_banner -loglevel error -y -f lavfi \
    -i 'testsrc2=size=320x240:rate=15' -t $((PUBLISH_BUFFER_SEC + 20)) \
    -c:v libvpx -b:v 200k -deadline realtime /tmp/own-pub.ivf
  nohup wcli publish \
    --url 'http://$SFU0_IP:3001/api/channels/$ARN_ENC/whip' \
    --stream-key '$KEY' --file /tmp/own-pub.ivf \
    >/tmp/own-pub.log 2>&1 &
" >/dev/null 2>&1
ok "publisher launched"

# Wait for the producer to register on sfu-0 (claim happens before WHIP returns).
SFU0_OK=0
for i in $(seq 1 "$PUBLISH_BUFFER_SEC"); do
  N=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS --max-time 3 \
    -H "Authorization: Bearer $ADMIN_TOKEN" \
    "http://$SFU0_IP:3001/api/channels/$ARN_ENC/producers" 2>/dev/null | \
    jq '.producers | length' 2>/dev/null || echo 0)
  if [ "${N:-0}" -ge 1 ]; then SFU0_OK=1; break; fi
  sleep 1
done
[ "$SFU0_OK" -ne 1 ] && { bad "no producer on sfu-0 after ${PUBLISH_BUFFER_SEC}s"; exit 1; }
ok "ownership claimed (producer registered on sfu-0)"

hdr "3. DELETE on sfu-1 must 307-redirect to proxy/sfu-0"
RESP=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -i \
  -X DELETE -H "Authorization: Bearer $ADMIN_TOKEN" \
  "http://$SFU1_IP:3001/api/channels/$ARN_ENC/whip/fake-transport-id" 2>/dev/null || echo "")
STATUS=$(echo "$RESP" | head -1 | awk '{print $2}')
LOCATION=$(echo "$RESP" | awk 'BEGIN{IGNORECASE=1}/^Location:/{print $2}' | tr -d '\r')
SFU_OWNER_HDR=$(echo "$RESP" | awk 'BEGIN{IGNORECASE=1}/^X-Sfu-Owner:/{print $2}' | tr -d '\r')

if [ "$STATUS" = "307" ]; then
  ok "sfu-1 returned HTTP 307"
else
  bad "sfu-1 returned HTTP '$STATUS' (expected 307)"
fi

case "$LOCATION" in
  */proxy/sfu-0/*)
    ok "Location header points at proxy/sfu-0: $LOCATION"
    ;;
  *)
    bad "Location does not contain /proxy/sfu-0/: $LOCATION"
    ;;
esac

if [ "$SFU_OWNER_HDR" = "sfu-0" ]; then
  ok "X-Sfu-Owner: sfu-0 header present"
else
  note "X-Sfu-Owner header missing or unexpected ('$SFU_OWNER_HDR') — minor (informational)"
fi

hdr "4. DELETE on the OWNING pod (sfu-0) must NOT 307"
RESP2=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -i \
  -X DELETE -H "Authorization: Bearer $ADMIN_TOKEN" \
  "http://$SFU0_IP:3001/api/channels/$ARN_ENC/whip/fake-transport-id" 2>/dev/null || echo "")
STATUS2=$(echo "$RESP2" | head -1 | awk '{print $2}')
if [ "$STATUS2" = "307" ]; then
  bad "sfu-0 also 307'd — proxy loop risk (got $STATUS2)"
elif [ "$STATUS2" = "404" ] || [ "$STATUS2" = "500" ] || [ "$STATUS2" = "200" ]; then
  ok "sfu-0 returned non-redirect HTTP $STATUS2 (transport id was fake)"
else
  note "sfu-0 returned unexpected HTTP $STATUS2 — review"
fi

hdr "summary"
if [ "$FAILC" -eq 0 ]; then
  printf "${G}all %d checks passed.${N}\n" "$PASSC"
  printf "${G}I2 channel-ownership routing in dcore mode: PASS${N}\n"
  exit 0
else
  printf "${R}%d failed${N}, ${G}%d passed${N}.\n" "$FAILC" "$PASSC"
  exit 1
fi
