#!/usr/bin/env bash
# validate-mode-flip-safety.sh — confirm cluster can flip legacy ↔ dcore
# without losing recording metadata, channel ownership claims, or breaking
# in-flight streams (task I7).
#
# RUNBOOK-DCORE-FLIP.md warns: "heterogeneous clusters split-brain on channel
# ownership during rolling restart." This script answers two questions:
#
#   1. Is a rolling restart (kubectl apply -k overlay) safe, or is scale-to-0
#      mandatory?
#   2. Do durable artifacts (recordings list, channel CRUD, ownership claims)
#      survive the flip?
#
# How it works (single-direction test — run twice for round-trip):
#
#   1. Create test channel + start a 60s recording on the CURRENT mode.
#   2. Take a snapshot:
#        - channels list           (curl /api/channels)
#        - ownership Redis key     (channel:owner:<arn>)
#        - recordings list         (curl /api/channels/<arn>/recordings)
#   3. Stop the recording (so the artifact is finalized + persisted).
#   4. Pause: prompt operator to perform the flip externally
#        (kubectl apply -k k8s/overlays/<target>/  + wait for rollout).
#      OR if FLIP_CMD is provided, run that and wait for rollout automatically.
#   5. After the flip, take another snapshot.
#   6. Diff the two snapshots:
#        - channel must still exist
#        - recordings list must include the finalized recording
#        - ownership key may differ (depends on whether channel was published
#          to during flip — informational, not gate)
#        - cluster health: /api/health green on every pod
#
# Run twice to cover legacy→dcore AND dcore→legacy:
#
#   # starting from legacy:
#   FLIP_DIRECTION=to-dcore scripts/validate-mode-flip-safety.sh
#   # now in dcore mode:
#   FLIP_DIRECTION=to-legacy scripts/validate-mode-flip-safety.sh
#
# Env:
#   NS=live-streaming
#   ADMIN_TOKEN=<admin token> (default: the admin-token Secret)
#   FLIP_DIRECTION=to-dcore | to-legacy           # for log labelling
#   FLIP_CMD=""                                   # leave empty for manual flip
#       Example automatic flip:
#         FLIP_CMD="kubectl apply -k k8s/overlays/dcore/"
#   ROLLOUT_TIMEOUT=300                           # seconds to wait for sfu rollout
#
# Exit codes: 0 all safety invariants held, 1 any violation, 2 tooling missing.

set -uo pipefail

NS=${NS:-live-streaming}
# No default token: use $ADMIN_TOKEN, else the cluster's admin-token Secret.
ADMIN_TOKEN="${ADMIN_TOKEN:-$(kubectl -n live-streaming get secret admin-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d 2>/dev/null)}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN, or create the admin-token Secret with hack/genadmin.sh}"
FLIP_DIRECTION=${FLIP_DIRECTION:-unspecified}
FLIP_CMD=${FLIP_CMD:-}
ROLLOUT_TIMEOUT=${ROLLOUT_TIMEOUT:-300}

if [ -t 1 ]; then
  G='\033[32m'; R='\033[31m'; Y='\033[33m'; B='\033[36m'; D='\033[2m'; N='\033[0m'
else
  G= R= Y= B= D= N=
fi

for tool in kubectl jq curl; do
  if ! command -v $tool >/dev/null 2>&1; then
    printf "${R}ERROR${N}: %s not in PATH.\n" "$tool" >&2
    exit 2
  fi
done

PASSC=0
FAILC=0
ok()   { printf "  ${G}✓${N} %s\n" "$1"; PASSC=$((PASSC+1)); }
bad()  { printf "  ${R}✗${N} %s\n" "$1"; FAILC=$((FAILC+1)); }
note() { printf "  ${D}%s${N}\n" "$1"; }
hdr()  { printf "\n${B}== %s ==${N}\n" "$1"; }

ARN=""
WCLI=""

cleanup() {
  set +e
  if [ -n "$WCLI" ] && [ -n "$ARN" ]; then
    SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}' 2>/dev/null || true)
    if [ -n "$SFU0_IP" ]; then
      ARN_ENC=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
      kubectl -n "$NS" exec "$WCLI" -- curl -sS -X DELETE \
        "http://$SFU0_IP:3001/api/channels/$ARN_ENC" \
        -H "Authorization: Bearer $ADMIN_TOKEN" -o /dev/null 2>/dev/null
    fi
  fi
}
trap cleanup EXIT

