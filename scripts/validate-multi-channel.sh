#!/usr/bin/env bash
# validate-multi-channel.sh — Cluster scale smoke: 10 channels × 10 publishers
# × 10 viewers exercising room-affinity placement across all sfu pods.
#
# What it validates:
#   1. 10 channels are created concurrently via the NLB.
#   2. 10 wcli publishers (one per channel) publish VP8 WHIP streams
#      concurrently.
#   3. All 10 publishers are polled until their producers are visible on a
#      pod (up to ICE_TIMEOUT_SECS per publisher).
#   4. 10 wcli subscribers (one per channel) subscribe concurrently for
#      SUBSCRIBE_SECS each.
#   5. Each subscriber is asserted to have received > MIN_BYTES bytes.
#   6. /api/debug/state is scraped from every sfu pod to build a per-channel
#      pod-placement map — room-affinity should spread channels across the
#      available pods rather than piling them all on one.
#   7. Cleanup: all publishers killed, all channels deleted.
#
# Usage:
#   NS=live-streaming \
#   ADMIN_TOKEN=<token> \
#   NLB_URL=https://sfu-dev.example.com \
#     scripts/validate-multi-channel.sh
#
# Env overrides:
#   NS               — k8s namespace (default: live-streaming)
#   ADMIN_TOKEN      — Bearer token for /api/* (default: admin)
#   NLB_URL          — External ingress URL (required)
#   N_CHANNELS       — Number of channels / publishers / viewers (default: 10)
#   PUBLISH_SECS     — IVF clip duration per publisher, seconds (default: 60)
#   ICE_TIMEOUT_SECS — Max seconds to wait for each publisher's ICE (default: 45)
#   SUBSCRIBE_SECS   — Subscriber duration per channel, seconds (default: 15)
#   MIN_BYTES        — Minimum bytes each viewer must receive (default: 10000)

set -uo pipefail

NS=${NS:-live-streaming}
# No default token: use $ADMIN_TOKEN, else the cluster's admin-token Secret.
ADMIN_TOKEN="${ADMIN_TOKEN:-$(kubectl -n live-streaming get secret admin-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d 2>/dev/null)}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN, or create the admin-token Secret with hack/genadmin.sh}"
: "${NLB_URL:?set NLB_URL to the public URL of the SFU, for example https://sfu-dev.example.com}"
N_CHANNELS=${N_CHANNELS:-10}
PUBLISH_SECS=${PUBLISH_SECS:-60}
ICE_TIMEOUT_SECS=${ICE_TIMEOUT_SECS:-45}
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
WCLI=""
# Associative arrays for per-channel ARN, encoded ARN, streamKey.
declare -A ARNS=()
declare -A ARN_ENCS=()
declare -A KEYS=()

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
  # Delete all created channels.
  for idx in $(seq 1 "$N_CHANNELS"); do
    ENC="${ARN_ENCS[$idx]:-}"
    [ -z "$ENC" ] && continue
    kubectl -n "$NS" exec "$WCLI" -- \
      curl -sS --max-time 5 \
      -X DELETE \
      -H "Authorization: Bearer $ADMIN_TOKEN" \
      "$NLB_URL/api/channels/$ENC" \
      -o /dev/null 2>/dev/null || true
  done
  note "deleted ${#ARNS[@]} channel(s)"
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
note "NLB_URL: $NLB_URL  N_CHANNELS=$N_CHANNELS"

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

# Build pod-IP map once.
declare -A POD_IPS=()
for pod in $SFU_PODS; do
  ip=$(kubectl -n "$NS" get pod "$pod" \
    -o jsonpath='{.status.podIP}' 2>/dev/null | tr -d '\r\n' || true)
  [ -n "$ip" ] && POD_IPS[$pod]="$ip"
done

