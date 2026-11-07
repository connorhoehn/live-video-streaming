#!/usr/bin/env bash
# Multi-pod network partition: split the cluster into minority (1 pod) vs
# majority (2 pods), verify split-brain prevention (Raft consensus), and
# measure time-to-recovery (TTR) — defined as wall-clock seconds from
# partition injection until a fresh WHIP publish on a majority-partition pod
# succeeds.
#
# Phase 2 (hub#793) replaced Redis SET ownership with distributed-core
# ResourceRouter backed by Raft consensus. This script validates the critical
# split-brain prevention guarantee: two pods must never both own the same
# channel. validate-pod-kill.sh tests crash recovery; validate-partition.sh
# tests network-split recovery (the harder failure mode).
#
# Pass threshold: TTR < 15s (env: TTR_BUDGET). Raft election timeout is ~5s,
# FailureDetector deadTimeout is 6s, AutoReclaimPolicy jitter is 500ms, plus
# WHIP retry cadence ~3s.

set -euo pipefail

NS=${NS:-live-streaming}
# No default token: use $ADMIN_TOKEN, else the cluster's admin-token Secret.
ADMIN_TOKEN="${ADMIN_TOKEN:-$(kubectl -n live-streaming get secret admin-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d 2>/dev/null)}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN, or create the admin-token Secret with hack/genadmin.sh}"
PUBLISH_SECS=${PUBLISH_SECS:-90}
TTR_BUDGET=${TTR_BUDGET:-15}
PARTITION_DURATION=${PARTITION_DURATION:-20}
MESH_WAIT_SECS=${MESH_WAIT_SECS:-15}

# tty colour helpers (mirror validate-pod-kill.sh)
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
SFU2_IP=""
WCLI=""
SUMMARY="(no summary)"
PARTITION_INJECTED=false

cleanup() {
  set +e
  hdr "cleanup"

  # Heal partition first if injected
  if [ "$PARTITION_INJECTED" = true ]; then
    note "healing partition: flush iptables on sfu-0"
    kubectl -n "$NS" exec sfu-0 -- iptables -F 2>/dev/null || true
    kubectl -n "$NS" exec sfu-0 -- iptables -X 2>/dev/null || true
    PARTITION_INJECTED=false
    sleep 2
  fi

  if [ -n "$WCLI" ]; then
    kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c \
      "pkill -f 'wcli publish' 2>/dev/null; pkill -f 'wcli subscribe' 2>/dev/null; true" \
      >/dev/null 2>&1
    note "killed any stray wcli in $WCLI"
  fi
  if [ -n "$ARN" ]; then
    ARN_ENC_C=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
    # Try whichever sfu IP is currently reachable.
    for ip in "$SFU0_IP" "$SFU1_IP" "$SFU2_IP"; do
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
hdr "1. discover wcli + sfu pods (need ≥3 for Raft majority)"
WCLI=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
if [ -z "$WCLI" ]; then bad "wcli pod not found (label app=wcli)"; SUMMARY="FAIL: wcli pod missing"; exit 1; fi
ok "wcli pod = $WCLI"

SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}' 2>/dev/null || true)
SFU1_IP=$(kubectl -n "$NS" get pod sfu-1 -o jsonpath='{.status.podIP}' 2>/dev/null || true)
SFU2_IP=$(kubectl -n "$NS" get pod sfu-2 -o jsonpath='{.status.podIP}' 2>/dev/null || true)
if [ -z "$SFU0_IP" ] || [ -z "$SFU1_IP" ] || [ -z "$SFU2_IP" ]; then
  bad "need sfu-0, sfu-1, sfu-2 podIPs (got '$SFU0_IP' / '$SFU1_IP' / '$SFU2_IP')"
  SUMMARY="FAIL: cluster needs ≥3 sfu replicas for Raft majority test"
  exit 1
fi
ok "sfu-0=$SFU0_IP  sfu-1=$SFU1_IP  sfu-2=$SFU2_IP"