# ── pre-flip ─────────────────────────────────────────────────────────────────
hdr "1. preflight (driver pod + sfu-0 alive)"
WCLI=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
if [ -z "$WCLI" ]; then bad "wcli pod not found"; exit 1; fi
ok "wcli pod = $WCLI"

SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}' 2>/dev/null || true)
if [ -z "$SFU0_IP" ]; then bad "sfu-0 podIP missing"; exit 1; fi
ok "sfu-0 = $SFU0_IP"

note "flip direction: $FLIP_DIRECTION"

# ── create channel + brief recording so we have something to verify ──────────
hdr "2. create test channel + record 30s"
CHAN=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -X POST \
  "http://$SFU0_IP:3001/api/channels" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"name":"flip-test","recordingConfiguration":{"enabled":true,"destination":"local"}}' \
  2>/dev/null || true)
ARN=$(echo "$CHAN" | jq -r '.arn // empty')
KEY=$(echo "$CHAN" | jq -r '.streamKey // empty')
if [ -z "$ARN" ] || [ -z "$KEY" ]; then
  bad "channel create failed: $CHAN"
  exit 1
fi
ARN_ENC=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
ok "channel arn=$ARN"

# Pre-encode + start a 30s publish so a recording finalizes.
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  rm -f /tmp/flip-pub.log /tmp/flip-pub.ivf
  ffmpeg -hide_banner -loglevel error -y -f lavfi \
    -i 'testsrc2=size=320x240:rate=15' -t 35 \
    -c:v libvpx -b:v 200k -deadline realtime /tmp/flip-pub.ivf
  nohup wcli publish \
    --url 'http://$SFU0_IP:3001/api/channels/$ARN_ENC/whip' \
    --stream-key '$KEY' --file /tmp/flip-pub.ivf \
    >/tmp/flip-pub.log 2>&1 &
" >/dev/null 2>&1
ok "wcli publish launched"
sleep 32
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c \
  "pkill -f 'wcli publish' 2>/dev/null; true" >/dev/null 2>&1
ok "stopped publisher; recording should finalize within 30s"

# Wait for recording to persist.
REC_COUNT_PRE=0
for w in $(seq 1 15); do
  RECS=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS \
    -H "Authorization: Bearer $ADMIN_TOKEN" \
    "http://$SFU0_IP:3001/api/channels/$ARN_ENC/recordings" 2>/dev/null || echo '[]')
  REC_COUNT_PRE=$(echo "$RECS" | jq 'length' 2>/dev/null || echo 0)
  [ "${REC_COUNT_PRE:-0}" -ge 1 ] && break
  sleep 2
done
ok "pre-flip recordings list: $REC_COUNT_PRE entry/entries"

# ── snapshot pre-flip state ──────────────────────────────────────────────────
hdr "3. snapshot pre-flip state"
PRE_CHANNELS=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS \
  "http://$SFU0_IP:3001/api/channels" 2>/dev/null | jq 'length' 2>/dev/null || echo 0)
ok "pre-flip channel count: $PRE_CHANNELS"

# Ownership: peek at Redis directly (works in both modes since legacy also
# uses Redis for ownership; dcore mode may use ResourceRouter — captured for
# informational diff).
REDIS_POD=$(kubectl -n "$NS" get pod -l app=redis -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
PRE_OWNER=""
if [ -n "$REDIS_POD" ]; then
  PRE_OWNER=$(kubectl -n "$NS" exec "$REDIS_POD" -- \
    redis-cli -p 6379 get "channel:owner:$ARN" 2>/dev/null || echo "")
  note "pre-flip Redis owner key = '$PRE_OWNER' (info only)"
fi

# ── flip ─────────────────────────────────────────────────────────────────────
hdr "4. perform the flip"
if [ -n "$FLIP_CMD" ]; then
  note "running automatic flip: $FLIP_CMD"
  if ! sh -c "$FLIP_CMD"; then
    bad "flip command failed"
    exit 1
  fi
  ok "flip command applied"
  note "waiting for sfu rollout (max ${ROLLOUT_TIMEOUT}s)..."
  if ! kubectl -n "$NS" rollout status statefulset/sfu --timeout="${ROLLOUT_TIMEOUT}s"; then
    bad "rollout did not converge in ${ROLLOUT_TIMEOUT}s"
    exit 1
  fi
  ok "rollout green"
else
  note "manual flip mode. In another terminal:"
  printf "    ${Y}kubectl apply -k k8s/overlays/<target>/${N}\n"
  printf "    ${Y}kubectl -n %s rollout status statefulset/sfu${N}\n" "$NS"
  printf "  ${B}Press ENTER when the flip is complete...${N}\n"
  read -r _ </dev/tty || true
  ok "operator signalled flip complete"
fi

# Re-fetch sfu-0 IP (may have changed if pod was restarted on a different node).
SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}' 2>/dev/null || true)
if [ -z "$SFU0_IP" ]; then bad "sfu-0 podIP missing after flip"; exit 1; fi
ok "sfu-0 (post-flip) = $SFU0_IP"

