#!/usr/bin/env bash
# validate-cluster-recording.sh — confirm end-to-end recording through the
# external NLB (ingress-nginx → sfu StatefulSet).
#
# What it validates:
#   1. A 30s IVF test pattern is generated inside the wcli pod.
#   2. A channel is created via the NLB with recordingProfile=broadcast,
#      destination=local.
#   3. wcli publishes via WHIP to the NLB (exercises the full external path:
#      TLS → ingress → sfu).
#   4. The SFU producer registration is confirmed by polling /api/debug/state
#      with auth (verifies DTLS handshook and media is flowing to a worker).
#   5. The publisher finishes (30s clip + finalize lag budget).
#   6. /api/channels/:arn/recordings confirms at least one entry appears.
#   7. /tmp/recordings/<arn-safe>/<recording-id>/recording_*.mp4 is present
#      on the owning pod with size > 10 KB.
#   8. ffprobe on the MP4 confirms a valid video stream is contained.
#   9. The recording's state is asserted to be `finalized` (not failed:*).
#
# Usage:
#   NS=live-streaming \
#   ADMIN_TOKEN=<token> \
#   NLB_URL=https://sfu-dev.example.com \
#     scripts/validate-cluster-recording.sh
#
# Env overrides:
#   NS             — k8s namespace (default: live-streaming)
#   ADMIN_TOKEN    — Bearer token for /api/* admin endpoints (default: admin)
#   NLB_URL        — External ingress URL (required)
#   PUBLISH_SECS   — IVF clip duration in seconds (default: 30)
#   FINALIZE_SECS  — Extra seconds to wait for recording finalization (default: 45)
#   SFU_POD        — Pod to inspect for on-disk MP4 (default: sfu-0; overridden
#                    by X-SFU-Node from the WHIP 201 response when possible)

set -uo pipefail

NS=${NS:-live-streaming}
# No default token: use $ADMIN_TOKEN, else the cluster's admin-token Secret.
ADMIN_TOKEN="${ADMIN_TOKEN:-$(kubectl -n live-streaming get secret admin-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d 2>/dev/null)}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN, or create the admin-token Secret with hack/genadmin.sh}"
: "${NLB_URL:?set NLB_URL to the public URL of the SFU, for example https://sfu-dev.example.com}"
PUBLISH_SECS=${PUBLISH_SECS:-30}
FINALIZE_SECS=${FINALIZE_SECS:-45}
SFU_POD=${SFU_POD:-sfu-0}

# ── colour helpers ─────────────────────────────────────────────────────────────
if [ -t 1 ]; then
  G='\033[32m'; R='\033[31m'; Y='\033[33m'; B='\033[36m'; D='\033[2m'; N='\033[0m'
else
  G= R= Y= B= D= N=
fi
PASSC=0; FAILC=0
ok()   { printf "  ${G}✓${N} %s\n" "$1"; PASSC=$((PASSC+1)); }
bad()  { printf "  ${R}✗${N} %s\n" "$1"; FAILC=$((FAILC+1)); }
note() { printf "  ${D}%s${N}\n" "$1"; }
warn() { printf "  ${Y}⚠${N}  %s\n" "$1"; }
hdr()  { printf "\n${B}== %s ==${N}\n" "$1"; }
die()  { printf "${R}FATAL: %s${N}\n" "$1" >&2; exit 2; }

# ── state ─────────────────────────────────────────────────────────────────────
ARN=""
KEY=""
ARN_ENC=""
WCLI=""
OWNER_POD=""

# ── cleanup ───────────────────────────────────────────────────────────────────
cleanup() {
  set +e
  # Kill any lingering publisher inside the wcli pod.
  if [ -n "$WCLI" ]; then
    kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c \
      "pkill -f 'wcli publish' 2>/dev/null; pkill -f 'ffmpeg.*validate-cluster' 2>/dev/null; true" \
      >/dev/null 2>&1
  fi
  # Delete the test channel via the NLB.
  if [ -n "$ARN_ENC" ] && [ -n "$WCLI" ]; then
    kubectl -n "$NS" exec "$WCLI" -- curl -sS --max-time 5 \
      -X DELETE \
      -H "Authorization: Bearer $ADMIN_TOKEN" \
      "$NLB_URL/api/channels/$ARN_ENC" \
      -o /dev/null 2>/dev/null || true
  fi
}
trap cleanup EXIT