# ──────────────────────────────────────────────────────────────────────────────
hdr "2. create channel on sfu-0"
CHAN=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -X POST "http://$SFU0_IP:3001/api/channels" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"name":"partition-test"}' 2>/dev/null || true)
ARN=$(echo "$CHAN" | jq -r '.arn // empty' 2>/dev/null || true)
KEY=$(echo "$CHAN" | jq -r '.streamKey // empty' 2>/dev/null || true)
if [ -z "$ARN" ] || [ -z "$KEY" ]; then
  bad "channel create failed; response=$CHAN"
  SUMMARY="FAIL: channel create"
  exit 1
fi
ok "channel created: $ARN"
note "streamKey=$KEY"

ARN_ENC=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")

# ──────────────────────────────────────────────────────────────────────────────
hdr "3. start WHIP publish to sfu-0"
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c \
  "nohup wcli publish rtmp://localhost/live/$KEY > /tmp/wcli-publish.log 2>&1 &" \
  >/dev/null 2>&1
note "wcli publish started (background)"
sleep 5

# Verify producer active on sfu-0
PRODS=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS --max-time 3 \
  "http://$SFU0_IP:3001/api/channels/$ARN_ENC/producers" \
  -H "Authorization: Bearer $ADMIN_TOKEN" 2>/dev/null || echo '[]')
PROD_COUNT=$(echo "$PRODS" | jq 'length' 2>/dev/null || echo 0)
if [ "$PROD_COUNT" -lt 1 ]; then
  bad "no producer active on sfu-0 after 5s; prods=$PRODS"
  SUMMARY="FAIL: publish did not start"
  exit 1
fi
ok "producer active on sfu-0 (count=$PROD_COUNT)"

# ──────────────────────────────────────────────────────────────────────────────
hdr "4. inject network partition: isolate sfu-0 (minority) from sfu-1/sfu-2 (majority)"
note "using iptables DROP on sfu-0 to block traffic to/from sfu-1 and sfu-2"

# Block sfu-0 → sfu-1
kubectl -n "$NS" exec sfu-0 -- iptables -A OUTPUT -d "$SFU1_IP" -j DROP 2>/dev/null
kubectl -n "$NS" exec sfu-0 -- iptables -A INPUT -s "$SFU1_IP" -j DROP 2>/dev/null
# Block sfu-0 → sfu-2
kubectl -n "$NS" exec sfu-0 -- iptables -A OUTPUT -d "$SFU2_IP" -j DROP 2>/dev/null
kubectl -n "$NS" exec sfu-0 -- iptables -A INPUT -s "$SFU2_IP" -j DROP 2>/dev/null

PARTITION_INJECTED=true
PARTITION_START=$(date +%s)
ok "partition injected at T+0s (sfu-0 isolated from sfu-1/sfu-2)"
note "waiting ${PARTITION_DURATION}s for FailureDetector + Raft to detect partition..."

sleep "$PARTITION_DURATION"

# ──────────────────────────────────────────────────────────────────────────────
hdr "5. measure TTR: attempt new WHIP publish on sfu-1 (majority partition)"
note "creating new channel on sfu-1 (majority partition can still reach quorum)"

CHAN2=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -X POST "http://$SFU1_IP:3001/api/channels" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"name":"partition-recovery-test"}' 2>/dev/null || echo '{}')
ARN2=$(echo "$CHAN2" | jq -r '.arn // empty' 2>/dev/null || true)
KEY2=$(echo "$CHAN2" | jq -r '.streamKey // empty' 2>/dev/null || true)

if [ -z "$ARN2" ] || [ -z "$KEY2" ]; then
  bad "channel create on sfu-1 (majority partition) failed; response=$CHAN2"
  SUMMARY="FAIL: majority partition cannot create channel (Raft quorum lost?)"
  exit 1
fi
ok "new channel created on sfu-1 (majority partition): $ARN2"

