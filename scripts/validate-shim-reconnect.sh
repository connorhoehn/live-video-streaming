#!/usr/bin/env bash
# Proves the Web Broadcast SDK shim's reconnect path is healthy server-side:
# subscribe to /api/channels/:arn/ws, close the WS, re-open with the same
# token + arn, and assert the server emits {type:'subscribed'} on the
# second connect — i.e. no stale per-arn state blocks reconnect.
#
# Browser-side ICE failure isn't feasible from wcli (no browser).  We test
# the equivalent server contract: the stage WS server must accept successive
# subscribe-channel handshakes for the same {arn, participantId} cleanly.
#
# Node + 'ws' module are only available inside the SFU pod (wcli is alpine),
# so the WS probe runs via `kubectl exec sfu-0 -- node -e '...'`.

set -euo pipefail

NS=${NS:-live-streaming}
# No default token: use $ADMIN_TOKEN, else the cluster's admin-token Secret.
ADMIN_TOKEN="${ADMIN_TOKEN:-$(kubectl -n live-streaming get secret admin-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d 2>/dev/null)}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN, or create the admin-token Secret with hack/genadmin.sh}"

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

hdr "2. create channel + mint participant token (publisher)"
CHAN=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -X POST "http://$SFU0_IP:3001/api/channels" \
  -H 'Content-Type: application/json' -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"name":"shim-reconnect"}' 2>/dev/null || true)
ARN=$(echo "$CHAN" | jq -r '.arn // empty' 2>/dev/null || true)
KEY=$(echo "$CHAN" | jq -r '.streamKey // empty' 2>/dev/null || true)
[ -z "$ARN" ] || [ -z "$KEY" ] && { bad "channel create failed: $CHAN"; SUMMARY="FAIL: create"; exit 1; }
ARN_ENC=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
ok "arn=$ARN"

TOK_RESP=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -X POST \
  "http://$SFU0_IP:3001/api/channels/$ARN_ENC/participant-tokens" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $KEY" \
  -d '{"role":"publisher","participantId":"shim-recon-p1","ttlSeconds":600}' 2>/dev/null || echo '{}')
TOKEN=$(echo "$TOK_RESP" | jq -r '.token // empty' 2>/dev/null || true)
PID=$(echo  "$TOK_RESP" | jq -r '.participantId // empty' 2>/dev/null || true)
[ -z "$TOKEN" ] && { bad "token mint failed: $TOK_RESP"; SUMMARY="FAIL: token mint"; exit 1; }
ok "token minted (participantId=$PID)"

# Node probe: open WS → wait for 'subscribed' → close → open again → wait again.
# Prints PASS:<first>:<second> or FAIL:<reason>.
WS_URL="ws://127.0.0.1:3001/api/channels/$ARN_ENC/ws"
PROBE=$(cat <<EOF
const WebSocket = require('ws');
const url = '$WS_URL';
const token = '$TOKEN';
const arn = '$ARN';
const pid = '$PID';
function once(timeoutMs){
  return new Promise((resolve)=>{
    const ws = new WebSocket(url);
    let got = null;
    const to = setTimeout(()=>{ try{ws.close();}catch(_){} resolve({err:'timeout'}); }, timeoutMs);
    ws.on('open', ()=>{ ws.send(JSON.stringify({type:'subscribe-channel', channelArn:arn, participantId:pid, token})); });
    ws.on('message', (raw)=>{
      let m; try{ m = JSON.parse(raw.toString()); }catch(_){ return; }
      if (m.type === 'subscribed' && m.channelArn === arn) {
        got = m; clearTimeout(to); try{ws.close();}catch(_){}
        resolve({ok:true, msg:m});
      } else if (m.type === 'error') {
        clearTimeout(to); try{ws.close();}catch(_){}
        resolve({err:'srv-error:'+JSON.stringify(m)});
      }
    });
    ws.on('error',(e)=>{ clearTimeout(to); resolve({err:'ws-error:'+e.message}); });
    ws.on('close',()=>{ if(!got){ clearTimeout(to); resolve({err:'closed-without-subscribed'}); } });
  });
}
(async ()=>{
  const a = await once(5000);
  if (!a.ok) { console.log('FAIL:first:'+a.err); process.exit(0); }
  // small gap to simulate ICE drop window
  await new Promise(r=>setTimeout(r, 500));
  const b = await once(5000);
  if (!b.ok) { console.log('FAIL:second:'+b.err); process.exit(0); }
  console.log('PASS:first=ok:second=ok');
})().catch(e=>{ console.log('FAIL:exception:'+e.message); });
EOF
)

hdr "3. run reconnect probe inside sfu-0"
RESULT=$(kubectl -n "$NS" exec sfu-0 -- node -e "$PROBE" 2>&1 | tail -20)
note "probe output: $(echo "$RESULT" | tail -3 | tr '\n' ' | ')"
LINE=$(echo "$RESULT" | grep -E '^(PASS|FAIL):' | tail -1)
case "$LINE" in
  PASS:*) ok "WS subscribe → close → re-subscribe succeeded" ;;
  FAIL:first:*)  bad "first connect failed: $LINE"; SUMMARY="FAIL: initial WS subscribe broken"; exit 1 ;;
  FAIL:second:*) bad "reconnect failed: $LINE"; SUMMARY="FAIL: server blocked WS reconnect"; exit 1 ;;
  *)             bad "unexpected probe output: $LINE"; SUMMARY="FAIL: probe returned no verdict"; exit 1 ;;
esac

hdr "summary"
if [ "$FAILC" -eq 0 ]; then
  printf "  ${G}✅ SHIM RECONNECT PATH OK${N}  pass=%d fail=%d\n" "$PASSC" "$FAILC"
  SUMMARY="PASS: two successive subscribe-channel handshakes both ACKed"
  exit 0
else
  printf "  ${R}✗ RECONNECT FAILED${N}  pass=%d fail=%d\n" "$PASSC" "$FAILC"
  SUMMARY="FAIL: stage WS server did not accept reconnect"
  exit 1
fi
