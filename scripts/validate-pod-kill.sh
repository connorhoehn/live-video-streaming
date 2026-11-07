#!/usr/bin/env bash
# Multi-pod fault-injection: kill the owner pod mid-stream and measure
# time-to-recovery (TTR) — defined as wall-clock seconds from
# `kubectl delete pod` until a fresh WHIP publish on a *different* pod
# succeeds (channel-scoped /api/channels/<arn>/producers shows ≥1 live
# producer with isPiped=false).
#
# Phase 2 landed: FailureDetector (6s DEAD) + AutoReclaimPolicy (500ms)
# + ~5s WHIP retry = ~12s recovery. Pass threshold: 12s (env: TTR_BUDGET).
#
# Modeled on scripts/validate-full-lifecycle.sh — same colour helpers,
# same trap-based cleanup, same wcli driver pod.

set -euo pipefail

NS=${NS:-live-streaming}
# No default token: use $ADMIN_TOKEN, else the cluster's admin-token Secret.
ADMIN_TOKEN="${ADMIN_TOKEN:-$(kubectl -n live-streaming get secret admin-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d 2>/dev/null)}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN, or create the admin-token Secret with hack/genadmin.sh}"
PUBLISH_SECS=${PUBLISH_SECS:-90}
TTR_BUDGET=${TTR_BUDGET:-12}
MESH_WAIT_SECS=${MESH_WAIT_SECS:-15}

# tty colour helpers (mirror validate-full-lifecycle.sh)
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

# Defensive: fail clean if kubectl missing.
if ! command -v kubectl >/dev/null 2>&1; then
  printf "ERROR: kubectl not found in PATH — this script needs a working cluster context.\n" >&2
  exit 2
fi
if ! command -v jq >/dev/null 2>&1; then
  printf "ERROR: jq not found in PATH.\n" >&2
  exit 2
fi

ARN=""
SFU0_IP=""
SFU1_IP=""
WCLI=""
SUMMARY="(no summary)"

cleanup() {
  set +e
  hdr "cleanup"
  if [ -n "$WCLI" ]; then
    kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c \
      "pkill -f 'wcli publish' 2>/dev/null; pkill -f 'wcli subscribe' 2>/dev/null; true" \
      >/dev/null 2>&1
    note "killed any stray wcli in $WCLI"
  fi
  if [ -n "$ARN" ]; then
    ARN_ENC_C=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
    # Try whichever sfu IP is currently reachable.
    for ip in "$SFU0_IP" "$SFU1_IP"; do
      [ -z "$ip" ] && continue
      kubectl -n "$NS" exec "$WCLI" -- \
        curl -sS --max-time 4 -X DELETE "http://$ip:3001/api/channels/$ARN_ENC_C" \
        -H "Authorization: Bearer $ADMIN_TOKEN" -o /dev/null >/dev/null 2>&1 && break
    done
    note "deleted channel $ARN"
  fi
  printf "\n${B}== final ==${N}\n  %s\n" "$SUMMARY"
}
trap cleanup EXIT

# ──────────────────────────────────────────────────────────────────────────────
hdr "1. discover wcli + sfu pods"
WCLI=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
if [ -z "$WCLI" ]; then bad "wcli pod not found (label app=wcli)"; SUMMARY="FAIL: wcli pod missing"; exit 1; fi
ok "wcli pod = $WCLI"

SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}' 2>/dev/null || true)
SFU1_IP=$(kubectl -n "$NS" get pod sfu-1 -o jsonpath='{.status.podIP}' 2>/dev/null || true)
if [ -z "$SFU0_IP" ] || [ -z "$SFU1_IP" ]; then
  bad "need sfu-0 and sfu-1 podIPs (got '$SFU0_IP' / '$SFU1_IP')"
  SUMMARY="FAIL: cluster needs ≥2 sfu replicas"
  exit 1
fi
ok "sfu-0=$SFU0_IP  sfu-1=$SFU1_IP"

