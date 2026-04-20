#!/usr/bin/env bash
# Drive N concurrent ffmpeg → sfu-0 ingest sessions to trigger HPA scaling.
set -euo pipefail

NS=live-streaming
N="${1:-8}"
DURATION="${2:-180}"

TESTER_POD=$(kubectl -n "$NS" get pod -l app=tester -o jsonpath='{.items[0].metadata.name}')
SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}')

echo "launching $N concurrent producers on sfu-0 ($SFU0_IP) for ${DURATION}s"

for i in $(seq 1 $N); do
  ROOM="load-$(date +%s)-$i"
  PART="p-$i"
  INGEST=$(kubectl -n "$NS" exec "$TESTER_POD" -- curl -sS -X POST "http://$SFU0_IP:3001/api/test/ingest" \
    -H 'Content-Type: application/json' \
    -d "{\"roomId\":\"$ROOM\",\"participantId\":\"$PART\"}")
  PORT=$(echo "$INGEST" | jq -r '.rtpPort')
  echo "  [$i] ingest port=$PORT"
  kubectl -n "$NS" exec "$TESTER_POD" -- /bin/sh -c "
    nohup ffmpeg -hide_banner -loglevel error -re -f lavfi -i testsrc=size=640x480:rate=30 \
      -c:v libvpx -b:v 1500k -deadline realtime -ssrc $((20000000 + i)) -payload_type 100 \
      -an -t $DURATION -f rtp 'rtp://$SFU0_IP:$PORT' >/tmp/ffmpeg-$i.log 2>&1 &
  "
done

echo
echo "all $N ffmpeg senders launched. Watch HPA + pods:"
echo "  kubectl -n $NS get hpa,pods -w"
