#!/usr/bin/env bash
# Chaos: kill sfu-1 mid-stream, verify mesh self-heals.
set -euo pipefail

NS=live-streaming
# Delete test channel on exit so it does not pollute the admin UI.
cleanup_channel() {
  if [ -n "${ARN:-}" ] && [ -n "${SFU0_IP:-}" ]; then
    ARN_ENC_C=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
    TESTER_C=$(kubectl -n "$NS" get pod -l app=tester -o jsonpath='{.items[0].metadata.name}' 2>/dev/null)
    [ -n "$TESTER_C" ] && kubectl -n "$NS" exec "$TESTER_C" -- \
      curl -sS -X DELETE "http://$SFU0_IP:3001/api/channels/$ARN_ENC_C" -o /dev/null 2>/dev/null || true
  fi
}
trap cleanup_channel EXIT

TESTER=$(kubectl -n "$NS" get pod -l app=tester -o jsonpath='{.items[0].metadata.name}')
SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}')
ROOM="chaos-$(date +%s)"
PART="p-1"

count_piped() {
  local node=$1; local prodId=$2
  local ip=$(kubectl -n "$NS" get pod sfu-$node -o jsonpath='{.status.podIP}' 2>/dev/null)
  [ -z "$ip" ] && { echo 0; return; }
  kubectl -n "$NS" exec "$TESTER" -- curl -sS --max-time 3 "http://$ip:3001/api/mesh/pipe/producers" 2>/dev/null \
    | jq "[.[] | select(.originalProducerId==\"$prodId\")] | length" 2>/dev/null || echo 0
}

pipe_count() {
  local node=$1
  local ip=$(kubectl -n "$NS" get pod sfu-$node -o jsonpath='{.status.podIP}' 2>/dev/null)
  [ -z "$ip" ] && { echo 0; return; }
  kubectl -n "$NS" logs sfu-$node --tail=1000 2>/dev/null | grep -cE 'Pipe (established|accepted)' || echo 0
}

echo "=== baseline: produce on sfu-0 ==="
INGEST=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS -X POST "http://$SFU0_IP:3001/api/test/ingest" \
  -H 'Content-Type: application/json' \
  -d "{\"roomId\":\"$ROOM\",\"participantId\":\"$PART\"}")
PROD=$(echo "$INGEST" | jq -r '.producerId')
echo "  producer=$PROD"
sleep 3

echo "  fan-out: sfu-1=$(count_piped 1 $PROD)  sfu-2=$(count_piped 2 $PROD)"

echo
echo "=== killing sfu-1 ==="
kubectl -n "$NS" delete pod sfu-1 --grace-period=0 --force 2>&1
echo
echo "=== waiting up to 60s for sfu-0 to evict + re-establish pipe to new sfu-1 ==="
for i in $(seq 1 30); do
  sleep 2
  kubectl -n "$NS" get pod sfu-1 --no-headers 2>/dev/null | awk '{print "  T+"'$((i*2))'"s sfu-1 status="$2" "$3" pipe-events-on-sfu-0="}' | tr -d '\n'
  kubectl -n "$NS" logs sfu-0 --tail=200 2>/dev/null | grep -E 'Pipe (established|accepted|Evicting|to sfu-1)' | tail -3
  RUNNING=$(kubectl -n "$NS" get pod sfu-1 --no-headers 2>/dev/null | awk '{print $3}')
  if [ "$RUNNING" = "Running" ]; then
    READY=$(kubectl -n "$NS" get pod sfu-1 -o jsonpath='{.status.containerStatuses[0].ready}' 2>/dev/null)
    [ "$READY" = "true" ] && break
  fi
done

echo
echo "=== retry fan-out up to 6× (every 5s) until sfu-1 + sfu-2 both report ==="
S1=0; S2=0; PROD2=""
for k in $(seq 1 6); do
  sleep 5
  INGEST2=$(kubectl -n "$NS" exec "$TESTER" -- curl -sS -X POST "http://$SFU0_IP:3001/api/test/ingest" \
    -H 'Content-Type: application/json' \
    -d "{\"roomId\":\"${ROOM}-b-$k\",\"participantId\":\"p-2-$k\"}")
  PROD2=$(echo "$INGEST2" | jq -r '.producerId')
  sleep 2
  S1=$(count_piped 1 $PROD2)
  S2=$(count_piped 2 $PROD2)
  echo "  attempt $k: producer=$PROD2 sfu-1=$S1 sfu-2=$S2"
  [ "$S1" -ge 1 ] && [ "$S2" -ge 1 ] && break
done
echo "  post-recovery final: sfu-1=$S1  sfu-2=$S2"

echo
echo "=== sfu-0 mesh log tail ==="
kubectl -n "$NS" logs sfu-0 --tail=400 2>&1 | grep -E '\[MESH\]' | tail -20

echo
if [ "$S1" -ge 1 ] && [ "$S2" -ge 1 ]; then
  echo "✅ CHAOS RECOVERY OK — fan-out resumed to sfu-1 and sfu-2 after pod kill"
  exit 0
else
  echo "❌ CHAOS RECOVERY FAILED — fan-out incomplete (sfu-1=$S1, sfu-2=$S2)"
  exit 1
fi
