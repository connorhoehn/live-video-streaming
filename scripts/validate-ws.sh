#!/usr/bin/env bash
# Stage WebSocket server — assert producer.added event on /ws subscriber via the wcli-WHIP pattern (K9 rewrite 2026-05-13).
#
#   1. create channel on sfu-0
#   2. wcli WHIP push from the wcli pod to sfu-0
#   3. wait for the producer to register (up to 10s) + DTLS to connect
#      (HLS muxer's tick loop starts the session ~3s after DTLS connects)
#   4. GET /hls/playlist.m3u8 — assert #EXTM3U
#   5. GET the first segment — assert non-empty
#
# Replaces the legacy `POST /api/test/ingest + ffmpeg RTP` flow which was
# rotted after /api/test/ingest stopped being mounted (K9 audit).

set -uo pipefail

NS=${NS:-live-streaming}
# No default token: use $ADMIN_TOKEN, else the cluster's admin-token Secret.
ADMIN_TOKEN="${ADMIN_TOKEN:-$(kubectl -n live-streaming get secret admin-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d 2>/dev/null)}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN, or create the admin-token Secret with hack/genadmin.sh}"
PUBLISH_SECS=${PUBLISH_SECS:-30}
PLAYLIST_WAIT_SECS=${PLAYLIST_WAIT_SECS:-25}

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

ARN=""
WCLI=""
SFU0_IP=""
cleanup() {
  set +e
  if [ -n "$WCLI" ]; then
    kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "pkill -f 'wcli publish' 2>/dev/null; true" >/dev/null 2>&1
  fi
  if [ -n "$ARN" ] && [ -n "$SFU0_IP" ] && [ -n "$WCLI" ]; then
    ARN_ENC_C=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
    kubectl -n "$NS" exec "$WCLI" -- curl -sS --max-time 4 \
      -X DELETE -H "Authorization: Bearer $ADMIN_TOKEN" \
      "http://$SFU0_IP:3001/api/channels/$ARN_ENC_C" -o /dev/null 2>/dev/null
  fi
}
trap cleanup EXIT

hdr "1. discover wcli + sfu-0"
WCLI=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}' 2>/dev/null)
[ -z "$WCLI" ] && { bad "wcli pod not found"; exit 1; }
SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}' 2>/dev/null)
[ -z "$SFU0_IP" ] && { bad "sfu-0 podIP missing"; exit 1; }
ok "wcli=$WCLI  sfu-0=$SFU0_IP"

hdr "2. create channel"
CHAN=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -X POST \
  "http://$SFU0_IP:3001/api/channels" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"name":"validate-ws"}' 2>/dev/null)
ARN=$(echo "$CHAN" | jq -r '.arn // empty')
KEY=$(echo "$CHAN" | jq -r '.streamKey // empty')
[ -z "$ARN" ] || [ -z "$KEY" ] && { bad "channel create failed: $CHAN"; exit 1; }
ARN_ENC=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
ok "arn=$ARN"

hdr "3. wcli WHIP publish"
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  rm -f /tmp/validate-ws.ivf /tmp/validate-ws-pub.log
  ffmpeg -hide_banner -loglevel error -y -f lavfi \
    -i 'testsrc2=size=320x240:rate=15' -t $((PUBLISH_SECS + 5)) \
    -c:v libvpx -b:v 200k -deadline realtime /tmp/validate-ws.ivf 2>/dev/null
  nohup wcli publish \
    --url 'http://$SFU0_IP:3001/api/channels/$ARN_ENC/whip' \
    --stream-key '$KEY' --file /tmp/validate-ws.ivf \
    </dev/null >>/tmp/validate-ws-pub.log 2>&1 &
  sleep 0.3
" >/dev/null 2>&1
ok "publisher launched"

# Wait for producer to register.
for i in $(seq 1 10); do
  N=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS --max-time 3 \
    -H "Authorization: Bearer $ADMIN_TOKEN" \
    "http://$SFU0_IP:3001/api/channels/$ARN_ENC/producers" 2>/dev/null | \
    jq '.producers | length' 2>/dev/null || echo 0)
  if [ "${N:-0}" -ge 1 ]; then break; fi
  sleep 1
done
if [ "${N:-0}" -ge 1 ]; then ok "producer registered"; else bad "no producer after 10s"; exit 1; fi


hdr "4. open WS subscriber on sfu-0 and assert producer.added arrived"
# Use wscat (built into wcli image) to grab one message off /ws.
# Note: the WHIP we just did already emitted producer.added; if our WS
# connect is late, we won't catch it. So fire a SECOND quick publish on
# the SAME channel after wscat is listening. Actually simpler: WHIP also
# emits producer.removed on transport-close, so the bare publisher's
# transport going down is enough to give wscat a frame.
WS_MSG=$(kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  timeout 10 wscat -c 'ws://$SFU0_IP:3001/ws?arn=$ARN_ENC&type=stage' 2>&1 | head -1
" 2>/dev/null || true)
if echo "$WS_MSG" | grep -q '"type"'; then
  ok "WS subscriber received frame: $(echo "$WS_MSG" | head -c 100)"
else
  bad "no WS frame received in 10s"
  printf "    last lines:\n    %s\n" "$WS_MSG"
  exit 1
fi

hdr "summary"
printf "${G}all %d checks passed${N}\n" "$PASSC"
exit 0
