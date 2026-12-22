#!/usr/bin/env bash
# Validate that the post-segment ID3 remux pipeline (hub#148) produces
# segments whose mpegts contains an ID3 data stream. This is the
# server-side half of the verification gap noted in hub#153 — it does
# NOT exercise an actual IVS Player (that requires a browser); it
# confirms the encoder side of the chain is correct so any remaining
# integration failure is on the player side.
#
# Method:
#   1. Pick a Tilt-up SFU pod, find the wcli driver pod.
#   2. Create a channel; start a wcli WHIP publish so HLS begins muxing.
#   3. Wait for `seg_00000.ts` to land in /tmp/hls/<arn>/s-*/.
#   4. POST a known payload to /api/channels/<arn>/timed-metadata.
#   5. Wait for the NEXT segment (seg_NNNNN.ts where NNNNN > the one we
#      just observed); ffprobe it for an ID3 / data stream containing
#      our payload string.
#   6. Pass iff ffprobe finds the payload bytes in a non-video,
#      non-audio stream of the segment.
#
# Requires: HLS_INBAND_METADATA_ENABLED=true on the SFU pods. Otherwise
# the encoder skips the remux and the test will fail to find the ID3.

set -euo pipefail

NS=${NS:-live-streaming}
# No default token: use $ADMIN_TOKEN, else the cluster's admin-token Secret.
ADMIN_TOKEN="${ADMIN_TOKEN:-$(kubectl -n live-streaming get secret admin-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d 2>/dev/null)}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN, or create the admin-token Secret with hack/genadmin.sh}"
PUBLISH_SECS=${PUBLISH_SECS:-60}
SEG_WAIT_SECS=${SEG_WAIT_SECS:-20}
PAYLOAD=${PAYLOAD:-"validate-inband-${RANDOM}"}

if [ -t 1 ]; then
  G='\033[32m'; R='\033[31m'; Y='\033[33m'; B='\033[36m'; D='\033[2m'; N='\033[0m'
else
  G= R= Y= B= D= N=
fi
PASSC=0
FAILC=0
ok()   { printf "  ${G}✓${N} %s\n" "$1"; PASSC=$((PASSC+1)); }
bad()  { printf "  ${R}✗${N} %s\n" "$1"; FAILC=$((FAILC+1)); }
note() { printf "  ${D}%s${N}\n" "$1"; }
hdr()  { printf "\n${B}== %s ==${N}\n" "$1"; }

if ! command -v kubectl >/dev/null 2>&1; then
  echo "ERROR: kubectl not in PATH"; exit 2
fi
if ! command -v jq >/dev/null 2>&1; then
  echo "ERROR: jq not in PATH"; exit 2
fi

WCLI=""
SFU_POD=""
ARN=""
SUMMARY="(no summary)"

cleanup() {
  set +e
  hdr "cleanup"
  if [ -n "$WCLI" ]; then
    kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c \
      "pkill -f 'wcli publish' 2>/dev/null; pkill -f 'ffmpeg.*inband' 2>/dev/null; true" \
      >/dev/null 2>&1 || true
  fi
  if [ -n "$ARN" ] && [ -n "$SFU_POD" ]; then
    arn_enc=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
    SFU_IP=$(kubectl -n "$NS" get pod "$SFU_POD" -o jsonpath='{.status.podIP}' 2>/dev/null || true)
    [ -n "$SFU_IP" ] && kubectl -n "$NS" exec "$WCLI" -- \
      curl -sS --max-time 4 -X DELETE \
      "http://$SFU_IP:3001/api/channels/$arn_enc" \
      -H "Authorization: Bearer $ADMIN_TOKEN" -o /dev/null >/dev/null 2>&1 || true
  fi
  printf "\n${B}== final ==${N}\n  %s\n" "$SUMMARY"
}
trap cleanup EXIT