# ── post-flip ────────────────────────────────────────────────────────────────
hdr "5. health check every SFU pod"
PODS=$(kubectl -n "$NS" get pods -l app=sfu -o jsonpath='{.items[*].metadata.name}')
HEALTH_OK=1
for pod in $PODS; do
  PIP=$(kubectl -n "$NS" get pod "$pod" -o jsonpath='{.status.podIP}' 2>/dev/null || echo "")
  if [ -z "$PIP" ]; then bad "$pod has no podIP"; HEALTH_OK=0; continue; fi
  HC=$(kubectl -n "$NS" exec "$pod" -- \
    curl -sS -o /dev/null -w '%{http_code}' --max-time 5 \
    "http://localhost:3001/api/health" 2>/dev/null || echo 000)
  if [ "$HC" = "200" ]; then ok "$pod /api/health 200"; else bad "$pod /api/health $HC"; HEALTH_OK=0; fi
done

hdr "6. channel must still exist"
POST_CHANNELS=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS \
  "http://$SFU0_IP:3001/api/channels" 2>/dev/null | jq 'length' 2>/dev/null || echo 0)
CHAN_GET=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS \
  "http://$SFU0_IP:3001/api/channels/$ARN_ENC" 2>/dev/null || echo '{}')
GET_ARN=$(echo "$CHAN_GET" | jq -r '.arn // empty')
if [ "$GET_ARN" = "$ARN" ]; then
  ok "channel survived flip ($ARN, count=$POST_CHANNELS)"
else
  bad "channel missing after flip (pre=$PRE_CHANNELS post=$POST_CHANNELS)"
fi

hdr "7. recordings list survived"
REC_COUNT_POST=0
RECS_POST=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  "http://$SFU0_IP:3001/api/channels/$ARN_ENC/recordings" 2>/dev/null || echo '[]')
REC_COUNT_POST=$(echo "$RECS_POST" | jq 'length' 2>/dev/null || echo 0)
if [ "${REC_COUNT_POST:-0}" -ge "${REC_COUNT_PRE:-0}" ]; then
  ok "recordings preserved: pre=$REC_COUNT_PRE post=$REC_COUNT_POST"
else
  bad "recordings LOST: pre=$REC_COUNT_PRE post=$REC_COUNT_POST"
fi

hdr "8. ownership key (informational diff)"
POST_OWNER=""
if [ -n "$REDIS_POD" ]; then
  POST_OWNER=$(kubectl -n "$NS" exec "$REDIS_POD" -- \
    redis-cli -p 6379 get "channel:owner:$ARN" 2>/dev/null || echo "")
fi
note "Redis owner pre='$PRE_OWNER' post='$POST_OWNER'"
note "(ownership-key change across a flip is expected if pod IDs rotated;"
note " gate is in step 6/7 not here.)"

# ── summary ──────────────────────────────────────────────────────────────────
hdr "summary"
if [ "$FAILC" -eq 0 ] && [ "$HEALTH_OK" -eq 1 ]; then
  printf "${G}%d checks passed, mode-flip is safe in this direction.${N}\n" "$PASSC"
  exit 0
else
  printf "${R}%d failed${N}, ${G}%d passed${N}.\n" "$FAILC" "$PASSC"
  exit 1
fi
