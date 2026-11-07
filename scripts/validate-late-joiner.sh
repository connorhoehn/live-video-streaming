#!/usr/bin/env bash
# Proves the late-joiner producer-replay path on the stage WS server.
#
#   1. Create channel on sfu-0.
#   2. Start a WHIP publisher (producer A) on sfu-0.
#   3. Wait for the producer to be active.
#   4. Open a raw /api/channels/:arn/ws subscription as a LATE participant B.
#   5. Assert B receives both:
#        - {type:'subscribed', channelArn}
#        - {type:'producer.added', producerId, participantId, kind:'video'}
#      for the producer that started BEFORE B's subscribe.
#
# This is the path in src/ws/stageWsServer.js → roomManager.getRoomProducers().
# Unit tests cover the function; this proves it fires end-to-end through the
# real WS upgrade + auth pipeline.

set -euo pipefail

NS=${NS:-live-streaming}
# No default token: use $ADMIN_TOKEN, else the cluster's admin-token Secret.
ADMIN_TOKEN="${ADMIN_TOKEN:-$(kubectl -n live-streaming get secret admin-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d 2>/dev/null)}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN, or create the admin-token Secret with hack/genadmin.sh}"
PUBLISH_SECS=${PUBLISH_SECS:-30}

if [ -t 1 ]; then
  G='\033[32m'; R='\033[31m'; Y='\033[33m'; B='\033[36m'; D='\033[2m'; N='\033[0m'
else
  G= R= Y= B= D= N=
fi
PASSC=0; FAILC=0
ok()   { printf "  ${G}✓${N} %s\n" "$1"; PASSC=$((PASSC+1)); }
bad()  { printf "  ${R}✗${N} %s\n" "$1"; FAILC=$((FAILC+1)); }
note() { printf "  ${D}%s${N}\n" "$1"; }
hdr()  { printf "\n${B}== %s ==${N}\n" "$1"; }

command -v kubectl >/dev/null 2>&1 || { printf "ERROR: kubectl missing\n" >&2; exit 2; }
command -v jq      >/dev/null 2>&1 || { printf "ERROR: jq missing\n" >&2; exit 2; }

WCLI=""; ARN=""; SFU0_IP=""; SUMMARY="(no summary)"

cleanup() {
  set +e
  hdr "cleanup"
  if [ -n "$WCLI" ]; then
    kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c \
      "pkill -f 'wcli publish' 2>/dev/null; true" >/dev/null 2>&1
  fi
  if [ -n "$ARN" ] && [ -n "$SFU0_IP" ] && [ -n "$WCLI" ]; then
    ARN_ENC_C=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
    kubectl -n "$NS" exec "$WCLI" -- \
      curl -sS --max-time 4 -X DELETE "http://$SFU0_IP:3001/api/channels/$ARN_ENC_C" \
      -H "Authorization: Bearer $ADMIN_TOKEN" -o /dev/null >/dev/null 2>&1
    note "deleted channel $ARN"
  fi
  printf "\n${B}== final ==${N}\n  %s\n" "$SUMMARY"
}
trap cleanup EXIT

hdr "1. discover wcli + sfu-0"
WCLI=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
[ -z "$WCLI" ] && { bad "wcli missing"; SUMMARY="FAIL: wcli missing"; exit 1; }
ok "wcli=$WCLI"
SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}' 2>/dev/null || true)
[ -z "$SFU0_IP" ] && { bad "sfu-0 missing"; SUMMARY="FAIL: sfu-0 missing"; exit 1; }
ok "sfu-0=$SFU0_IP"

hdr "2. create channel"
CHAN=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -X POST "http://$SFU0_IP:3001/api/channels" \
  -H 'Content-Type: application/json' -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"name":"late-joiner"}' 2>/dev/null || true)
ARN=$(echo "$CHAN" | jq -r '.arn // empty' 2>/dev/null || true)
KEY=$(echo "$CHAN" | jq -r '.streamKey // empty' 2>/dev/null || true)
[ -z "$ARN" ] || [ -z "$KEY" ] && { bad "channel create failed"; SUMMARY="FAIL: create"; exit 1; }
ARN_ENC=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
ok "arn=$ARN"

hdr "3. encode + start WHIP publish on sfu-0"
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  rm -f /tmp/late-pub.ivf /tmp/late-pub.log
  ffmpeg -hide_banner -loglevel error -y -f lavfi \
    -i 'testsrc2=size=640x360:rate=30' -t $PUBLISH_SECS \
    -c:v libvpx -b:v 500k -deadline realtime /tmp/late-pub.ivf
" >/dev/null 2>&1
IVF=$(kubectl -n "$NS" exec "$WCLI" -- stat -c '%s' /tmp/late-pub.ivf 2>/dev/null | tr -d ' \r\n' || echo 0)
[ "${IVF:-0}" -lt 1000 ] && { bad "ivf encode failed"; SUMMARY="FAIL: ivf"; exit 1; }
ok "encoded ${IVF} bytes"

kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  nohup wcli publish \
    --url 'http://$SFU0_IP:3001/api/channels/$ARN_ENC/whip' \
    --stream-key '$KEY' \
    --file /tmp/late-pub.ivf \
    >/tmp/late-pub.log 2>&1 &
" >/dev/null 2>&1
ok "wcli publish launched (participant A)"

hdr "4. wait for producer A to be active (up to 8s)"
PROD_OK=0
for i in $(seq 1 8); do
  PRODS=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS --max-time 3 \
    "http://$SFU0_IP:3001/api/channels/$ARN_ENC/producers" \
    -H "Authorization: Bearer $ADMIN_TOKEN" 2>/dev/null || echo '[]')
  COUNT=$(echo "$PRODS" | jq 'length' 2>/dev/null || echo 0)
  if [ "${COUNT:-0}" -ge 1 ]; then PROD_OK=1; break; fi
  sleep 1
done
[ "$PROD_OK" -eq 1 ] && ok "producer A active" || { bad "no producer after 8s"; SUMMARY="FAIL: A never started"; exit 1; }

# small extra delay so the producer is firmly in roomManager state before B joins
sleep 2

hdr "5. mint subscriber token for late joiner B"
TOK_RESP=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -X POST \
  "http://$SFU0_IP:3001/api/channels/$ARN_ENC/participant-tokens" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $KEY" \
  -d '{"role":"subscriber","participantId":"late-joiner-B","ttlSeconds":600}' 2>/dev/null || echo '{}')
TOKEN=$(echo "$TOK_RESP" | jq -r '.token // empty' 2>/dev/null || true)
PID=$(echo  "$TOK_RESP" | jq -r '.participantId // empty' 2>/dev/null || true)
[ -z "$TOKEN" ] && { bad "B token mint failed: $TOK_RESP"; SUMMARY="FAIL: B token"; exit 1; }
ok "token minted (B participantId=$PID)"

hdr "6. open WS as B, expect 'subscribed' + replayed 'producer.added'"
WS_URL="ws://127.0.0.1:3001/api/channels/$ARN_ENC/ws"
PROBE=$(cat <<EOF
const WebSocket = require('ws');
const ws = new WebSocket('$WS_URL');
const arn = '$ARN';
let subscribed = false;
let producerAdded = null;
const done = (line)=>{ console.log(line); try{ws.close();}catch(_){} setTimeout(()=>process.exit(0), 50); };
const to = setTimeout(()=>done('FAIL:timeout subscribed='+subscribed+' producer.added='+!!producerAdded), 8000);
ws.on('open', ()=> ws.send(JSON.stringify({type:'subscribe-channel', channelArn:arn, participantId:'$PID', token:'$TOKEN'})));
ws.on('message',(raw)=>{
  let m; try{ m = JSON.parse(raw.toString()); }catch(_){ return; }
  if (m.type === 'subscribed' && m.channelArn === arn) subscribed = true;
  if (m.type === 'producer.added' && m.kind === 'video') producerAdded = m;
  if (subscribed && producerAdded) {
    clearTimeout(to);
    done('PASS:subscribed=true producer.added.producerId='+producerAdded.producerId+' participantId='+producerAdded.participantId+' kind='+producerAdded.kind);
  }
});
ws.on('error',(e)=>{ clearTimeout(to); done('FAIL:ws-error:'+e.message); });
ws.on('close',()=>{ if(!(subscribed && producerAdded)){ clearTimeout(to); done('FAIL:closed subscribed='+subscribed+' producer.added='+!!producerAdded); } });
EOF
)

RESULT=$(kubectl -n "$NS" exec sfu-0 -- node -e "$PROBE" 2>&1 | tail -10)
note "probe: $(echo "$RESULT" | tail -3 | tr '\n' ' | ')"
LINE=$(echo "$RESULT" | grep -E '^(PASS|FAIL):' | tail -1)
case "$LINE" in
  PASS:*) ok "late joiner received both subscribed + producer.added replay" ;;
  FAIL:*) bad "$LINE"; SUMMARY="FAIL: late-joiner replay missing"; exit 1 ;;
  *)      bad "no verdict line: $RESULT"; SUMMARY="FAIL: probe no verdict"; exit 1 ;;
esac

hdr "summary"
if [ "$FAILC" -eq 0 ]; then
  printf "  ${G}✅ LATE-JOINER REPLAY OK${N}  pass=%d fail=%d\n" "$PASSC" "$FAILC"
  SUMMARY="PASS: late joiner B saw producer A via replay path"
  exit 0
else
  printf "  ${R}✗ LATE-JOINER FAILED${N}  pass=%d fail=%d\n" "$PASSC" "$FAILC"
  SUMMARY="FAIL: late joiner did not see existing producer"
  exit 1
fi