hdr "1. discover wcli + sfu pods"
WCLI=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
[ -z "$WCLI" ] && { bad "wcli pod not found"; SUMMARY="FAIL: wcli missing"; exit 1; }
SFU_POD=$(kubectl -n "$NS" get pod -l app=sfu -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
[ -z "$SFU_POD" ] && { bad "sfu pod not found"; SUMMARY="FAIL: sfu missing"; exit 1; }
SFU_IP=$(kubectl -n "$NS" get pod "$SFU_POD" -o jsonpath='{.status.podIP}' 2>/dev/null)
ok "wcli=$WCLI sfu=$SFU_POD ($SFU_IP)"

hdr "2. confirm HLS_INBAND_METADATA_ENABLED on the sfu pod"
INBAND=$(kubectl -n "$NS" exec "$SFU_POD" -- /bin/sh -c 'echo "$HLS_INBAND_METADATA_ENABLED"' 2>/dev/null | tr -d '\r\n')
if [ "$INBAND" != "true" ]; then
  bad "HLS_INBAND_METADATA_ENABLED is '$INBAND' on $SFU_POD; expected 'true'"
  SUMMARY="FAIL: env flag off — script can't validate the remux pipe"
  exit 1
fi
ok "HLS_INBAND_METADATA_ENABLED=true"

# In-band ID3 remix (Id3SegmentInjector) only works on MPEG-TS segments.
# When HLS_LOW_LATENCY=true the muxer emits fMP4 (.m4s) and ID3 injection
# silently no-ops. Require mpegts mode here. K7+K11+K12 verification.
LL=$(kubectl -n "$NS" exec "$SFU_POD" -- /bin/sh -c 'echo "$HLS_LOW_LATENCY"' 2>/dev/null | tr -d '\r\n')
if [ "$LL" = "true" ]; then
  bad "$SFU_POD has HLS_LOW_LATENCY=true — incompatible with in-band ID3 (requires mpegts segments). Set HLS_LOW_LATENCY=false on the StatefulSet and roll."
  exit 1
fi
ok "HLS_LOW_LATENCY=false (mpegts segments)"

hdr "3. create channel"
CHAN=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -X POST \
  "http://$SFU_IP:3001/api/channels" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"name":"validate-inband-metadata"}' 2>/dev/null || true)
ARN=$(echo "$CHAN" | jq -r '.arn // empty')
KEY=$(echo "$CHAN" | jq -r '.streamKey // empty')
[ -z "$ARN" ] && { bad "channel create failed: $CHAN"; SUMMARY="FAIL: channel create"; exit 1; }
ARN_ENC=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
ok "arn=$ARN"

hdr "4. start wcli WHIP publish"
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  rm -f /tmp/inband-pub.ivf /tmp/inband-pub.log
  ffmpeg -hide_banner -loglevel error -y -f lavfi \
    -i 'testsrc2=size=640x360:rate=30' \
    -t $PUBLISH_SECS \
    -c:v libvpx -b:v 500k -deadline realtime \
    /tmp/inband-pub.ivf
" >/dev/null 2>&1
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  nohup wcli publish \
    --url 'http://$SFU_IP:3001/api/channels/$ARN_ENC/whip' \
    --stream-key '$KEY' \
    --file /tmp/inband-pub.ivf \
    >/tmp/inband-pub.log 2>&1 &
" >/dev/null 2>&1
ok "wcli publishing"

hdr "5. wait for first HLS segment"
# HLS muxer is lazy-started — the first GET /hls/playlist.m3u8 triggers
# `hlsMuxer.ensureChannel(arn)` (see src/api/channels/hls.js). Without
# this kick the segment directory never gets created. ensureChannel
# itself is a no-op if the publisher's WebRTC transport isn't yet
# `connected` (HLS skips dead/connecting producers); so we retry on
# each loop iteration until a segment actually lands. K7 fix 2026-05-13.
# Each session writes to its own s-* directory under the channel's.
SEG_DIR_REMOTE="/tmp/hls/$(printf '%s' "$ARN" | sed 's|[:/]|_|g')/s-*"
FIRST_SEG=""
for i in $(seq 1 "$SEG_WAIT_SECS"); do
  # Each iteration: re-kick HLS (cheap — ensureChannel is idempotent).
  kubectl -n "$NS" exec "$WCLI" -- curl -sS -o /dev/null \
    -H "Authorization: Bearer $ADMIN_TOKEN" \
    "http://$SFU_IP:3001/api/channels/$ARN_ENC/hls/playlist.m3u8" >/dev/null 2>&1 || true
  FIRST_SEG=$(kubectl -n "$NS" exec "$SFU_POD" -- /bin/sh -c \
    "ls $SEG_DIR_REMOTE/seg_*.ts 2>/dev/null | head -1" | tr -d '\r\n' || true)
  [ -n "$FIRST_SEG" ] && break
  sleep 1