# ──────────────────────────────────────────────────────────────────────────────
hdr "2. create channel"
CHAN=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -X POST "http://$SFU0_IP:3001/api/channels" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"name":"pod-kill-test"}' 2>/dev/null || true)
ARN=$(echo "$CHAN" | jq -r '.arn // empty' 2>/dev/null || true)
KEY=$(echo "$CHAN" | jq -r '.streamKey // empty' 2>/dev/null || true)
if [ -z "$ARN" ] || [ -z "$KEY" ]; then
  bad "channel create failed; response=$CHAN"
  SUMMARY="FAIL: channel create"
  exit 1
fi
ARN_ENC=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
ok "channel arn=$ARN"

# ──────────────────────────────────────────────────────────────────────────────
hdr "3. encode test source + start wcli WHIP publish on sfu-0"
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  rm -f /tmp/podkill-pub.log /tmp/podkill-pub.ivf /tmp/podkill-recover.log
  ffmpeg -hide_banner -loglevel error -y -f lavfi \
    -i 'testsrc2=size=640x360:rate=30' \
    -t $PUBLISH_SECS \
    -c:v libvpx -b:v 500k -deadline realtime /tmp/podkill-pub.ivf
" >/dev/null 2>&1
IVF_SIZE=$(kubectl -n "$NS" exec "$WCLI" -- stat -c '%s' /tmp/podkill-pub.ivf 2>/dev/null | tr -d ' \r\n' || echo 0)
if [ "${IVF_SIZE:-0}" -lt 1000 ]; then
  bad "failed to encode test .ivf (size=$IVF_SIZE)"
  SUMMARY="FAIL: ivf encode"
  exit 1
fi
ok "encoded test source (${IVF_SIZE} bytes)"

kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  nohup wcli publish \
    --url 'http://$SFU0_IP:3001/api/channels/$ARN_ENC/whip' \
    --stream-key '$KEY' \
    --file /tmp/podkill-pub.ivf \
    >/tmp/podkill-pub.log 2>&1 &
" >/dev/null 2>&1
ok "wcli publish launched on sfu-0"

# ──────────────────────────────────────────────────────────────────────────────
hdr "4. wait for mesh fan-out (sfu-1 sees piped producer; up to ${MESH_WAIT_SECS}s)"
MESH_OK=0
for i in $(seq 1 "$MESH_WAIT_SECS"); do
  # Use the channel-scoped producers API. The legacy
  # /api/mesh/pipe/producers endpoint was removed; the canonical
  # "do I have a piped producer for this channel?" check is
  # /api/channels/<arn>/producers filtering by isPiped=true.
  PIPED=$(kubectl -n "$NS" exec "$WCLI" -- \
    curl -sS --max-time 3 -H "Authorization: Bearer $ADMIN_TOKEN" \
    "http://$SFU1_IP:3001/api/channels/$ARN_ENC/producers" 2>/dev/null || echo '{}')
  PIPED_COUNT=$(echo "$PIPED" | jq '[.producers[]? | select(.isPiped == true)] | length' 2>/dev/null || echo 0)
  if [ "${PIPED_COUNT:-0}" -ge 1 ]; then
    MESH_OK=1
    break
  fi
  sleep 1
done
if [ "$MESH_OK" -eq 1 ]; then
  ok "mesh fan-out confirmed on sfu-1"
else
  bad "no mesh fan-out evidence on sfu-1 after ${MESH_WAIT_SECS}s"
  kubectl -n "$NS" exec "$WCLI" -- tail -20 /tmp/podkill-pub.log 2>/dev/null || true
  SUMMARY="FAIL: mesh did not establish before kill"
  exit 1
fi

# ──────────────────────────────────────────────────────────────────────────────
hdr "5. KILL owner pod sfu-0 and start TTR clock"
# Force-delete: skip graceful drain so the recovery path is the *unclean* one
# (ICE timeout + Redis key expiry) — the worst case the migration plan needs
# to improve.
KILL_T0=$(date +%s)
kubectl -n "$NS" delete pod sfu-0 --grace-period=0 --force >/dev/null 2>&1 || true
ok "sfu-0 deleted at T0=${KILL_T0}"

# Stop the publisher so we can re-publish on sfu-1 cleanly. The original
# WHIP transport is dead anyway once sfu-0 is gone.
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c \
  "pkill -f 'wcli publish' 2>/dev/null; true" >/dev/null 2>&1 || true

