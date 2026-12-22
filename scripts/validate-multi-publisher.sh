#!/usr/bin/env bash
# validate-multi-publisher.sh — Cross-pod mesh-pipe smoke test with TWO concurrent
# publishers on the same channel plus one viewer.
#
# What it validates:
#   1. Two IVF test sources (red lavfi pattern, blue lavfi pattern) are generated
#      inside the wcli pod so the publishers are visually distinguishable.
#   2. A single channel is created.
#   3. TWO wcli publishers post WHIP to the same channel concurrently.
#      The SFU allows co-publishers (no 1-publisher-per-channel enforcement).
#   4. Both publishers are polled until their producers appear on a pod (up to 30s).
#   5. ONE wcli subscriber joins via WHEP for 15s and captures RTP byte counts.
#   6. The subscriber is asserted to have received > 0 bytes (proof that at least
#      one publisher's media reached it).
#   7. /api/debug/state is polled on every sfu pod to report which pod owns each
#      publisher's producer — confirming whether both landed on the same pod or
#      different pods (the cross-pod mesh-pipe fan-out path).
#   8. Cleanup: publishers killed, channel deleted.
#
# Usage:
#   NS=live-streaming \
#   ADMIN_TOKEN=<token> \
#   NLB_URL=https://sfu-dev.example.com \
#     scripts/validate-multi-publisher.sh
#
# Env overrides:
#   NS               — k8s namespace (default: live-streaming)
#   ADMIN_TOKEN      — Bearer token for /api/* (default: admin)
#   NLB_URL          — External ingress URL (required)
#   PUBLISH_SECS     — Length of each IVF clip, seconds (default: 60)
#   ICE_TIMEOUT_SECS — Max seconds to wait for each publisher's ICE (default: 30)
#   SUBSCRIBE_SECS   — Subscriber duration, seconds (default: 15)
#   MIN_BYTES        — Minimum bytes the viewer must receive (default: 10000)

set -uo pipefail

NS=${NS:-live-streaming}
# No default token: use $ADMIN_TOKEN, else the cluster's admin-token Secret.
ADMIN_TOKEN="${ADMIN_TOKEN:-$(kubectl -n live-streaming get secret admin-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d 2>/dev/null)}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN, or create the admin-token Secret with hack/genadmin.sh}"
: "${NLB_URL:?set NLB_URL to the public URL of the SFU, for example https://sfu-dev.example.com}"
PUBLISH_SECS=${PUBLISH_SECS:-60}
ICE_TIMEOUT_SECS=${ICE_TIMEOUT_SECS:-30}
SUBSCRIBE_SECS=${SUBSCRIBE_SECS:-15}
MIN_BYTES=${MIN_BYTES:-10000}

# ── colour helpers ─────────────────────────────────────────────────────────────
if [ -t 1 ]; then
  G='\033[32m'; R='\033[31m'; Y='\033[33m'; B='\033[36m'; D='\033[2m'; N='\033[0m'
else
  G= R= Y= B= D= N=
fi
PASSC=0; FAILC=0
ok()   { printf "  ${G}OK${N}  %s\n" "$1"; PASSC=$((PASSC+1)); }
bad()  { printf "  ${R}FAIL${N} %s\n" "$1"; FAILC=$((FAILC+1)); }
note() { printf "  ${D}%s${N}\n" "$1"; }
warn() { printf "  ${Y}WARN${N} %s\n" "$1"; }
hdr()  { printf "\n${B}== %s ==${N}\n" "$1"; }
die()  { printf "${R}FATAL: %s${N}\n" "$1" >&2; exit 2; }

# ── state ─────────────────────────────────────────────────────────────────────
ARN=""
ARN_ENC=""
KEY=""
WCLI=""

