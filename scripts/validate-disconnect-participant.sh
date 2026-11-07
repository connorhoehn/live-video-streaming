#!/usr/bin/env bash
# Proves the admin DisconnectParticipant endpoint ejects a publisher cleanly.
#
#   1. Create channel; start WHIP publish; wait for producer to be active.
#   2. Discover the participantId from /api/channels/:arn/producers.
#   3. DELETE /api/admin/channels/:arn/participants/:participantId
#      (path per src/api/admin/disconnect.js).
#   4. Assert producer disappears from the channel within 5s.
#   5. Re-publish should succeed (slot is freed).
#
# Mirrors AWS IVS Stages DisconnectParticipantCommand.  Closes the gap that
# src/api/admin/disconnect.js has only unit-test coverage today.

set -euo pipefail

NS=${NS:-live-streaming}
# No default token: use $ADMIN_TOKEN, else the cluster's admin-token Secret.
ADMIN_TOKEN="${ADMIN_TOKEN:-$(kubectl -n live-streaming get secret admin-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d 2>/dev/null)}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN, or create the admin-token Secret with hack/genadmin.sh}"
PUBLISH_SECS=${PUBLISH_SECS:-30}
DISCONNECT_BUDGET=${DISCONNECT_BUDGET:-5}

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

command -v kubectl >/dev/null 2>&1 || { printf "ERROR: kubectl missing\n" >&2; exit 2; }
command -v jq      >/dev/null 2>&1 || { printf "ERROR: jq missing\n" >&2; exit 2; }

WCLI=""; ARN=""; SFU0_IP=""; SUMMARY="(no summary)"

cleanup() {
  set +e
  hdr "cleanup"
  if [ -n "$WCLI" ]; then
    kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c \
      "pkill -f 'wcli publish' 2>/dev/null; true" >/dev/null 2>&1
  fi
  if [ -n "$ARN" ] && [ -n "$SFU0_IP" ] && [ -n "$WCLI" ]; then
    ARN_ENC_C=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
    kubectl -n "$NS" exec "$WCLI" -- \
      curl -sS --max-time 4 -X DELETE "http://$SFU0_IP:3001/api/channels/$ARN_ENC_C" \
      -H "Authorization: Bearer $ADMIN_TOKEN" -o /dev/null >/dev/null 2>&1
    note "deleted channel $ARN"
  fi
  printf "\n${B}== final ==${N}\n  %s\n" "$SUMMARY"
}
trap cleanup EXIT

hdr "1. discover wcli + sfu-0"
WCLI=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
[ -z "$WCLI" ] && { bad "wcli missing"; SUMMARY="FAIL: wcli missing"; exit 1; }
ok "wcli=$WCLI"
SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}' 2>/dev/null || true)
[ -z "$SFU0_IP" ] && { bad "sfu-0 missing"; SUMMARY="FAIL: sfu-0 missing"; exit 1; }
ok "sfu-0=$SFU0_IP"

hdr "2. create channel"
CHAN=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -X POST "http://$SFU0_IP:3001/api/channels" \
  -H 'Content-Type: application/json' -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"name":"disconnect-test"}' 2>/dev/null || true)
ARN=$(echo "$CHAN" | jq -r '.arn // empty' 2>/dev/null || true)
KEY=$(echo "$CHAN" | jq -r '.streamKey // empty' 2>/dev/null || true)
[ -z "$ARN" ] || [ -z "$KEY" ] && { bad "channel create failed: $CHAN"; SUMMARY="FAIL: create"; exit 1; }
ARN_ENC=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
ok "arn=$ARN"

hdr "3. encode + start WHIP publish"
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  rm -f /tmp/disc-pub.ivf /tmp/disc-pub.log /tmp/disc-republish.log
  ffmpeg -hide_banner -loglevel error -y -f lavfi \
    -i 'testsrc2=size=640x360:rate=30' -t $PUBLISH_SECS \
    -c:v libvpx -b:v 500k -deadline realtime /tmp/disc-pub.ivf
" >/dev/null 2>&1
IVF=$(kubectl -n "$NS" exec "$WCLI" -- stat -c '%s' /tmp/disc-pub.ivf 2>/dev/null | tr -d ' \r\n' || echo 0)
[ "${IVF:-0}" -lt 1000 ] && { bad "ivf encode failed"; SUMMARY="FAIL: ivf"; exit 1; }
ok "encoded ${IVF} bytes"

kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  nohup wcli publish \
    --url 'http://$SFU0_IP:3001/api/channels/$ARN_ENC/whip' \
    --stream-key '$KEY' \
    --file /tmp/disc-pub.ivf \
    >/tmp/disc-pub.log 2>&1 &
" >/dev/null 2>&1
ok "wcli publish launched"