# ──────────────────────────────────────────────────────────────────────────────
hdr "6. attempt re-publish on sfu-1 until producer registers (budget ${TTR_BUDGET}s)"
# Loop: every 3s try a *fresh* short WHIP push to sfu-1 and check
# /api/channels/<arn>/producers there for a non-piped producer. The first
# one that lands is recovery.
TTR=""
ATTEMPT=0
while :; do
  NOW=$(date +%s)
  ELAPSED=$((NOW - KILL_T0))
  if [ "$ELAPSED" -gt "$TTR_BUDGET" ]; then
    note "exceeded TTR budget (${TTR_BUDGET}s) — stopping"
    break
  fi
  ATTEMPT=$((ATTEMPT+1))
  # Short publish — 6s — just enough to register a producer.
  #
  # Critical: NO inline `pkill -f 'wcli publish'` here. The publisher
  # was already terminated outside the loop (line 170-171). Re-killing
  # inside the loop matches our just-launched nohup'd wcli BEFORE it
  # finishes booting → SIGTERM during early init → zombie [wcli] in
  # `ps aux` and the log file is never created. Cross-pod-watch &
  # late-joiner validators don't do the inline pkill and their nohup
  # log files appear reliably. Surfaced 2026-05-13 (K6 agent research).
  #
  # `</dev/null` closes stdin so kubectl exec's session tear-down at
  # the end of `sh -c "..."` doesn't propagate to the child. `sleep
  # 0.3` lets wcli get past its argv-parse + fork before the parent
  # exits.
  kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
    nohup wcli publish \
      --url 'http://$SFU1_IP:3001/api/channels/$ARN_ENC/whip' \
      --stream-key '$KEY' \
      --file /tmp/podkill-pub.ivf \
      </dev/null >>/tmp/podkill-recover.log 2>&1 &
    sleep 0.3
  " >/dev/null 2>&1 || true
  # Probe for up to 3s
  for j in 1 2 3; do
    sleep 1
    PRODS=$(kubectl -n "$NS" exec "$WCLI" -- \
      curl -sS --max-time 3 -H "Authorization: Bearer $ADMIN_TOKEN" \
      "http://$SFU1_IP:3001/api/channels/$ARN_ENC/producers" 2>/dev/null || echo '[]')
    # /api/channels/<arn>/producers returns {"producers":[{isPiped,...}]}
    # — the legacy [..] top-level shape was retired. Pre-existing K6
    # pre-existing-bug, fixed 2026-05-13.
    COUNT=$(echo "$PRODS" | jq '[.producers[]? | select(.isPiped == false)] | length' 2>/dev/null || echo 0)
    if [ "${COUNT:-0}" -ge 1 ]; then
      RECOVER_T=$(date +%s)
      TTR=$((RECOVER_T - KILL_T0))
      break 2
    fi
  done
  note "attempt $ATTEMPT: still no live producer on sfu-1 (T+${ELAPSED}s)"
done

# ──────────────────────────────────────────────────────────────────────────────
hdr "7. result"
if [ -n "$TTR" ]; then
  printf "  time-to-recovery: ${G}%ss${N}\n" "$TTR"
  if [ "$TTR" -lt "$TTR_BUDGET" ]; then
    ok "TTR ${TTR}s < budget ${TTR_BUDGET}s"
    SUMMARY="PASS: time-to-recovery ${TTR}s (budget ${TTR_BUDGET}s, attempts=${ATTEMPT})"
    printf "\n${G}%s${N}\n" "$SUMMARY"
    exit 0
  else
    bad "TTR ${TTR}s ≥ budget ${TTR_BUDGET}s"
    SUMMARY="FAIL: time-to-recovery ${TTR}s exceeds budget ${TTR_BUDGET}s"
    printf "\n${R}%s${N}\n" "$SUMMARY"
    exit 1
  fi
else
  bad "no recovery within ${TTR_BUDGET}s"
  kubectl -n "$NS" exec "$WCLI" -- tail -30 /tmp/podkill-recover.log 2>/dev/null || true
  SUMMARY="FAIL: no recovery within ${TTR_BUDGET}s budget"
  printf "\n${R}%s${N}\n" "$SUMMARY"
  exit 1
fi