# ── cleanup ───────────────────────────────────────────────────────────────────
cleanup() {
  set +e
  hdr "cleanup"
  if [ -n "$WCLI" ]; then
    kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c \
      "pkill -f 'wcli publish' 2>/dev/null; pkill -f 'wcli subscribe' 2>/dev/null; true" \
      >/dev/null 2>&1
    note "killed stray wcli publisher/subscriber processes in $WCLI"
  fi
  if [ -n "$ARN_ENC" ] && [ -n "$WCLI" ]; then
    kubectl -n "$NS" exec "$WCLI" -- \
      curl -sS --max-time 5 \
      -X DELETE \
      -H "Authorization: Bearer $ADMIN_TOKEN" \
      "$NLB_URL/api/channels/$ARN_ENC" \
      -o /dev/null 2>/dev/null || true
    note "deleted channel $ARN"
  fi
  hdr "result"
  if [ "$FAILC" -eq 0 ]; then
    printf "  ${G}ALL %d CHECKS PASSED${N}  (failed: 0)\n" "$PASSC"
  else
    printf "  ${R}%d CHECK(S) FAILED${N}  (passed: %d)\n" "$FAILC" "$PASSC"
  fi
}
trap cleanup EXIT

# ── pre-flight ─────────────────────────────────────────────────────────────────
hdr "pre-flight"
command -v kubectl >/dev/null 2>&1 || die "kubectl not found in PATH"
command -v jq     >/dev/null 2>&1 || die "jq not found in PATH"

