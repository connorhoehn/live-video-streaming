#!/usr/bin/env bash
set -euo pipefail

# Multi-pod network partition canary test.
# Isolates sfu-2 from sfu-0 and sfu-1 on gossip ports, verifies the
# failure detector marks sfu-2 as suspect/dead, then heals the partition
# and confirms the cluster reconverges to 3 active nodes.
#
# Cluster: StatefulSet "sfu" (3 pods) in namespace "live-streaming".
# Gossip ports: sfu-0:4101, sfu-1:4102, sfu-2:4103.
# Failure detector: deadTimeoutMs=6000.
#
# Requires: NET_ADMIN capability on pods (for iptables inside container).

NS=live-streaming
GOSSIP_PORTS="4101,4102,4103"

# --- helpers ---

pod_ip() {
  kubectl -n "$NS" get pod "sfu-$1" -o jsonpath='{.status.podIP}'
}

drop_traffic() {
  local pod=$1 target_ip=$2
  kubectl -n "$NS" exec "$pod" -- \
    iptables -A INPUT -s "$target_ip" -p tcp --match multiport --dports "$GOSSIP_PORTS" -j DROP
  kubectl -n "$NS" exec "$pod" -- \
    iptables -A OUTPUT -d "$target_ip" -p tcp --match multiport --dports "$GOSSIP_PORTS" -j DROP
}

heal_traffic() {
  local pod=$1 target_ip=$2
  kubectl -n "$NS" exec "$pod" -- \
    iptables -D INPUT -s "$target_ip" -p tcp --match multiport --dports "$GOSSIP_PORTS" -j DROP 2>/dev/null || true
  kubectl -n "$NS" exec "$pod" -- \
    iptables -D OUTPUT -d "$target_ip" -p tcp --match multiport --dports "$GOSSIP_PORTS" -j DROP 2>/dev/null || true
}

IP0=""
IP1=""

cleanup() {
  echo
  echo "=== cleanup: removing iptables rules ==="
  if [[ -z "$IP0" ]]; then IP0=$(pod_ip 0 2>/dev/null || true); fi
  if [[ -z "$IP1" ]]; then IP1=$(pod_ip 1 2>/dev/null || true); fi
  [[ -n "$IP0" ]] && heal_traffic sfu-2 "$IP0"
  [[ -n "$IP1" ]] && heal_traffic sfu-2 "$IP1"
  echo "  done"
}
trap cleanup EXIT

# --- step 1: verify cluster health ---

echo "=== step 1: verify all 3 pods running and cluster healthy ==="
kubectl -n "$NS" get pods -l app=sfu -o wide --no-headers
echo

NODE_COUNT=$(kubectl -n "$NS" exec sfu-0 -- curl -s http://localhost:3001/api/nodes \
  2>/dev/null | python3 -c "
import sys,json
try:
  nodes=json.load(sys.stdin)
  print(len([n for n in nodes if n.get('status','active') in ('active','alive','')]))
except: print(0)
")
echo "  active nodes visible from sfu-0: $NODE_COUNT"
if [[ "$NODE_COUNT" -lt 3 ]]; then
  echo "  FAIL: expected 3 active nodes, got $NODE_COUNT"
  exit 1
fi
echo "  cluster healthy"

# --- step 2: simulate partition (isolate sfu-2) ---

echo
echo "=== step 2: partitioning sfu-2 from sfu-0 and sfu-1 ==="

IP0=$(pod_ip 0)
IP1=$(pod_ip 1)
echo "  sfu-0 IP: $IP0"
echo "  sfu-1 IP: $IP1"

echo "  adding iptables DROP rules on sfu-2..."
drop_traffic sfu-2 "$IP0"
drop_traffic sfu-2 "$IP1"
echo "  partition active — sfu-2 isolated from gossip"

# --- step 3: wait for failure detection ---

echo
echo "=== step 3: waiting 10s for failure detector (deadTimeoutMs=6000) ==="
sleep 10
echo "  timeout elapsed"

# --- step 4: verify sfu-2 is suspect/dead ---

echo
echo "=== step 4: checking sfu-0 view of sfu-2 ==="

PARTITION_RESULT=$(kubectl -n "$NS" exec sfu-0 -- curl -s http://localhost:3001/api/nodes \
  2>/dev/null | python3 -c "
import sys,json
try:
  nodes=json.load(sys.stdin)
  sfu2=[n for n in nodes if 'sfu-2' in n.get('nodeId','') or '4103' in str(n.get('port',''))]
  active=[n for n in nodes if n.get('status','') in ('active','alive','')]
  if not sfu2: print('GONE')
  elif sfu2[0].get('status','') in ('suspect','dead','failed'): print('SUSPECT')
  elif len(active) < 3: print('DEGRADED')
  else: print('STILL_ACTIVE')
except Exception as e: print(f'ERROR:{e}')
")

echo "  sfu-2 status: $PARTITION_RESULT"
case "$PARTITION_RESULT" in
  GONE|SUSPECT|DEGRADED)
    echo "  PASS: failure detector correctly identified partition"
    ;;
  STILL_ACTIVE)
    echo "  FAIL: sfu-2 still seen as active after 10s"
    exit 1
    ;;
  *)
    echo "  FAIL: unexpected result ($PARTITION_RESULT)"
    exit 1
    ;;
esac

# --- step 5: heal the partition ---

echo
echo "=== step 5: healing partition (removing iptables rules) ==="
heal_traffic sfu-2 "$IP0"
heal_traffic sfu-2 "$IP1"
echo "  partition healed"

# --- step 6: wait for reconvergence ---

echo
echo "=== step 6: waiting 5s for cluster reconvergence ==="
sleep 5
echo "  wait complete"

# --- step 7: verify full reconvergence ---

echo
echo "=== step 7: verifying cluster reconverged ==="

FINAL_COUNT=$(kubectl -n "$NS" exec sfu-0 -- curl -s http://localhost:3001/api/nodes \
  2>/dev/null | python3 -c "
import sys,json
try:
  nodes=json.load(sys.stdin)
  print(len([n for n in nodes if n.get('status','active') in ('active','alive','')]))
except: print(0)
")

echo "  active nodes: $FINAL_COUNT"
if [[ "$FINAL_COUNT" -ge 3 ]]; then
  echo "  PASS: cluster fully reconverged (3 nodes active)"
else
  echo "  FAIL: expected 3 active nodes after heal, got $FINAL_COUNT"
  exit 1
fi

echo
echo "=== partition canary test PASSED ==="
