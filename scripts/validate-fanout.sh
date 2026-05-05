#!/usr/bin/env bash
set -euo pipefail

# Validates cross-pod fan-out: publish to sfu-0, verify sfu-1 can discover
# the producer via distributed-core's pipe-pull mechanism.
#
# Requires: USE_DISTRIBUTED_CORE=true on all SFU pods, cluster gossip healthy.

NS=live-streaming
ARN="arn:local:ivs:channel/fanout-test-$(date +%s)"
ARN_ENC=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")

cleanup() {
  echo "=== cleanup ==="
  kubectl -n "$NS" exec sfu-0 -- curl -sS -X DELETE "http://localhost:3001/api/channels/$ARN_ENC" -o /dev/null 2>/dev/null || true
}
trap cleanup EXIT

echo "=== pod status ==="
kubectl -n "$NS" get pods -l app=sfu -o wide --no-headers

echo
echo "=== cluster health (distributed-core) ==="
for i in 0 1 2; do
  echo -n "  sfu-$i: "
  kubectl -n "$NS" exec sfu-$i -- curl -s http://localhost:3001/api/health 2>/dev/null | python3 -c "
import sys,json
try:
  d=json.load(sys.stdin)
  print(f'cluster={d.get(\"cluster\",\"?\")}, peers={d.get(\"peers\",\"?\")}')
except: print('no health data')
" 2>/dev/null || echo "unreachable"
done

echo
echo "=== creating channel on sfu-0 ==="
kubectl -n "$NS" exec sfu-0 -- curl -sS -X POST http://localhost:3001/api/channels \
  -H "Content-Type: application/json" \
  -d "{\"name\":\"fanout-test\",\"arn\":\"$ARN\"}" | python3 -m json.tool 2>/dev/null || true

echo
echo "=== publishing (simulated WHIP) on sfu-0 ==="
# Use the internal room/producer API to create a producer without real WebRTC
kubectl -n "$NS" exec sfu-0 -- node -e "
const http = require('http');
function post(path, body) {
  return new Promise((resolve, reject) => {
    const req = http.request({hostname:'localhost',port:3001,path,method:'POST',headers:{'Content-Type':'application/json'}}, res => {
      let d=''; res.on('data',c=>d+=c); res.on('end',()=>resolve({status:res.statusCode,body:d}));
    });
    req.on('error', reject);
    req.end(JSON.stringify(body));
  });
}
(async () => {
  // Create room for the channel
  const roomRes = await post('/api/rooms/create', { roomId: '$ARN' });
  console.log('room:', roomRes.status, roomRes.body.slice(0,80));

  // Join as participant
  const joinRes = await post('/api/rooms/join', { roomId: '$ARN', participantId: 'fanout-pub' });
  console.log('join:', joinRes.status, joinRes.body.slice(0,80));

  // Create transport
  const trRes = await post('/api/transports/producer', { roomId: '$ARN', participantId: 'fanout-pub', type: 'producer' });
  const tr = JSON.parse(trRes.body);
  console.log('transport:', tr.id || 'failed');

  // Connect transport (fake DTLS)
  await post('/api/transports/connect', { transportId: tr.id, dtlsParameters: { role:'server', fingerprints:[{algorithm:'sha-256',value:'AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99:AA:BB:CC:DD:EE:FF:00:11:22:33:44:55:66:77:88:99'}] }});

  // Produce (fake VP8)
  const prodRes = await post('/api/transports/produce', {
    transportId: tr.id, kind: 'video', roomId: '$ARN', participantId: 'fanout-pub',
    rtpParameters: { mid:'0', codecs:[{mimeType:'video/VP8',payloadType:96,clockRate:90000,parameters:{},rtcpFeedback:[]}], headerExtensions:[], encodings:[{ssrc:99999}], rtcp:{cname:'fanout-test',reducedSize:true} }
  });
  const prod = JSON.parse(prodRes.body);
  console.log('producer:', prod.id || 'failed');
})().catch(e => { console.error(e.message); process.exit(1); });
" 2>&1

echo
echo "=== waiting 3s for gossip propagation ==="
sleep 3

echo
echo "=== checking producers visible from each pod ==="
for i in 0 1 2; do
  echo -n "  sfu-$i producers: "
  kubectl -n "$NS" exec sfu-$i -- curl -s "http://localhost:3001/api/producers" 2>/dev/null | python3 -c "
import sys,json
try:
  prods=json.load(sys.stdin)
  print(f'{len(prods)} producers' + (f' (ids: {[p[\"id\"][:8] for p in prods]})' if prods else ''))
except: print('error reading')
" 2>/dev/null || echo "unreachable"
done

echo
echo "=== checking cluster entity registry for source producers ==="
kubectl -n "$NS" exec sfu-0 -- curl -s "http://localhost:3001/api/visualization" 2>/dev/null | python3 -c "
import sys,json
try:
  d=json.load(sys.stdin)
  entities = d.get('entities',{})
  src = {k:v for k,v in entities.items() if 'srcproducers' in k.lower() or 'fanout' in k.lower()}
  if src:
    print(f'  Found {len(src)} source producer entities:')
    for k,v in list(src.items())[:5]:
      print(f'    {k[:60]} -> owner={v.get(\"ownerNodeId\",\"?\")}')
  else:
    print('  No source producer entities found in registry')
  nodes = [n for n in d.get('nodes',[]) if n.get('type') == 'sfu']
  resources = [n for n in d.get('nodes',[]) if n.get('type') != 'sfu']
  print(f'  Cluster nodes: {[n.get(\"id\",\"?\") for n in nodes]}')
  src_res = [r for r in resources if 'srcproducers' in r.get('id','')]
  if src_res:
    print(f'  Source producer resources: {len(src_res)}')
    for r in src_res[:5]:
      print(f'    {r[\"id\"][:60]} -> owner={r.get(\"owner\",\"?\")}')
except Exception as e: print(f'  visualization error: {e}')
" 2>/dev/null || echo "  (visualization endpoint not available)"

echo
echo "=== done ==="