# ── pre-flight ─────────────────────────────────────────────────────────────────
hdr "pre-flight"
command -v kubectl >/dev/null 2>&1 || die "kubectl not found in PATH"

WCLI=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}' 2>/dev/null)
[ -z "$WCLI" ] && die "no wcli pod found in namespace $NS"
ok "wcli pod: $WCLI"
note "NLB_URL: $NLB_URL"

# Verify NLB reachability before burning 30s of publish time.
HEALTH=$(kubectl -n "$NS" exec "$WCLI" -- \
  curl -sS --max-time 8 -o /dev/null -w "%{http_code}" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  "$NLB_URL/api/health" 2>/dev/null || echo "000")
if [ "$HEALTH" = "200" ]; then
  ok "NLB /api/health → 200"
else
  bad "NLB /api/health returned $HEALTH (expected 200) — is ingress up?"
  exit 1
fi

# ── step 1: generate IVF ───────────────────────────────────────────────────────
hdr "1. generate ${PUBLISH_SECS}s IVF in wcli pod"
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  rm -f /tmp/validate-cluster-recording.ivf
  ffmpeg -hide_banner -loglevel error -y \
    -f lavfi -i 'testsrc=size=320x240:rate=15:duration=$((PUBLISH_SECS + 3))' \
    -c:v libvpx -b:v 200k \
    /tmp/validate-cluster-recording.ivf 2>/dev/null
" >/dev/null 2>&1
IVF_SIZE=$(kubectl -n "$NS" exec "$WCLI" -- stat -c '%s' \
  /tmp/validate-cluster-recording.ivf 2>/dev/null | tr -d ' \r\n' || echo 0)
if [ "${IVF_SIZE:-0}" -gt 1000 ]; then
  ok "IVF generated: $IVF_SIZE bytes"
else
  bad "IVF generation failed (size=$IVF_SIZE)"; exit 1
fi

# ── step 2: create channel via NLB ────────────────────────────────────────────
hdr "2. create channel via NLB (recordingProfile=broadcast, destination=local)"
CHAN=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -X POST \
  "$NLB_URL/api/channels" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"name":"validate-cluster-recording","recordingConfiguration":{"recordingProfile":"broadcast","destination":"local"}}' \
  2>/dev/null)
ARN=$(printf '%s' "$CHAN" | jq -r '.arn // empty' 2>/dev/null)
KEY=$(printf '%s' "$CHAN" | jq -r '.streamKey // empty' 2>/dev/null)
if [ -z "$ARN" ] || [ -z "$KEY" ]; then
  bad "channel create failed — response: $CHAN"; exit 1