hdr "4. wait for producer + grab participantId"
PARTICIPANT=""
for i in $(seq 1 10); do
  PRODS=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS --max-time 3 \
    "http://$SFU0_IP:3001/api/channels/$ARN_ENC/producers" \
    -H "Authorization: Bearer $ADMIN_TOKEN" 2>/dev/null || echo '[]')
  COUNT=$(echo "$PRODS" | jq 'length' 2>/dev/null || echo 0)
  if [ "${COUNT:-0}" -ge 1 ]; then
    PARTICIPANT=$(echo "$PRODS" | jq -r '[.[] | select(.isPiped==false)][0].participantId // empty' 2>/dev/null)
    [ -n "$PARTICIPANT" ] && break
  fi
  sleep 1
done
if [ -z "$PARTICIPANT" ]; then
  bad "no producer / participantId after 10s"
  kubectl -n "$NS" exec "$WCLI" -- tail -20 /tmp/disc-pub.log 2>/dev/null || true
  SUMMARY="FAIL: publish never landed"; exit 1
fi
ok "producer active, participantId=$PARTICIPANT"
PID_ENC=$(printf '%s' "$PARTICIPANT" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")

hdr "5. DELETE /api/admin/channels/:arn/participants/:participantId"
DISC=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -o /tmp/disc-resp.json -w '%{http_code}' \
  -X DELETE "http://$SFU0_IP:3001/api/admin/channels/$ARN_ENC/participants/$PID_ENC" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"reason":"e2e validate-disconnect-participant"}' 2>/dev/null || echo '000')
DBODY=$(kubectl -n "$NS" exec "$WCLI" -- cat /tmp/disc-resp.json 2>/dev/null || echo '')
case "$DISC" in
  200|204) ok "admin DELETE returned $DISC (body=$DBODY)" ;;
  404)     bad "admin endpoint not mounted (404) — disconnect.js wired into router?"; SUMMARY="FAIL: admin endpoint 404"; exit 1 ;;
  401|403) bad "admin DELETE returned $DISC — auth wrong"; SUMMARY="FAIL: admin auth"; exit 1 ;;
  *)       bad "admin DELETE returned $DISC (body=$DBODY)"; SUMMARY="FAIL: unexpected $DISC"; exit 1 ;;
esac

hdr "6. assert producer is gone within ${DISCONNECT_BUDGET}s"
GONE=0
for i in $(seq 1 "$DISCONNECT_BUDGET"); do
  PRODS=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS --max-time 3 \
    "http://$SFU0_IP:3001/api/channels/$ARN_ENC/producers" \
    -H "Authorization: Bearer $ADMIN_TOKEN" 2>/dev/null || echo '[]')
  LIVE=$(echo "$PRODS" | jq "[.[] | select(.isPiped==false and .participantId==\"$PARTICIPANT\")] | length" 2>/dev/null || echo 0)
  if [ "${LIVE:-0}" -eq 0 ]; then GONE=1; break; fi
  sleep 1
done
if [ "$GONE" -eq 1 ]; then
  ok "participant ejected (producer gone within ${i}s)"
else
  bad "producer still present after ${DISCONNECT_BUDGET}s"
  SUMMARY="FAIL: producer did not disappear after disconnect"; exit 1
fi

# Stop the original wcli publish (its transport is closed; client may be looping)
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c \
  "pkill -f 'wcli publish' 2>/dev/null; true" >/dev/null 2>&1

hdr "7. re-publish should succeed (slot freed)"
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  nohup wcli publish \
    --url 'http://$SFU0_IP:3001/api/channels/$ARN_ENC/whip' \
    --stream-key '$KEY' \
    --file /tmp/disc-pub.ivf \
    >/tmp/disc-republish.log 2>&1 &
" >/dev/null 2>&1
REPUB_OK=0
for i in $(seq 1 8); do
  PRODS=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS --max-time 3 \
    "http://$SFU0_IP:3001/api/channels/$ARN_ENC/producers" \
    -H "Authorization: Bearer $ADMIN_TOKEN" 2>/dev/null || echo '[]')
  COUNT=$(echo "$PRODS" | jq '[.[] | select(.isPiped==false)] | length' 2>/dev/null || echo 0)
  if [ "${COUNT:-0}" -ge 1 ]; then REPUB_OK=1; break; fi
  sleep 1
done
if [ "$REPUB_OK" -eq 1 ]; then
  ok "re-publish succeeded"
else
  bad "re-publish failed after 8s"
  kubectl -n "$NS" exec "$WCLI" -- tail -20 /tmp/disc-republish.log 2>/dev/null || true
  SUMMARY="FAIL: re-publish blocked after disconnect"; exit 1
fi

hdr "summary"
if [ "$FAILC" -eq 0 ]; then
  printf "  ${G}✅ DISCONNECT-PARTICIPANT WORKS${N}  pass=%d fail=%d\n" "$PASSC" "$FAILC"
  SUMMARY="PASS: admin DELETE ejected $PARTICIPANT, re-publish freed"
  exit 0
else
  printf "  ${R}✗ DISCONNECT FAILED${N}  pass=%d fail=%d\n" "$PASSC" "$FAILC"
  SUMMARY="FAIL: DisconnectParticipant did not behave as spec"
  exit 1
fi
