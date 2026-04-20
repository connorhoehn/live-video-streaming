#!/usr/bin/env bash
set -euo pipefail

NS=live-streaming

echo "=== pods ==="
kubectl -n "$NS" get pods -o wide

echo
echo "=== pipe establishment (last 200 log lines per SFU) ==="
for i in 0 1 2; do
  echo "--- sfu-$i ---"
  kubectl -n "$NS" logs sfu-$i --tail=200 2>/dev/null | grep -E '\[MESH\]' || true
done

echo
echo "=== triggering producer on sfu-0 ==="
ROOM_ID="room-$(date +%s)"
PARTICIPANT_ID="participant-$(date +%s)"

kubectl -n "$NS" exec sfu-0 -- /bin/sh -c "cat <<EOF | node
(async () => {
  const fetch = require('node-fetch').default || require('node-fetch');
  const base = 'http://localhost:3001/api';
  const roomId = '$ROOM_ID';
  const participantId = '$PARTICIPANT_ID';

  await fetch(base + '/rooms/create', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({roomId})});
  await fetch(base + '/rooms/join',  {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({roomId,participantId})});

  const tr = await (await fetch(base + '/transports/producer', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({roomId,participantId,type:'producer'})})).json();
  console.log('transport', tr.id);

  await fetch(base + '/transports/connect', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({transportId:tr.id, dtlsParameters:{role:'server', fingerprints:[{algorithm:'sha-256', value:'00:'.repeat(31)+'00'}]}})});

  const prod = await (await fetch(base + '/transports/produce', {method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({
    transportId: tr.id, kind:'video', roomId, participantId,
    rtpParameters:{ mid:'0', codecs:[{mimeType:'video/VP8', payloadType:96, clockRate:90000, parameters:{}, rtcpFeedback:[]}], headerExtensions:[], encodings:[{ssrc:12345678}], rtcp:{cname:'test', reducedSize:true} }
  })})).json();
  console.log('producer', prod.id);
})().catch(e => { console.error(e); process.exit(1); });
EOF"

echo
echo "=== waiting 4s for fan-out ==="
sleep 4

echo
echo "=== checking remote rooms ==="
for i in 1 2; do
  echo "--- sfu-$i view of $ROOM_ID ---"
  kubectl -n "$NS" exec sfu-$i -- wget -qO- "http://localhost:3001/api/rooms/$ROOM_ID" || echo "  (no room)"
  echo
done

echo
echo "=== final mesh logs ==="
for i in 0 1 2; do
  echo "--- sfu-$i recent MESH ---"
  kubectl -n "$NS" logs sfu-$i --tail=80 2>/dev/null | grep -E '\[MESH\]|fan-out|piped' || true
done
