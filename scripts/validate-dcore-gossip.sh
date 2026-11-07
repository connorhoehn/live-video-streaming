#!/usr/bin/env bash
# validate-dcore-gossip.sh — regression guard for defect 2c.
#
# In dcore mode (USE_DISTRIBUTED_CORE=true), every SFU pod must:
#   1. See every other SFU pod in `/api/nodes` (gossip converged)
#   2. Successfully fan out a WHIP producer to its peers as a piped
#      producer (mesh-pipe path actually carrying data through the
#      converged gossip membership)
#
# Defect 2c: `ClusterCommunication.joinCluster()` was called exactly once
# at startup; under k8s rolling startup the JOIN sends raced peers'
# listener bind and failed silently (the `communication-error` event
# has no listener). The gossip timer then short-circuited at
# `aliveMembers<=1`, never recovering. Fixed in distributed-core commit
# 52dc30a — re-attempt joinCluster() on every gossip tick while alone.
#
# This script verifies the fix end-to-end against a live cluster
# already in dcore mode. Run AFTER applying the dcore overlay + setting
# the image tag:
#
#   kubectl apply -k k8s/overlays/dcore/
#   kubectl -n live-streaming set image statefulset/sfu sfu=<tilt-image>
#   kubectl -n live-streaming rollout status statefulset/sfu
#   scripts/validate-dcore-gossip.sh
#
# Env:
#   NS=live-streaming
#   ADMIN_TOKEN=admin
#   GOSSIP_SETTLE_SEC=20      # how long to wait for full convergence
#   PUBLISH_SECS=30           # how long the WHIP publisher runs
#   FANOUT_WAIT_SEC=15        # max wait for piped producer to appear on peer
#
# Exit codes: 0 all invariants hold, 1 any violation, 2 tooling missing.

set -uo pipefail

NS=${NS:-live-streaming}
# No default token: use $ADMIN_TOKEN, else the cluster's admin-token Secret.
ADMIN_TOKEN="${ADMIN_TOKEN:-$(kubectl -n live-streaming get secret admin-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d 2>/dev/null)}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN, or create the admin-token Secret with hack/genadmin.sh}"
GOSSIP_SETTLE_SEC=${GOSSIP_SETTLE_SEC:-20}
PUBLISH_SECS=${PUBLISH_SECS:-30}
FANOUT_WAIT_SEC=${FANOUT_WAIT_SEC:-15}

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

for tool in kubectl jq; do
  if ! command -v $tool >/dev/null 2>&1; then
    printf "${R}ERROR${N}: %s not in PATH\n" "$tool" >&2
    exit 2
  fi
done

ARN=""
WCLI=""
cleanup() {
  set +e
  if [ -n "$WCLI" ]; then
    kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c \
      "pkill -f 'wcli publish' 2>/dev/null; true" >/dev/null 2>&1
  fi
  if [ -n "$ARN" ] && [ -n "${SFU0_IP:-}" ] && [ -n "$WCLI" ]; then
    ARN_ENC_C=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
    kubectl -n "$NS" exec "$WCLI" -- curl -sS --max-time 4 \
      -X DELETE -H "Authorization: Bearer $ADMIN_TOKEN" \
      "http://$SFU0_IP:3001/api/channels/$ARN_ENC_C" -o /dev/null 2>/dev/null || true
  fi
}
trap cleanup EXIT

hdr "0. preflight — every pod in dcore mode"
PODS=$(kubectl -n "$NS" get pods -l app=sfu -o jsonpath='{.items[*].metadata.name}')
if [ -z "$PODS" ]; then bad "no sfu pods"; exit 1; fi
NUM_PODS=$(echo $PODS | wc -w | tr -d ' ')
if [ "$NUM_PODS" -lt 2 ]; then
  bad "need ≥2 sfu pods for gossip convergence; have $NUM_PODS"
  exit 1
fi
ok "found $NUM_PODS sfu pods: $PODS"
# Per-pod USE_DISTRIBUTED_CORE env probe removed 2026-06-01 — flag was
# deleted from source; dcore is unconditionally on.

hdr "1. gossip convergence — every pod must see every peer"
note "settling ${GOSSIP_SETTLE_SEC}s..."
sleep "$GOSSIP_SETTLE_SEC"

# Build the canonical sorted peer list once.
EXPECTED_PEERS=$(echo $PODS | tr ' ' '\n' | sort | tr '\n' ' ' | sed 's/ $//')