done
[ -z "$FIRST_SEG" ] && { bad "no segment after ${SEG_WAIT_SECS}s"; SUMMARY="FAIL: HLS not producing"; exit 1; }
note "first segment: $FIRST_SEG"
FIRST_NUM=$(echo "$FIRST_SEG" | sed -E 's/.*seg_0*([0-9]+)\.ts/\1/')

hdr "6. POST timed-metadata payload='$PAYLOAD'"
RESP=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -X POST \
  "http://$SFU_IP:3001/api/channels/$ARN_ENC/timed-metadata" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d "{\"payload\":\"$PAYLOAD\"}" 2>/dev/null || true)
echo "$RESP" | jq -e '.ok == true' >/dev/null 2>&1 \
  && ok "metadata enqueued (id=$(echo "$RESP" | jq -r '.id'))" \
  || { bad "POST failed: $RESP"; SUMMARY="FAIL: timed-metadata POST"; exit 1; }

hdr "7. wait for next segment + ffprobe for ID3 payload"
NEXT_SEG=""
for i in $(seq 1 "$SEG_WAIT_SECS"); do
  CANDS=$(kubectl -n "$NS" exec "$SFU_POD" -- /bin/sh -c \
    "ls $SEG_DIR_REMOTE/seg_*.ts 2>/dev/null" | tr -d '\r' || true)
  for c in $CANDS; do
    n=$(echo "$c" | sed -E 's/.*seg_0*([0-9]+)\.ts/\1/')
    if [ "$n" -gt "$FIRST_NUM" ]; then NEXT_SEG="$c"; break; fi
  done
  [ -n "$NEXT_SEG" ] && break
  sleep 1
done
[ -z "$NEXT_SEG" ] && { bad "no follow-up segment"; SUMMARY="FAIL: encoder didn't roll a new segment"; exit 1; }
note "next segment: $NEXT_SEG"

# Run ffprobe on the segment, grep the streams + their payloads for our marker.
PROBE=$(kubectl -n "$NS" exec "$SFU_POD" -- /bin/sh -c \
  "ffprobe -v error -show_entries 'stream=codec_type,codec_name,index' -show_packets -select_streams d -of json '$NEXT_SEG' 2>/dev/null" || true)
HAS_DATA=$(echo "$PROBE" | jq '[.streams[]? | select(.codec_type == "data")] | length' 2>/dev/null || echo 0)

# Also a binary scan for the literal payload bytes — robust against
# ffprobe schema variations across versions.
BINSCAN=$(kubectl -n "$NS" exec "$SFU_POD" -- /bin/sh -c \
  "grep -ac '$PAYLOAD' '$NEXT_SEG' 2>/dev/null" | tr -d '\r\n' || echo 0)

if [ "${HAS_DATA:-0}" -ge 1 ]; then
  ok "segment carries ${HAS_DATA} data stream(s)"
else
  bad "segment has no data streams (ffprobe -show_entries)"
fi
if [ "${BINSCAN:-0}" -ge 1 ]; then
  ok "segment binary contains payload bytes ('$PAYLOAD')"
else
  bad "segment binary does NOT contain payload bytes — ffmpeg recipe likely wrong"
fi

if [ "$FAILC" -gt 0 ]; then
  SUMMARY="FAIL: $FAILC checks failed (likely ffmpeg-recipe issue; see hub#153)"
  exit 1
fi
SUMMARY="PASS: ID3 payload landed in segment '$NEXT_SEG'"
exit 0