# ── step 1: generate shared IVF test source ────────────────────────────────────
hdr "1. generate ${PUBLISH_SECS}s IVF test source in wcli pod"
# One shared IVF file: all 10 publishers read the same pre-baked clip.
# The sessions are distinguishable by their transport/producer IDs, not colour.
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  rm -f /tmp/mc-source.ivf
  ffmpeg -hide_banner -loglevel error -y \
    -f lavfi \
    -i 'testsrc2=size=320x240:rate=15:duration=$((PUBLISH_SECS + 3))' \
    -c:v libvpx -b:v 200k -deadline realtime \
    /tmp/mc-source.ivf 2>/dev/null
" >/dev/null 2>&1
SZ=$(kubectl -n "$NS" exec "$WCLI" -- stat -c '%s' /tmp/mc-source.ivf \
  2>/dev/null | tr -d ' \r\n' || echo 0)
if [ "${SZ:-0}" -gt 1000 ]; then
  ok "mc-source.ivf: ${SZ} bytes (shared across all publishers)"
else
  bad "ffmpeg failed to generate mc-source.ivf (size=${SZ})"; exit 1
fi

# ── step 2: create N channels concurrently ─────────────────────────────────────
hdr "2. create $N_CHANNELS channels concurrently via NLB"
# Fire all channel-create requests in parallel; collect responses via temp files.
for idx in $(seq 1 "$N_CHANNELS"); do
  kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
    curl -sS --max-time 10 \
      -X POST '$NLB_URL/api/channels' \
      -H 'Content-Type: application/json' \
      -H 'Authorization: Bearer $ADMIN_TOKEN' \
      -d '{\"name\":\"mc-ch-${idx}\"}' \
      > /tmp/mc-chan-${idx}.json 2>/dev/null
  " >/dev/null 2>&1 &
done
wait
note "all channel-create requests fired; collecting results..."