CONVERGED=1
for pod in $PODS; do
  SEEN=$(kubectl -n "$NS" exec "$pod" -- \
    curl -sS --max-time 4 http://localhost:3001/api/nodes 2>/dev/null | \
    jq -r '.[].id' 2>/dev/null | sort | tr '\n' ' ' | sed 's/ $//')
  if [ "$SEEN" = "$EXPECTED_PEERS" ]; then
    ok "$pod sees [$SEEN]"
  else
    bad "$pod sees [$SEEN], expected [$EXPECTED_PEERS]"
    CONVERGED=0
  fi
done

if [ "$CONVERGED" -ne 1 ]; then
  printf "\n${R}GATE FAIL — gossip not converged. Defect 2c regression.${N}\n"
  exit 1
fi

hdr "2. cross-pod producer fan-out"
WCLI=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}' 2>/dev/null)
if [ -z "$WCLI" ]; then bad "wcli pod not found (label app=wcli)"; exit 1; fi
ok "wcli driver = $WCLI"

SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}' 2>/dev/null)
SFU1_IP=$(kubectl -n "$NS" get pod sfu-1 -o jsonpath='{.status.podIP}' 2>/dev/null)
[ -z "$SFU0_IP" ] || [ -z "$SFU1_IP" ] && { bad "sfu-0 / sfu-1 IP missing"; exit 1; }

CHAN=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -X POST \
  "http://$SFU0_IP:3001/api/channels" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"name":"dcore-gossip-test"}' 2>/dev/null)
ARN=$(echo "$CHAN" | jq -r '.arn // empty')
KEY=$(echo "$CHAN" | jq -r '.streamKey // empty')
if [ -z "$ARN" ] || [ -z "$KEY" ]; then
  bad "channel create failed: $CHAN"; exit 1
fi
ARN_ENC=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
ok "test channel created: $ARN"

kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  rm -f /tmp/gossip-pub.log /tmp/gossip-pub.ivf
  ffmpeg -hide_banner -loglevel error -y -f lavfi \
    -i 'testsrc2=size=320x240:rate=15' -t $((PUBLISH_SECS + 5)) \
    -c:v libvpx -b:v 200k -deadline realtime /tmp/gossip-pub.ivf
  nohup wcli publish \
    --url 'http://$SFU0_IP:3001/api/channels/$ARN_ENC/whip' \
    --stream-key '$KEY' --file /tmp/gossip-pub.ivf \
    >/tmp/gossip-pub.log 2>&1 &
" >/dev/null 2>&1
ok "wcli publish launched on sfu-0"

# Wait for the producer to be registered on sfu-0.
SFU0_OK=0
for i in $(seq 1 10); do
  N=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS --max-time 3 \
    -H "Authorization: Bearer $ADMIN_TOKEN" \
    "http://$SFU0_IP:3001/api/channels/$ARN_ENC/producers" 2>/dev/null | \
    jq '.producers | length' 2>/dev/null || echo 0)
  if [ "${N:-0}" -ge 1 ]; then SFU0_OK=1; break; fi
  sleep 1
done
if [ "$SFU0_OK" -ne 1 ]; then
  bad "no producer on sfu-0 after 10s (publisher failed)"; exit 1
fi
ok "producer registered on sfu-0"

# Wait for fan-out to sfu-1.
FANOUT_OK=0
for i in $(seq 1 "$FANOUT_WAIT_SEC"); do
  N_PIPED=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS --max-time 3 \
    -H "Authorization: Bearer $ADMIN_TOKEN" \
    "http://$SFU1_IP:3001/api/channels/$ARN_ENC/producers" 2>/dev/null | \
    jq '[.producers[] | select(.isPiped == true)] | length' 2>/dev/null || echo 0)
  if [ "${N_PIPED:-0}" -ge 1 ]; then FANOUT_OK=1; break; fi
  sleep 1
done
if [ "$FANOUT_OK" -eq 1 ]; then
  ok "piped producer visible on sfu-1 (fan-out worked)"
else
  bad "no piped producer on sfu-1 after ${FANOUT_WAIT_SEC}s"
  printf "    sfu-0 mesh-pipe logs:\n"
  kubectl -n "$NS" logs sfu-0 --since=60s 2>&1 | grep -iE 'mesh-pipe|fanout|piped' | tail -10 | sed 's/^/      /'
fi

hdr "summary"
if [ "$FAILC" -eq 0 ]; then
  printf "${G}all %d checks passed.${N}\n" "$PASSC"
  printf "${G}defect 2c gossip-convergence regression test: PASS${N}\n"
  exit 0
else
  printf "${R}%d failed${N}, ${G}%d passed${N}.\n" "$FAILC" "$PASSC"
  exit 1
fi
