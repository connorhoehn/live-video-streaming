#!/usr/bin/env bash
# End-to-end HLS validation via the wcli-WHIP pattern (K9 rewrite 2026-05-13).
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
  -d '{"name":"validate-hls"}' 2>/dev/null)
ARN=$(echo "$CHAN" | jq -r '.arn // empty')
KEY=$(echo "$CHAN" | jq -r '.streamKey // empty')
[ -z "$ARN" ] || [ -z "$KEY" ] && { bad "channel create failed: $CHAN"; exit 1; }
ARN_ENC=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
ok "arn=$ARN"

hdr "3. wcli WHIP publish"
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  rm -f /tmp/validate-hls.ivf /tmp/validate-hls-pub.log
  ffmpeg -hide_banner -loglevel error -y -f lavfi \
    -i 'testsrc2=size=320x240:rate=15' -t $((PUBLISH_SECS + 5)) \
    -c:v libvpx -b:v 200k -deadline realtime /tmp/validate-hls.ivf 2>/dev/null
  nohup wcli publish \
    --url 'http://$SFU0_IP:3001/api/channels/$ARN_ENC/whip' \
    --stream-key '$KEY' --file /tmp/validate-hls.ivf \
    </dev/null >>/tmp/validate-hls-pub.log 2>&1 &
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

hdr "4. wait for HLS playlist (DTLS + tick loop ~3-5s after producer)"
PLAYLIST=""
for i in $(seq 1 "$PLAYLIST_WAIT_SECS"); do
  HTTP=$(kubectl -n "$NS" exec "$WCLI" -- \
    curl -sS -o /tmp/playlist.m3u8 -w '%{http_code}' \
    -H "Authorization: Bearer $ADMIN_TOKEN" \
    "http://$SFU0_IP:3001/api/channels/$ARN_ENC/hls/playlist.m3u8" 2>/dev/null || echo "000")
  PLAYLIST=$(kubectl -n "$NS" exec "$WCLI" -- cat /tmp/playlist.m3u8 2>/dev/null || true)
  # HLS muxer can return 200 with an empty playlist while warming up.
  # We require at least one segment line, not just #EXTM3U.
  if [ "$HTTP" = "200" ] && echo "$PLAYLIST" | grep -qE '\.(ts|m4s)$'; then
    break
  fi
  sleep 1
done
if ! echo "$PLAYLIST" | grep -qE '\.(ts|m4s)$'; then
  bad "playlist did not contain any segment after ${PLAYLIST_WAIT_SECS}s"
  printf '%s\n' "$PLAYLIST" | head -10 | sed 's/^/    /'
  exit 1
fi
ok "playlist contains segment line"

hdr "5. fetch first segment"
SEG=$(echo "$PLAYLIST" | grep -E '\.(ts|m4s)$' | head -1)
SIZE=$(kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  curl -sS -o /tmp/seg.bin -w '%{size_download}' \
    -H 'Authorization: Bearer $ADMIN_TOKEN' \
    'http://$SFU0_IP:3001/api/channels/$ARN_ENC/hls/$SEG' 2>/dev/null
" 2>/dev/null | tr -d ' \r\n')
if [ "${SIZE:-0}" -gt 0 ]; then
  ok "segment downloaded: $SIZE bytes ($SEG)"
else
  bad "segment download was empty"
  exit 1
fi

# hub#1354 / hub#1356 — sustained-HLS check. The original validate-hls.sh
# bug class was "first segment exists; assume success." The hub#1354
# regression — ffmpeg stops rolling segments after seg_00000.ts — was
# invisible to that contract. This block waits 10s and asserts:
#   (a) #EXT-X-MEDIA-SEQUENCE has advanced past 0
#   (b) at least 3 distinct segment filenames are referenced in the playlist
# Either assertion fires on a stuck muxer.
hdr "6. sustained HLS (hub#1354 regression guard)"
INITIAL_SEQ=$(echo "$PLAYLIST" | grep '^#EXT-X-MEDIA-SEQUENCE:' | sed 's/^#EXT-X-MEDIA-SEQUENCE://' | tr -d ' \r')
note "initial MEDIA-SEQUENCE: ${INITIAL_SEQ:-(missing)}"
SUSTAIN_SECS=${HLS_SUSTAIN_SECS:-10}
sleep "$SUSTAIN_SECS"
kubectl -n "$NS" exec "$WCLI" -- curl -sS --max-time 4 \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  "http://$SFU0_IP:3001/api/channels/$ARN_ENC/hls/playlist.m3u8" -o /tmp/playlist2.m3u8 >/dev/null 2>&1
PLAYLIST2=$(kubectl -n "$NS" exec "$WCLI" -- cat /tmp/playlist2.m3u8 2>/dev/null || true)
LATER_SEQ=$(echo "$PLAYLIST2" | grep '^#EXT-X-MEDIA-SEQUENCE:' | sed 's/^#EXT-X-MEDIA-SEQUENCE://' | tr -d ' \r')
SEG_COUNT=$(echo "$PLAYLIST2" | grep -cE '\.(ts|m4s)$' || echo 0)
note "after ${SUSTAIN_SECS}s: MEDIA-SEQUENCE=${LATER_SEQ:-(missing)}  distinct segs in window=${SEG_COUNT}"

if [ -z "$INITIAL_SEQ" ] || [ -z "$LATER_SEQ" ]; then
  bad "MEDIA-SEQUENCE header missing — playlist malformed"
  printf '%s\n' "$PLAYLIST2" | head -10 | sed 's/^/    /'
  exit 1
fi
if [ "$LATER_SEQ" -gt "$INITIAL_SEQ" ]; then
  ok "MEDIA-SEQUENCE advanced: $INITIAL_SEQ → $LATER_SEQ"
else
  bad "MEDIA-SEQUENCE did NOT advance in ${SUSTAIN_SECS}s (stayed at $INITIAL_SEQ) — ffmpeg likely wedged (hub#1354)"
  exit 1
fi
if [ "${SEG_COUNT:-0}" -ge 3 ]; then
  ok "at least 3 segs in window: $SEG_COUNT"
else
  bad "fewer than 3 segs after ${SUSTAIN_SECS}s (got ${SEG_COUNT}) — segment rolling is too slow or stalled"
  exit 1
fi

hdr "summary"
printf "${G}all %d checks passed${N}\n" "$PASSC"
exit 0