WCLI=$(kubectl -n "$NS" get pod -l app=wcli \
  -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
[ -z "$WCLI" ] && die "no wcli pod found (label app=wcli) in namespace $NS"
ok "wcli pod: $WCLI"
note "NLB_URL: $NLB_URL"

HEALTH=$(kubectl -n "$NS" exec "$WCLI" -- \
  curl -sS --max-time 8 -o /dev/null -w "%{http_code}" \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  "$NLB_URL/api/health" 2>/dev/null || echo "000")
if [ "$HEALTH" = "200" ]; then
  ok "NLB /api/health -> 200"
else
  bad "NLB /api/health returned $HEALTH (expected 200)"; exit 1
fi

SFU_PODS=$(kubectl -n "$NS" get pods -l app=sfu \
  -o jsonpath='{.items[*].metadata.name}' 2>/dev/null | tr ' ' '\n' | sort)
[ -z "$SFU_PODS" ] && die "no sfu pods found in namespace $NS"
POD_COUNT=$(printf '%s\n' "$SFU_PODS" | wc -l | tr -d ' ')
ok "found $POD_COUNT sfu pod(s): $(printf '%s\n' "$SFU_PODS" | tr '\n' ' ')"

# ── step 1: generate two distinguishable IVF test sources ─────────────────────
hdr "1. generate IVF test sources (red + blue lavfi patterns)"
# Use drawbox to flood-fill a solid colour so the two streams are visually distinct.
# Both are encoded as VP8 to match the wcli codec default.
for COLOR in red blue; do
  kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
    rm -f /tmp/smoke-${COLOR}.ivf
    ffmpeg -hide_banner -loglevel error -y \
      -f lavfi \
      -i 'color=c=${COLOR}:size=320x240:rate=15:duration=${PUBLISH_SECS}' \
      -c:v libvpx -b:v 200k -deadline realtime \
      /tmp/smoke-${COLOR}.ivf 2>/dev/null
  " >/dev/null 2>&1
  SZ=$(kubectl -n "$NS" exec "$WCLI" -- stat -c '%s' /tmp/smoke-${COLOR}.ivf \
    2>/dev/null | tr -d ' \r\n' || echo 0)
  if [ "${SZ:-0}" -gt 1000 ]; then
    ok "smoke-${COLOR}.ivf: ${SZ} bytes"
  else
    bad "ffmpeg failed to generate smoke-${COLOR}.ivf (size=${SZ})"; exit 1
  fi
done

# ── step 2: create channel ─────────────────────────────────────────────────────
hdr "2. create channel via NLB"
CHAN=$(kubectl -n "$NS" exec "$WCLI" -- \
  curl -sS --max-time 10 \
  -X POST "$NLB_URL/api/channels" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"name":"multi-publisher-smoke"}' 2>/dev/null || true)
ARN=$(printf '%s' "$CHAN" | jq -r '.arn // empty' 2>/dev/null || true)
KEY=$(printf '%s' "$CHAN" | jq -r '.streamKey // empty' 2>/dev/null || true)
if [ -z "$ARN" ] || [ -z "$KEY" ]; then
  bad "channel create failed — response: $CHAN"; exit 1
fi
ARN_ENC=$(printf '%s' "$ARN" | \
  python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
ok "channel created: arn=$ARN"
note "streamKey=$KEY"

# ── step 3: start two concurrent WHIP publishers ──────────────────────────────
hdr "3. start two concurrent WHIP publishers (red + blue)"
# Both publishers send to the same ARN with the same streamKey.
# The SFU supports co-publishers (no per-channel publisher limit); each WHIP POST
# creates a distinct transport/producer pair.  Whether both end up on the same pod
# depends on the room-affinity placement strategy (see step 7).
for COLOR in red blue; do
  kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
    rm -f /tmp/pub-${COLOR}.log
    nohup wcli publish \
      --url '$NLB_URL/api/channels/$ARN_ENC/whip' \
      --stream-key '$KEY' \
      --file /tmp/smoke-${COLOR}.ivf \
      </dev/null >>/tmp/pub-${COLOR}.log 2>&1 &
    echo \$! > /tmp/pub-${COLOR}.pid
  " >/dev/null 2>&1
  ok "publisher-${COLOR} launched"
done

# ── step 4: wait for both publishers to register active producers (up to 30s) ─
hdr "4. wait for both publishers to have active producers (ICE_TIMEOUT=${ICE_TIMEOUT_SECS}s)"
# Build a list of (pod, podIP) pairs for polling.
declare -A POD_IPS=()
for pod in $SFU_PODS; do
  ip=$(kubectl -n "$NS" get pod "$pod" \
    -o jsonpath='{.status.podIP}' 2>/dev/null | tr -d '\r\n' || true)
  [ -n "$ip" ] && POD_IPS[$pod]="$ip"
done

BOTH_FOUND=0
for attempt in $(seq 1 "$ICE_TIMEOUT_SECS"); do
  TOTAL_PRODS=0
  for pod in $SFU_PODS; do
    IP="${POD_IPS[$pod]:-}"
    [ -z "$IP" ] && continue
    CNT=$(kubectl -n "$NS" exec "$WCLI" -- \
      curl -sS --max-time 3 \
      -H "Authorization: Bearer $ADMIN_TOKEN" \
      "http://$IP:3001/api/channels/$ARN_ENC/producers" 2>/dev/null | \
      jq 'if type=="array" then length else (.producers // [] | length) end' \
      2>/dev/null || echo 0)
    TOTAL_PRODS=$((TOTAL_PRODS + ${CNT:-0}))
  done
  if [ "$TOTAL_PRODS" -ge 2 ]; then
    BOTH_FOUND=1
    ok "both producers active after ${attempt}s (total across cluster: $TOTAL_PRODS)"
    break
  fi
  [ $((attempt % 5)) -eq 0 ] && note "  ...${attempt}s: $TOTAL_PRODS producer(s) visible across cluster..."
  sleep 1
done

if [ "$BOTH_FOUND" -ne 1 ]; then
  bad "only $TOTAL_PRODS producer(s) active after ${ICE_TIMEOUT_SECS}s — expected >= 2"
  note "publisher-red log tail:"
  kubectl -n "$NS" exec "$WCLI" -- tail -15 /tmp/pub-red.log 2>/dev/null | sed 's/^/    /' || true
  note "publisher-blue log tail:"
  kubectl -n "$NS" exec "$WCLI" -- tail -15 /tmp/pub-blue.log 2>/dev/null | sed 's/^/    /' || true
  exit 1
fi

# ── step 5: spin up one WHEP subscriber for SUBSCRIBE_SECS ───────────────────
hdr "5. start WHEP subscriber (${SUBSCRIBE_SECS}s)"
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  rm -f /tmp/sub-viewer.log
  nohup wcli subscribe \
    --url '$NLB_URL/api/channels/$ARN_ENC/whep' \
    --duration ${SUBSCRIBE_SECS}s \
    </dev/null >>/tmp/sub-viewer.log 2>&1 &
" >/dev/null 2>&1
ok "subscriber launched"

# ── step 6: wait for subscribe to complete, then assert bytes received ─────────
hdr "6. wait for subscriber to finish and assert >= ${MIN_BYTES} bytes received"
sleep $((SUBSCRIBE_SECS + 5))

SUB_LOG=$(kubectl -n "$NS" exec "$WCLI" -- cat /tmp/sub-viewer.log 2>/dev/null || true)
BYTES=$(printf '%s' "$SUB_LOG" | \
  grep -oE '(bytes[=:]|received[ ]+|rx[=:]|bytes[Rr]eceived[ :=]+)[ ]*[0-9]+' | \
  grep -oE '[0-9]+' | sort -n | tail -1 || true)
[ -z "$BYTES" ] && BYTES=0

if [ "${BYTES:-0}" -ge "$MIN_BYTES" ]; then
  ok "subscriber received ${BYTES} bytes (>= ${MIN_BYTES})"
else
  bad "subscriber received only ${BYTES:-0} bytes (< ${MIN_BYTES}) — media may not be flowing"
  note "subscriber log:"
  printf '%s\n' "$SUB_LOG" | tail -20 | sed 's/^/    /' || true
  FAILC=$((FAILC+1))
fi

# ── step 7: pod ownership — where did each publisher land? ────────────────────
hdr "7. pod ownership via /api/debug/state (cross-pod mesh-pipe fan-out)"
note "polling each sfu pod for producers matching our channel ARN..."
PUBLISHER_PODS=""
for pod in $SFU_PODS; do
  IP="${POD_IPS[$pod]:-}"
  [ -z "$IP" ] && continue
  STATE=$(kubectl -n "$NS" exec "$WCLI" -- \
    curl -sS --max-time 4 \
    "http://$IP:3001/api/debug/state" 2>/dev/null || echo '{}')
  # Count local (non-piped) producers on this pod for our ARN.
  # /api/debug/state returns producers[].roomId which is set to the ARN
  # for WHIP sessions that join via roomManager.joinRoom().
  LOCAL_COUNT=$(printf '%s' "$STATE" | \
    jq --arg arn "$ARN" \
      '[.producers.list[]? | select(.roomId == $arn and (.closed // false) == false)] | length' \
    2>/dev/null || echo 0)
  PIPED_COUNT=$(printf '%s' "$STATE" | \
    jq --arg arn "$ARN" \
      '[.mesh.pipedProducers[]? | select(.roomId == $arn)] | length' \
    2>/dev/null || echo 0)
  if [ "${LOCAL_COUNT:-0}" -gt 0 ] || [ "${PIPED_COUNT:-0}" -gt 0 ]; then
    note "$pod: local_producers=${LOCAL_COUNT:-0}  piped_producers=${PIPED_COUNT:-0}"
    PUBLISHER_PODS="$PUBLISHER_PODS $pod"
  fi
done

DISTINCT_PODS=$(printf '%s\n' $PUBLISHER_PODS | sort -u | wc -l | tr -d ' ')
if [ "${DISTINCT_PODS:-0}" -ge 2 ]; then
  ok "publishers span $DISTINCT_PODS pods — cross-pod mesh-pipe fan-out path confirmed"
elif [ "${DISTINCT_PODS:-0}" -eq 1 ]; then
  note "both publishers landed on the same pod — mesh-pipe not exercised for this run"
  note "(room-affinity routing pinned them together; re-run against a freshly-created ARN)"
  ok "single-pod co-publisher coexistence confirmed"
else
  warn "could not determine publisher pod placement from /api/debug/state"
fi

# ── subscriber log dump for diagnostics ───────────────────────────────────────
hdr "subscriber log (last 20 lines)"
printf '%s\n' "$SUB_LOG" | tail -20 | sed 's/^/  /' || true

# ── publisher log summary ──────────────────────────────────────────────────────
hdr "publisher logs (last 10 lines each)"
for COLOR in red blue; do
  note "-- publisher-${COLOR} --"
  kubectl -n "$NS" exec "$WCLI" -- tail -10 /tmp/pub-${COLOR}.log 2>/dev/null | \
    sed 's/^/  /' || true
done

# cleanup trap handles the rest; exit code is driven by FAILC
[ "$FAILC" -eq 0 ] && exit 0 || exit 1
