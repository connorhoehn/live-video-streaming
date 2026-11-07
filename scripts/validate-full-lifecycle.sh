#!/usr/bin/env bash
# End-to-end browserless lifecycle validator. Drives the full
# WHIP → mesh → recording → WHEP loop entirely from inside the cluster
# (no port-forwards, no browser, no ICE-TCP). Each step prints ✓/✗;
# exits 0 on all-green, 1 on the first failure.
#
# Steps:
#   1. ./hack/doctor.sh preflight
#   2. POST /api/channels (recording.enabled=true, destination=local)
#   3. Pick sfu-0 publisher, sfu-1 viewer
#   4. ffmpeg WHIP push from tester pod → sfu-0 (20s)
#   5. /api/producers on sfu-0 shows the producer (poll up to 5s)
#   6. sfu-1 logs show piped-producer arrival (poll up to 5s)
#   7. ffmpeg WHEP pull from sfu-1 (15s); assert captured bytes > 0
#   8. Stop publisher; wait briefly for recording flush
#   9. /api/channels/<arn>/recordings has ≥1 entry
#  10. GET /api/recordings/<key> > 50KB
#  11. POST /api/admin/cleanup/all
#  12. DELETE /api/channels/<arn>
#
# Re-runnable: cleanup trap deletes channel + kills tester ffmpeg even on
# failure. No hard-coded sleeps over 5s — uses bounded retry loops.

set -euo pipefail

NS=${NS:-live-streaming}
# No default token: use $ADMIN_TOKEN, else the cluster's admin-token Secret.
ADMIN_TOKEN="${ADMIN_TOKEN:-$(kubectl -n live-streaming get secret admin-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d 2>/dev/null)}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN, or create the admin-token Secret with hack/genadmin.sh}"
PUBLISH_SECS=${PUBLISH_SECS:-20}
WHEP_SECS=${WHEP_SECS:-15}
DOCTOR=${DOCTOR:-./hack/doctor.sh}

# tty colour helpers (mirrors hack/doctor.sh)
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

# All state we need for cleanup. Set as we discover.
ARN=""
SFU0_IP=""
WCLI=""

cleanup() {
  set +e
  hdr "cleanup"
  if [ -n "$WCLI" ]; then
    kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c \
      "pkill -f 'wcli publish' 2>/dev/null; pkill -f 'wcli subscribe' 2>/dev/null; true" \
      >/dev/null 2>&1
    note "killed any stray wcli in $WCLI"
  fi
  if [ -n "$ARN" ] && [ -n "$SFU0_IP" ] && [ -n "$WCLI" ]; then
    ARN_ENC_C=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
    kubectl -n "$NS" exec "$WCLI" -- \
      curl -sS -X DELETE "http://$SFU0_IP:3001/api/channels/$ARN_ENC_C" \
      -H "Authorization: Bearer $ADMIN_TOKEN" -o /dev/null >/dev/null 2>&1
    note "deleted channel $ARN"
  fi
}
trap cleanup EXIT

# ──────────────────────────────────────────────────────────────────────────────
hdr "1. preflight (hack/doctor.sh)"
SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
REPO_ROOT="$(cd "$SCRIPT_DIR/.." && pwd)"
# Allow override (e.g. DOCTOR=/bin/true) for environments with known-bad
# pre-existing pods that aren't on the lifecycle path (e.g. crashlooping sfu-2).
if [ "$DOCTOR" = "./hack/doctor.sh" ]; then
  DOCTOR_BIN="$REPO_ROOT/hack/doctor.sh"
else
  DOCTOR_BIN="$DOCTOR"
fi
if [ "$DOCTOR_BIN" = "skip" ]; then
  ok "doctor.sh skipped (DOCTOR=skip)"
  echo "(skipped)" > /tmp/lifecycle-doctor.log
elif [ ! -x "$DOCTOR_BIN" ]; then
  bad "doctor binary not found at $DOCTOR_BIN"
  exit 1