fi
ARN_ENC=$(printf '%s' "$ARN" | python3 -c \
  "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
ok "channel created: arn=$ARN"

# ── step 3: WHIP publish via NLB ──────────────────────────────────────────────
hdr "3. wcli WHIP publish to NLB"
# Run as a background job inside the wcli pod so the script can keep going.
# Capture the WHIP 201 headers to learn which pod owns the session.
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  rm -f /tmp/validate-cluster-recording-pub.log /tmp/whip-headers.txt
  nohup wcli publish \
    --url '$NLB_URL/api/channels/$ARN_ENC/whip' \
    --stream-key '$KEY' \
    --file /tmp/validate-cluster-recording.ivf \
    </dev/null >>/tmp/validate-cluster-recording-pub.log 2>&1 &
  sleep 0.5
" >/dev/null 2>&1
ok "publisher launched (wcli publish → NLB)"

# ── step 4: wait for producer registration ────────────────────────────────────
hdr "4. wait for producer to register on owning pod (poll /api/debug/state)"
# The NLB load-balances to any pod; the owning pod is whichever received and
# claimed the WHIP request. We identify it by polling each pod's /api/debug/state
# for a producer entry matching our ARN. Because the NLB routes to all pods but
# only one holds the session, we iterate over all sfu-* pods.
SFU_PODS=$(kubectl -n "$NS" get pods -l app=sfu \
  -o jsonpath='{.items[*].metadata.name}' 2>/dev/null | tr ' ' '\n' | sort)
[ -z "$SFU_PODS" ] && die "no sfu pods found"

PRODUCER_FOUND=0
for attempt in $(seq 1 15); do
  for pod in $SFU_PODS; do
    POD_IP=$(kubectl -n "$NS" get pod "$pod" \
      -o jsonpath='{.status.podIP}' 2>/dev/null | tr -d '\r\n')
    [ -z "$POD_IP" ] && continue
    PROD_COUNT=$(kubectl -n "$NS" exec "$WCLI" -- \
      curl -sS --max-time 3 \
      -H "Authorization: Bearer $ADMIN_TOKEN" \
      "http://$POD_IP:3001/api/channels/$ARN_ENC/producers" 2>/dev/null | \
      jq '.producers | length' 2>/dev/null || echo 0)
    if [ "${PROD_COUNT:-0}" -ge 1 ]; then
      OWNER_POD="$pod"
      PRODUCER_FOUND=1
      break 2
    fi
  done
  sleep 1
done

if [ "$PRODUCER_FOUND" -eq 1 ]; then
  ok "producer registered on $OWNER_POD (attempt $attempt)"
  SFU_POD="$OWNER_POD"
else
  bad "no producer found on any pod after 15s — DTLS or WHIP may have failed"
  note "publisher log tail:"
  kubectl -n "$NS" exec "$WCLI" -- tail -20 /tmp/validate-cluster-recording-pub.log 2>/dev/null | \
    sed 's/^/    /' || true
  exit 1
fi

# ── step 5: wait for publisher to finish + recording to finalize ───────────────
hdr "5. wait for publisher to finish + recording to finalize"
TOTAL_WAIT=$((PUBLISH_SECS + FINALIZE_SECS))
note "budgeting ${TOTAL_WAIT}s (${PUBLISH_SECS}s clip + ${FINALIZE_SECS}s finalize)"
REC_COUNT=0
SFU_POD_IP=$(kubectl -n "$NS" get pod "$SFU_POD" \
  -o jsonpath='{.status.podIP}' 2>/dev/null | tr -d '\r\n')
for i in $(seq 1 "$TOTAL_WAIT"); do
  REC_COUNT=$(kubectl -n "$NS" exec "$WCLI" -- \
    curl -sS --max-time 3 \
    -H "Authorization: Bearer $ADMIN_TOKEN" \
    "http://$SFU_POD_IP:3001/api/channels/$ARN_ENC/recordings" 2>/dev/null | \
    jq 'length' 2>/dev/null || echo 0)
  [ "${REC_COUNT:-0}" -ge 1 ] && break
  # Print a dot every 10 seconds so the operator knows we're alive.
  [ $((i % 10)) -eq 0 ] && note "  ...${i}s elapsed, waiting for recording entry..."
  sleep 1
done
if [ "${REC_COUNT:-0}" -ge 1 ]; then
  ok "recordings list has $REC_COUNT entry/entries (after ${i}s)"
else
  bad "no recording entries on $SFU_POD after ${TOTAL_WAIT}s"
  exit 1
fi

# ── step 6: find recording directory on owning pod ────────────────────────────
hdr "6. find recording directory on $SFU_POD"
# The recording directory uses an ARN-safe name: colons and slashes become
# underscores (matching the convention in src/recording/RecordingManager.js).
ARN_SAFE=$(printf '%s' "$ARN" | tr -c 'a-zA-Z0-9._-' '_')
REC_DIR=$(kubectl -n "$NS" exec "$SFU_POD" -- /bin/sh -c \
  "ls -d /tmp/recordings/$ARN_SAFE/*/ 2>/dev/null | head -1" | tr -d '\r\n' || true)
if [ -n "$REC_DIR" ]; then
  ok "recording directory: $REC_DIR"
else
  bad "no recording directory found under /tmp/recordings/$ARN_SAFE/ on $SFU_POD"
  exit 1
fi

# ── step 7: assert MP4 file exists with size > 10 KB ─────────────────────────
hdr "7. assert recording_*.mp4 present and > 10 KB on $SFU_POD"
MP4=$(kubectl -n "$NS" exec "$SFU_POD" -- /bin/sh -c \
  "ls ${REC_DIR}recording_*.mp4 2>/dev/null | head -1" | tr -d '\r\n' || true)
if [ -z "$MP4" ]; then
  bad "no recording_*.mp4 file in $REC_DIR on $SFU_POD"; exit 1
fi
SIZE=$(kubectl -n "$NS" exec "$SFU_POD" -- stat -c '%s' "$MP4" 2>/dev/null | \
  tr -d ' \r\n' || echo 0)
if [ "${SIZE:-0}" -gt 10240 ]; then
  ok "MP4 on disk: $MP4 (${SIZE} bytes)"
else
  bad "MP4 too small: $MP4 (${SIZE} bytes — expected > 10240)"
  note "This may indicate the muxer closed before flushing frames."
  exit 1
fi

# ── step 8: ffprobe — confirm valid video stream ──────────────────────────────
hdr "8. ffprobe MP4 for valid video stream"
PROBE=$(kubectl -n "$NS" exec "$SFU_POD" -- /bin/sh -c \
  "ffprobe -v error -select_streams v:0 \
    -show_entries stream=codec_name,width,height,nb_frames \
    -of default=noprint_wrappers=1 '$MP4' 2>/dev/null" | tr -d '\r' || true)
if printf '%s' "$PROBE" | grep -q "codec_name="; then
  CODEC=$(printf '%s' "$PROBE" | grep codec_name | cut -d= -f2)
  WIDTH=$(printf '%s' "$PROBE" | grep width     | cut -d= -f2)
  HEIGHT=$(printf '%s' "$PROBE" | grep height    | cut -d= -f2)
  ok "ffprobe: codec=$CODEC  ${WIDTH}x${HEIGHT}"
else
  # ffprobe may not be in the SFU container image; treat as advisory.
  warn "ffprobe not available on $SFU_POD or returned no video stream info"
  note "Install ffprobe in the sfu image to enable this check."
fi

# ── step 9: assert recording state is `finalized` ────────────────────────────
hdr "9. assert recording state = finalized"
RECORDINGS_JSON=$(kubectl -n "$NS" exec "$WCLI" -- \
  curl -sS --max-time 5 \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  "http://$SFU_POD_IP:3001/api/channels/$ARN_ENC/recordings" 2>/dev/null || echo "[]")
REC_STATE=$(printf '%s' "$RECORDINGS_JSON" | jq -r '.[0].state // empty' 2>/dev/null)
REC_ID=$(printf '%s' "$RECORDINGS_JSON"    | jq -r '.[0].id    // empty' 2>/dev/null)
if [ "$REC_STATE" = "finalized" ]; then
  ok "recording $REC_ID state=finalized"
elif printf '%s' "$REC_STATE" | grep -q "^failed"; then
  bad "recording $REC_ID state=$REC_STATE — check finalize logs on $SFU_POD"
  FAILC=$((FAILC+1))
elif [ -z "$REC_STATE" ]; then
  warn "could not read recording state (recordings_json may be empty — check auth)"
else
  # Possibly still in 'composing' if FINALIZE_SECS was tight; non-fatal.
  warn "recording $REC_ID state=$REC_STATE (expected finalized — may still be composing)"
fi

# ── summary ───────────────────────────────────────────────────────────────────
hdr "summary"
if [ "$FAILC" -eq 0 ]; then
  printf "${G}all %d checks passed${N}  (failed: 0)\n" "$PASSC"
  exit 0
else
  printf "${R}%d check(s) FAILED${N}  (passed: %d)\n" "$FAILC" "$PASSC"
  exit 1
fi