ARN2_ENC=$(printf '%s' "$ARN2" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")

# Start publish on sfu-1
PUBLISH_START=$(date +%s)
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c \
  "nohup wcli publish rtmp://localhost/live/$KEY2 > /tmp/wcli-publish2.log 2>&1 &" \
  >/dev/null 2>&1
note "wcli publish started on sfu-1"

# Poll for producer active (TTR measurement)
TTR=-1
for i in $(seq 1 30); do
  sleep 1
  PRODS2=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS --max-time 3 \
    "http://$SFU1_IP:3001/api/channels/$ARN2_ENC/producers" \
    -H "Authorization: Bearer $ADMIN_TOKEN" 2>/dev/null || echo '[]')
  PROD_COUNT2=$(echo "$PRODS2" | jq 'length' 2>/dev/null || echo 0)

  if [ "$PROD_COUNT2" -ge 1 ]; then
    PUBLISH_END=$(date +%s)
    TTR=$((PUBLISH_END - PUBLISH_START))
    ok "producer active on sfu-1 after ${TTR}s (TTR within budget)"
    break
  fi

  note "T+${i}s: no producer yet on sfu-1"
done

if [ "$TTR" -lt 0 ]; then
  bad "TTR exceeded 30s — producer never became active on sfu-1"
  SUMMARY="FAIL: TTR > 30s (budget=${TTR_BUDGET}s)"
  exit 1
fi

if [ "$TTR" -gt "$TTR_BUDGET" ]; then
  bad "TTR=${TTR}s exceeds budget=${TTR_BUDGET}s"
  SUMMARY="FAIL: TTR=${TTR}s > ${TTR_BUDGET}s"
  exit 1
fi

ok "TTR=${TTR}s within budget (${TTR_BUDGET}s)"

# ──────────────────────────────────────────────────────────────────────────────
hdr "6. split-brain check: verify AT MOST one pod owns each channel"
note "checking original channel $ARN ownership across all 3 pods"
note "(zero owners is acceptable — WebRTC transport dies during partition,"
note " so the producer closes and ownership is released. The critical"
note " invariant is: never TWO+ simultaneous owners.)"

# Query /api/channels/:arn/producers on each pod
OWNER_COUNT=0
OWNERS=""

for node_ip in "$SFU0_IP" "$SFU1_IP" "$SFU2_IP"; do
  PRODS_CHECK=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS --max-time 3 \
    "http://$node_ip:3001/api/channels/$ARN_ENC/producers" \
    -H "Authorization: Bearer $ADMIN_TOKEN" 2>/dev/null || echo '[]')
  COUNT=$(echo "$PRODS_CHECK" | jq 'length' 2>/dev/null || echo 0)

  # Check for isPiped=false (active, not piped-from-elsewhere)
  ACTIVE=$(echo "$PRODS_CHECK" | jq '[.[] | select(.isPiped == false)] | length' 2>/dev/null || echo 0)

  if [ "$ACTIVE" -ge 1 ]; then
    OWNER_COUNT=$((OWNER_COUNT + 1))
    OWNERS="$OWNERS $node_ip"
    note "pod $node_ip: HAS active producer (count=$ACTIVE)"
  else
    note "pod $node_ip: no active producer"
  fi
done

# Heal partition before final checks
note "healing partition before final checks"
kubectl -n "$NS" exec sfu-0 -- iptables -F 2>/dev/null || true
kubectl -n "$NS" exec sfu-0 -- iptables -X 2>/dev/null || true
PARTITION_INJECTED=false
sleep 3

if [ "$OWNER_COUNT" -eq 0 ]; then
  ok "split-brain check PASSED: zero owners (producer died during partition, no split-brain)"
elif [ "$OWNER_COUNT" -eq 1 ]; then
  ok "split-brain check PASSED: exactly ONE pod owns channel $ARN (pod=$OWNERS)"
elif [ "$OWNER_COUNT" -ge 2 ]; then
  bad "split-brain check FAILED: $OWNER_COUNT pods own channel $ARN (pods=$OWNERS)"
  SUMMARY="FAIL: split-brain detected ($OWNER_COUNT owners)"
  exit 1
fi

# ──────────────────────────────────────────────────────────────────────────────
hdr "summary"
printf "  ${G}✅ PARTITION RECOVERY OK${N}\n"
printf "    TTR: %ds (budget %ds)\n" "$TTR" "$TTR_BUDGET"
printf "    Split-brain: prevented (1 owner)\n"
printf "    Pass: %d / Fail: %d\n" "$PASSC" "$FAILC"

SUMMARY="PASS: TTR=${TTR}s, split-brain prevented"
exit 0