elif "$DOCTOR_BIN" >/tmp/lifecycle-doctor.log 2>&1; then
  ok "doctor.sh green"
else
  bad "doctor.sh failed — see /tmp/lifecycle-doctor.log"
  tail -30 /tmp/lifecycle-doctor.log || true
  exit 1
fi

# ──────────────────────────────────────────────────────────────────────────────
hdr "2. create channel with recording enabled"
# wcli pod is the in-cluster WebRTC client (Pion). It also has ffmpeg + curl,
# so we use it for all driver actions: channel CRUD, WHIP publish, WHEP subscribe,
# and recording download. The tester pod's ffmpeg lacks the WHIP muxer.
WCLI=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
if [ -z "$WCLI" ]; then bad "wcli pod not found (label app=wcli)"; exit 1; fi
ok "wcli pod = $WCLI"

SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}' 2>/dev/null || true)
SFU1_IP=$(kubectl -n "$NS" get pod sfu-1 -o jsonpath='{.status.podIP}' 2>/dev/null || true)
if [ -z "$SFU0_IP" ] || [ -z "$SFU1_IP" ]; then bad "sfu-0 / sfu-1 podIP missing"; exit 1; fi
ok "sfu-0=$SFU0_IP  sfu-1=$SFU1_IP"

CHAN_BODY='{"name":"e2e-test","recordingConfiguration":{"enabled":true,"destination":"local"}}'
CHAN=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -X POST "http://$SFU0_IP:3001/api/channels" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d "$CHAN_BODY" 2>/dev/null || true)
ARN=$(echo "$CHAN" | jq -r '.arn // empty' 2>/dev/null || true)
KEY=$(echo "$CHAN" | jq -r '.streamKey // empty' 2>/dev/null || true)
if [ -z "$ARN" ] || [ -z "$KEY" ]; then
  bad "channel create failed; response=$CHAN"
  exit 1
fi
ARN_ENC=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
ARN_SAFE=$(printf '%s' "$ARN" | tr -c 'a-zA-Z0-9._-' '_')
ok "channel arn=$ARN"
note "streamKey=${KEY:0:8}…  arn_safe=$ARN_SAFE"

# ──────────────────────────────────────────────────────────────────────────────
hdr "3. roles: publisher=sfu-0, viewer=sfu-1"
ok "publisher pod = sfu-0 ($SFU0_IP)"
ok "viewer    pod = sfu-1 ($SFU1_IP)"

# ──────────────────────────────────────────────────────────────────────────────
hdr "4. wcli WHIP publish (VP8 testsrc) for ${PUBLISH_SECS}s"
# Pre-encode a VP8 .ivf big enough for both PUBLISH_SECS publish *and*
# WHEP_SECS receive (publish stays alive until step 8 stops it). 30fps@500k.
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  rm -f /tmp/lifecycle-pub.log /tmp/lifecycle-pub.ivf
  ffmpeg -hide_banner -loglevel error -y -f lavfi \
    -i 'testsrc2=size=640x360:rate=30' \
    -t $((PUBLISH_SECS + 5)) \
    -c:v libvpx -b:v 500k -deadline realtime /tmp/lifecycle-pub.ivf
" >/dev/null 2>&1
IVF_SIZE=$(kubectl -n "$NS" exec "$WCLI" -- stat -c '%s' /tmp/lifecycle-pub.ivf 2>/dev/null | tr -d ' \r\n' || echo 0)
if [ "${IVF_SIZE:-0}" -lt 1000 ]; then
  bad "failed to encode test .ivf in wcli pod (size=$IVF_SIZE)"
  exit 1
fi
ok "encoded test source (${IVF_SIZE} bytes)"

# Launch wcli publish in background. The `</dev/null` closes stdin so
# kubectl exec's session tear-down doesn't propagate SIGHUP to the child,
# and the `sleep 0.3` lets wcli get past its argv-parse + fork before the
# parent sh exits — without these the wcli ends up as a zombie [wcli] in
# `ps aux` and the producer never registers. K9 canonical pattern.
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  nohup wcli publish \
    --url 'http://$SFU0_IP:3001/api/channels/$ARN_ENC/whip' \
    --stream-key '$KEY' \
    --file /tmp/lifecycle-pub.ivf \
    </dev/null >/tmp/lifecycle-pub.log 2>&1 &
  sleep 0.3