CHAN_OK=0
for idx in $(seq 1 "$N_CHANNELS"); do
  RESP=$(kubectl -n "$NS" exec "$WCLI" -- \
    cat /tmp/mc-chan-${idx}.json 2>/dev/null || echo '{}')
  ARN_V=$(printf '%s' "$RESP" | jq -r '.arn // empty' 2>/dev/null || true)
  KEY_V=$(printf '%s' "$RESP" | jq -r '.streamKey // empty' 2>/dev/null || true)
  if [ -z "$ARN_V" ] || [ -z "$KEY_V" ]; then
    bad "channel $idx create failed — response: $RESP"
    continue
  fi
  ENC=$(printf '%s' "$ARN_V" | \
    python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
  ARNS[$idx]="$ARN_V"
  ARN_ENCS[$idx]="$ENC"
  KEYS[$idx]="$KEY_V"
  CHAN_OK=$((CHAN_OK+1))
done
if [ "$CHAN_OK" -eq "$N_CHANNELS" ]; then
  ok "all $N_CHANNELS channels created"
else
  bad "only $CHAN_OK/$N_CHANNELS channels created"; exit 1
fi

# ── step 3: start N publishers concurrently ────────────────────────────────────
hdr "3. start $N_CHANNELS WHIP publishers concurrently"
for idx in $(seq 1 "$N_CHANNELS"); do
  ENC="${ARN_ENCS[$idx]:-}"
  KEY_V="${KEYS[$idx]:-}"
  [ -z "$ENC" ] || [ -z "$KEY_V" ] && continue
  kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
    rm -f /tmp/mc-pub-${idx}.log
    nohup wcli publish \
      --url '$NLB_URL/api/channels/$ENC/whip' \
      --stream-key '$KEY_V' \
      --file /tmp/mc-source.ivf \
      </dev/null >>/tmp/mc-pub-${idx}.log 2>&1 &
  " >/dev/null 2>&1
done
ok "all $N_CHANNELS publishers launched"

# ── step 4: wait for all producers to become active ───────────────────────────
hdr "4. wait for all $N_CHANNELS producers to register (ICE_TIMEOUT=${ICE_TIMEOUT_SECS}s)"
declare -A PROD_FOUND=()
for idx in $(seq 1 "$N_CHANNELS"); do PROD_FOUND[$idx]=0; done

ALL_ACTIVE=0
for attempt in $(seq 1 "$ICE_TIMEOUT_SECS"); do
  ALL_ACTIVE=1
  for idx in $(seq 1 "$N_CHANNELS"); do
    [ "${PROD_FOUND[$idx]:-0}" -eq 1 ] && continue
    ENC="${ARN_ENCS[$idx]:-}"
    [ -z "$ENC" ] && continue
    FOUND=0
    for pod in $SFU_PODS; do
      IP="${POD_IPS[$pod]:-}"
      [ -z "$IP" ] && continue
      CNT=$(kubectl -n "$NS" exec "$WCLI" -- \
        curl -sS --max-time 3 \
        -H "Authorization: Bearer $ADMIN_TOKEN" \
        "http://$IP:3001/api/channels/$ENC/producers" 2>/dev/null | \
        jq 'if type=="array" then length else (.producers // [] | length) end' \
        2>/dev/null || echo 0)
      if [ "${CNT:-0}" -ge 1 ]; then FOUND=1; break; fi
    done
    if [ "$FOUND" -eq 1 ]; then
      PROD_FOUND[$idx]=1
    else
      ALL_ACTIVE=0
    fi
  done
  [ "$ALL_ACTIVE" -eq 1 ] && break
  READY_COUNT=0
  for idx in $(seq 1 "$N_CHANNELS"); do
    [ "${PROD_FOUND[$idx]:-0}" -eq 1 ] && READY_COUNT=$((READY_COUNT+1))
  done
  [ $((attempt % 5)) -eq 0 ] && \
    note "  ...${attempt}s: $READY_COUNT/$N_CHANNELS producers active..."
  sleep 1
done

READY_COUNT=0
for idx in $(seq 1 "$N_CHANNELS"); do
  [ "${PROD_FOUND[$idx]:-0}" -eq 1 ] && READY_COUNT=$((READY_COUNT+1))
done
if [ "$READY_COUNT" -eq "$N_CHANNELS" ]; then
  ok "all $N_CHANNELS producers active (${attempt}s elapsed)"
else
  bad "only $READY_COUNT/$N_CHANNELS producers active after ${ICE_TIMEOUT_SECS}s"
  FAILC=$((FAILC+1))
fi

# ── step 5: spin up N viewers concurrently ────────────────────────────────────
hdr "5. start $N_CHANNELS WHEP subscribers concurrently (${SUBSCRIBE_SECS}s each)"
for idx in $(seq 1 "$N_CHANNELS"); do
  ENC="${ARN_ENCS[$idx]:-}"
  [ -z "$ENC" ] && continue
  kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
    rm -f /tmp/mc-sub-${idx}.log
    nohup wcli subscribe \
      --url '$NLB_URL/api/channels/$ENC/whep' \
      --duration ${SUBSCRIBE_SECS}s \
      </dev/null >>/tmp/mc-sub-${idx}.log 2>&1 &
  " >/dev/null 2>&1
done
ok "all $N_CHANNELS subscribers launched"

# ── step 6: wait and assert each viewer received > MIN_BYTES ──────────────────
hdr "6. wait for subscribers to finish and assert >= ${MIN_BYTES} bytes each"
sleep $((SUBSCRIBE_SECS + 8))

VIEWED=0
for idx in $(seq 1 "$N_CHANNELS"); do
  LOG=$(kubectl -n "$NS" exec "$WCLI" -- cat /tmp/mc-sub-${idx}.log 2>/dev/null || true)
  BYTES=$(printf '%s' "$LOG" | \
    grep -oE '(bytes[=:]|received[ ]+|rx[=:]|bytes[Rr]eceived[ :=]+)[ ]*[0-9]+' | \
    grep -oE '[0-9]+' | sort -n | tail -1 || true)
  [ -z "$BYTES" ] && BYTES=0
  if [ "${BYTES:-0}" -ge "$MIN_BYTES" ]; then
    ok "viewer #${idx}: ${BYTES} bytes received"
    VIEWED=$((VIEWED+1))
  else
    bad "viewer #${idx}: only ${BYTES:-0} bytes (< ${MIN_BYTES})"
  fi
done

# ── step 7: pod placement map — room-affinity distribution ────────────────────
hdr "7. pod placement map (room-affinity load distribution)"
note "scraping /api/debug/state from each sfu pod..."

# For each pod, count how many channels have their primary producer there.
declare -A POD_CHAN_COUNTS=()
declare -A CHAN_POD_MAP=()
for pod in $SFU_PODS; do POD_CHAN_COUNTS[$pod]=0; done

for pod in $SFU_PODS; do
  IP="${POD_IPS[$pod]:-}"
  [ -z "$IP" ] && continue
  STATE=$(kubectl -n "$NS" exec "$WCLI" -- \
    curl -sS --max-time 6 \
    "http://$IP:3001/api/debug/state" 2>/dev/null || echo '{}')
  for idx in $(seq 1 "$N_CHANNELS"); do
    ARN_V="${ARNS[$idx]:-}"
    [ -z "$ARN_V" ] && continue
    LOCAL_CNT=$(printf '%s' "$STATE" | \
      jq --arg arn "$ARN_V" \
        '[.producers.list[]? | select(.roomId == $arn and (.closed // false) == false)] | length' \
      2>/dev/null || echo 0)
    if [ "${LOCAL_CNT:-0}" -gt 0 ] && [ -z "${CHAN_POD_MAP[$idx]:-}" ]; then
      CHAN_POD_MAP[$idx]="$pod"
      POD_CHAN_COUNTS[$pod]=$((${POD_CHAN_COUNTS[$pod]:-0} + 1))
    fi
  done
done

# Print placement table.
printf "\n  %-6s  %-12s  %s\n" "chan" "owning-pod" "arn-suffix"
for idx in $(seq 1 "$N_CHANNELS"); do
  ARN_V="${ARNS[$idx]:-}"
  OWNER="${CHAN_POD_MAP[$idx]:-unknown}"
  SUFFIX="${ARN_V:(-20)}"
  printf "  %-6s  %-12s  ...%s\n" "#$idx" "$OWNER" "$SUFFIX"
done
printf "\n"
for pod in $SFU_PODS; do
  note "  $pod: ${POD_CHAN_COUNTS[$pod]:-0} channel(s)"
done

# Assess spread: check whether any single pod owns > 60 % of channels.
MAX_ON_ONE=0
for pod in $SFU_PODS; do
  CNT="${POD_CHAN_COUNTS[$pod]:-0}"
  [ "$CNT" -gt "$MAX_ON_ONE" ] && MAX_ON_ONE="$CNT"
done
THRESHOLD=$(( (N_CHANNELS * 60 + 99) / 100 ))   # ceil(60 % of N_CHANNELS)
if [ "$MAX_ON_ONE" -le "$THRESHOLD" ] && [ "$POD_COUNT" -ge 2 ]; then
  ok "room-affinity spread confirmed: max channels on one pod = $MAX_ON_ONE (threshold $THRESHOLD)"
elif [ "$POD_COUNT" -lt 2 ]; then
  note "single pod cluster — spread check skipped"
else
  warn "channels not well spread: $MAX_ON_ONE/$N_CHANNELS on one pod (threshold $THRESHOLD)"
  warn "room-affinity may not be functioning or the cluster has fewer than 3 pods"
fi

# ── summary ───────────────────────────────────────────────────────────────────
hdr "summary"
note "$VIEWED/$N_CHANNELS viewers received >= ${MIN_BYTES} bytes"
note "Passed: $PASSC  Failed: $FAILC"

[ "$FAILC" -eq 0 ] && exit 0 || exit 1