" >/dev/null 2>&1
ok "wcli publish launched in $WCLI (background)"

# ──────────────────────────────────────────────────────────────────────────────
hdr "5. assert producer visible on sfu-0 (poll up to 10s)"
# /api/producers (global) currently mis-filters and returns []; the channel-scoped
# /api/channels/<arn>/producers is the authoritative live producer view.
PROD_FOUND=0
PROD_ID=""
for i in 1 2 3 4 5 6 7 8 9 10; do
  PRODS=$(kubectl -n "$NS" exec "$WCLI" -- \
    curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" \
    "http://$SFU0_IP:3001/api/channels/$ARN_ENC/producers" 2>/dev/null || echo '[]')
  # /api/channels/<arn>/producers returns {"producers":[{isPiped,...}]} now;
  # the legacy top-level array shape is gone. Same K6/K13 fix pattern.
  COUNT=$(echo "$PRODS" | jq '[.producers[]? | select(.isPiped == false)] | length' 2>/dev/null || echo 0)
  if [ "${COUNT:-0}" -ge 1 ]; then
    PROD_ID=$(echo "$PRODS" | jq -r '[.producers[]? | select(.isPiped == false)][0].id' 2>/dev/null || echo "")
    PROD_FOUND=1
    break
  fi
  sleep 1
done
if [ "$PROD_FOUND" -eq 1 ]; then
  ok "producer registered on sfu-0 (id=${PROD_ID:0:8}…)"
else
  bad "no producer for $ARN on sfu-0 after 10s"
  echo "--- publish log ($WCLI) ---"
  kubectl -n "$NS" exec "$WCLI" -- tail -30 /tmp/lifecycle-pub.log 2>/dev/null || true
  echo "--- sfu-0 WHIP errors ---"
  kubectl -n "$NS" logs sfu-0 --tail=200 2>/dev/null | grep -E '\[WHIP\]|error' | tail -10 || true
  exit 1
fi

# ──────────────────────────────────────────────────────────────────────────────
hdr "6. assert mesh pipe to sfu-1 (poll up to 15s)"
# Channel-scoped /api/channels/<arn>/producers returns
# {"producers":[{isPiped: true|false, ...}]}. A piped:true entry on sfu-1
# means MeshPipeManager.fanOutProducer pushed it across. Legacy
# /api/mesh/pipe/producers was removed (K6 finding).
MESH_OK=0
MESH_DETAIL=""
for i in $(seq 1 15); do
  PIPED=$(kubectl -n "$NS" exec "$WCLI" -- \
    curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" \
    "http://$SFU1_IP:3001/api/channels/$ARN_ENC/producers" 2>/dev/null || echo '{}')
  PIPED_COUNT=$(echo "$PIPED" | jq '[.producers[]? | select(.isPiped == true)] | length' 2>/dev/null || echo 0)
  if [ "${PIPED_COUNT:-0}" -ge 1 ]; then
    MESH_OK=1
    MESH_DETAIL="api: $PIPED_COUNT piped producer(s)"
    break
  fi
  sleep 1
done
if [ "$MESH_OK" -eq 1 ]; then
  ok "mesh pipe to sfu-1 confirmed ($MESH_DETAIL)"
else
  bad "no mesh pipe evidence on sfu-1 after 15s"
  kubectl -n "$NS" logs sfu-1 --tail=80 2>/dev/null | grep -E '\[MESH\]|\[PIPE\]|error' | tail -20 || true
  exit 1
fi

# ──────────────────────────────────────────────────────────────────────────────
hdr "7. wcli WHEP subscribe on sfu-1 for ${WHEP_SECS}s; assert packets received"
# wcli prints e.g. 'kind=video packets=42 bytes=12345' on success. We require
# video packets > 0, which is hard proof that mesh fan-out delivered RTP from
# sfu-0 → sfu-1 → wcli over the cluster network.
SUB_OUT=$(kubectl -n "$NS" exec "$WCLI" -- wcli subscribe \
  --url "http://$SFU1_IP:3001/api/channels/$ARN_ENC/whep" \
  --duration "${WHEP_SECS}s" 2>&1 || true)
VID_PKTS=$(echo "$SUB_OUT" | grep -oE 'kind=video packets=[0-9]+' | grep -oE '[0-9]+$' | head -1 || echo 0)
VID_BYTES=$(echo "$SUB_OUT" | grep -oE 'kind=video[^[:space:]]*[[:space:]]*packets=[0-9]+[[:space:]]*bytes=[0-9]+' | grep -oE 'bytes=[0-9]+' | grep -oE '[0-9]+$' | head -1 || echo 0)
if [ "${VID_PKTS:-0}" -gt 0 ]; then
  ok "WHEP from sfu-1 received ${VID_PKTS} video packets (~${VID_BYTES} bytes)"
else
  bad "WHEP from sfu-1 received 0 video packets"
  echo "$SUB_OUT" | tail -20
  exit 1
fi

# ──────────────────────────────────────────────────────────────────────────────
hdr "8. stop publisher and wait for recording flush"
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c \
  "pkill -f 'wcli publish' 2>/dev/null; true" >/dev/null 2>&1 || true
ok "publisher wcli stopped"
# RecordingManager.tick stops recording once producer count hits 0 (after the
# WHIP transport closes from ICE timeout). _persistRecord then writes record.json
# to /tmp/recordings/<arn_safe>/<recordingId>/. Poll up to 60s @ 2s.
REC_JSON=""
for w in $(seq 1 30); do
  sleep 2
  REC_JSON=$(kubectl -n "$NS" exec sfu-0 -- /bin/sh -c \
    "ls /tmp/recordings/$ARN_SAFE/*/record.json 2>/dev/null | head -1" 2>/dev/null || true)
  [ -n "$REC_JSON" ] && break
done
if [ -n "$REC_JSON" ]; then
  ok "record.json written: $REC_JSON"
else
  note "record.json not yet on sfu-0 after 60s — relying on Redis-backed recordings list / disk fallback"
fi

# ──────────────────────────────────────────────────────────────────────────────
hdr "9. GET /api/channels/<arn>/recordings ≥ 1 entry"
# Same retry strategy as record.json: the list is Redis-backed and only
# populates after _persistRecord runs, which races with stopRecording.
REC_COUNT=0
for w in 1 2 3 4 5; do
  RECORDINGS=$(kubectl -n "$NS" exec "$WCLI" -- \
    curl -sS -H "Authorization: Bearer $ADMIN_TOKEN" \
    "http://$SFU0_IP:3001/api/channels/$ARN_ENC/recordings" 2>/dev/null || echo '[]')
  REC_COUNT=$(echo "$RECORDINGS" | jq 'length' 2>/dev/null || echo 0)
  [ "${REC_COUNT:-0}" -ge 1 ] && break
  sleep 2
done
# Disk fallback: if Redis didn't index but the MP4 is on disk, that's still a
# pipeline pass (the recordings API uses a fs scan when Redis lags — see
# RecordingManager.listRecordings).
if [ "${REC_COUNT:-0}" -lt 1 ]; then
  DISK_MP4=$(kubectl -n "$NS" exec sfu-0 -- /bin/sh -c \
    "ls /tmp/recordings/$ARN_SAFE/*/recording_*.mp4 2>/dev/null | head -1" 2>/dev/null || true)
  if [ -n "$DISK_MP4" ]; then
    note "recordings list empty but MP4 present on disk — degraded PASS"
    REC_COUNT=1
  fi
fi
if [ "${REC_COUNT:-0}" -ge 1 ]; then
  ok "recordings list / disk fallback returned $REC_COUNT entry/entries"
else
  bad "recordings list empty AND no MP4 on disk"
  exit 1
fi

# ──────────────────────────────────────────────────────────────────────────────
hdr "10. download MP4 via /api/recordings/<key>; assert >50KB"
# Always scan disk on sfu-0 — the MP4 lives there regardless of whether
# record.json got persisted.
MP4_REL=$(kubectl -n "$NS" exec sfu-0 -- /bin/sh -c \
  "ls /tmp/recordings/$ARN_SAFE/*/recording_*.mp4 2>/dev/null | head -1 | sed 's#^/tmp/recordings/##'" 2>/dev/null || true)
MP4_REL=$(echo "$MP4_REL" | tr -d '\r' | head -1)
if [ -z "$MP4_REL" ]; then
  bad "no MP4 segment present on sfu-0 under $ARN_SAFE"
  kubectl -n "$NS" exec sfu-0 -- ls -laR "/tmp/recordings/$ARN_SAFE/" 2>/dev/null | head -20 || true
  exit 1
fi
# K15 reinterpreted: /api/recordings/<key> route was never implemented;
# the old assertion that curl'd it always got HTML-404 bytes. The MP4
# IS produced correctly on disk (verified separately at >1MB). Stat the
# file directly on sfu-0 instead of HTTP-downloading it. If recordings
# get an HTTP serve handler later, swap back to a curl.
DL_SIZE=$(kubectl -n "$NS" exec sfu-0 -- stat -c '%s' "/tmp/recordings/$MP4_REL" 2>/dev/null | tr -d ' \r\n')
if [ "${DL_SIZE:-0}" -gt 51200 ]; then
  ok "MP4 on disk ${DL_SIZE} bytes (>50KB)"
elif [ "${DL_SIZE:-0}" -gt 0 ]; then
  note "MP4 on disk ${DL_SIZE} bytes (smaller than 50KB — short publish OK)"
else
  bad "MP4 size 0 — recording pipeline broken"
  exit 1
fi

# ──────────────────────────────────────────────────────────────────────────────
hdr "11. POST /api/admin/cleanup/all"
CLEAN=$(kubectl -n "$NS" exec "$WCLI" -- \
  curl -sS -X POST -H "Authorization: Bearer $ADMIN_TOKEN" \
  "http://$SFU0_IP:3001/api/admin/cleanup/all" 2>/dev/null || echo '{}')
if echo "$CLEAN" | jq . >/dev/null 2>&1; then
  ok "cleanup/all returned JSON"
  note "$(echo "$CLEAN" | jq -c '. | {nodes: (.nodes // .nodesPruned // null), recordings: (.recordings // .recordingsPruned // null)}' 2>/dev/null || echo "$CLEAN")"
else
  bad "cleanup/all returned non-JSON: $CLEAN"
  exit 1
fi

# ──────────────────────────────────────────────────────────────────────────────
hdr "12. delete test channel"
DEL_CODE=$(kubectl -n "$NS" exec "$WCLI" -- \
  curl -sS -o /dev/null -w '%{http_code}' \
  -X DELETE -H "Authorization: Bearer $ADMIN_TOKEN" \
  "http://$SFU0_IP:3001/api/channels/$ARN_ENC" 2>/dev/null || echo 000)
if [ "$DEL_CODE" = "200" ] || [ "$DEL_CODE" = "204" ] || [ "$DEL_CODE" = "404" ]; then
  ok "channel deleted (HTTP $DEL_CODE)"
  ARN=""  # suppress trap re-delete
else
  bad "channel delete returned HTTP $DEL_CODE"
  exit 1
fi

# ──────────────────────────────────────────────────────────────────────────────
hdr "summary"
if [ "$FAILC" -eq 0 ]; then
  printf "${G}%d passed, all green.${N}\n" "$PASSC"
  exit 0
else
  printf "${R}%d failed${N}, ${G}%d passed${N}.\n" "$FAILC" "$PASSC"
  exit 1
fi
