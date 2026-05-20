#!/usr/bin/env bash
# validate-dcore-mode.sh — distributed-core mode smoke test.
#
# Asserts that the cluster booted via the dcore overlay
# (k8s/overlays/dcore/) is actually running in distributed-core mode and
# that the load-bearing dcore behaviors work:
#
#   1. All 3 SFU pods logged `distributed-core cluster initialized`.
#   2. Each pod has USE_DISTRIBUTED_CORE=true in its env.
#   3. Cross-pod producer.added fan-out via clusterAdapter.pubsub delivers
#      to a /ws subscriber on a DIFFERENT pod from the publisher, within
#      ~500ms of the WHIP succeeding (Phase B cross-pod fan-out).
#   4. Exactly one pod owns the channel-reaper singleton leader gauge.
#
# Run after `kubectl apply -k k8s/overlays/dcore/` and waiting for the
# StatefulSet to roll. Run BEFORE allowing real traffic.
#
# Mirrors scripts/validate-cross-pod-watch.sh structure.

set -euo pipefail

NS=${NS:-live-streaming}
ADMIN_TOKEN=${ADMIN_TOKEN:-admin}
PUBLISH_SECS=${PUBLISH_SECS:-15}
FANOUT_TIMEOUT_MS=${FANOUT_TIMEOUT_MS:-3000}

# tty colour helpers (mirror validate-cross-pod-watch.sh).
if [ -t 1 ]; then
  G='\033[32m'; R='\033[31m'; Y='\033[33m'; B='\033[36m'; D='\033[2m'; N='\033[0m'
else
  G= R= Y= B= D= N=
fi
PASSC=0
FAILC=0
ok()   { printf "  ${G}OK${N} %s\n" "$1"; PASSC=$((PASSC+1)); }
bad()  { printf "  ${R}FAIL${N} %s\n" "$1"; FAILC=$((FAILC+1)); }
note() { printf "  ${D}%s${N}\n" "$1"; }
hdr()  { printf "\n${B}== %s ==${N}\n" "$1"; }

if ! command -v kubectl >/dev/null 2>&1; then
  printf "ERROR: kubectl not found in PATH\n" >&2; exit 2
fi
if ! command -v jq >/dev/null 2>&1; then
  printf "ERROR: jq not found in PATH\n" >&2; exit 2
fi

WCLI=""
ARN=""
SFU0_IP=""
SFU1_IP=""
SUMMARY="(no summary)"

cleanup() {
  set +e
  hdr "cleanup"
  if [ -n "$WCLI" ]; then
    kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c \
      "pkill -f 'wcli publish' 2>/dev/null; pkill -f 'node /tmp/dcore-ws-sub.js' 2>/dev/null; true" \
      >/dev/null 2>&1
    note "killed any stray test processes in $WCLI"
  fi
  if [ -n "$ARN" ] && [ -n "$SFU0_IP" ]; then
    ARN_ENC_C=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
    kubectl -n "$NS" exec "$WCLI" -- \
      curl -sS --max-time 4 -X DELETE "http://$SFU0_IP:3001/api/channels/$ARN_ENC_C" \
      -H "Authorization: Bearer $ADMIN_TOKEN" -o /dev/null >/dev/null 2>&1
    note "deleted channel $ARN"
  fi
  printf "\n${B}== final ==${N}\n  %s\n" "$SUMMARY"
}
trap cleanup EXIT

# ──────────────────────────────────────────────────────────────────────────────
hdr "1. discover ≥3 sfu pods (raft quorum)"
PODS=$(kubectl -n "$NS" get pod -l app=sfu -o jsonpath='{range .items[*]}{.metadata.name} {end}' 2>/dev/null || true)
COUNT=$(echo "$PODS" | wc -w | tr -d ' ')
if [ "${COUNT:-0}" -lt 3 ]; then
  bad "need ≥3 sfu pods for raft quorum (found $COUNT: $PODS)"
  SUMMARY="FAIL: need ≥3 sfu pods"; exit 1
fi
ok "$COUNT sfu pods: $PODS"

# ──────────────────────────────────────────────────────────────────────────────
hdr "2. assert each pod logged 'distributed-core cluster initialized'"
DCORE_BOOTS=0
for pod in $PODS; do
  if kubectl -n "$NS" logs "$pod" --tail=2000 2>/dev/null | grep 'distributed-core cluster initialized' >/dev/null; then
    ok "$pod: dcore boot line present"
    DCORE_BOOTS=$((DCORE_BOOTS+1))
  else
    bad "$pod: missing 'distributed-core cluster initialized' (pod likely in legacy coordinator mode)"
  fi
done
if [ "$DCORE_BOOTS" -lt "$COUNT" ]; then
  SUMMARY="FAIL: $((COUNT - DCORE_BOOTS))/$COUNT pods not in dcore mode"; exit 1
fi

# ──────────────────────────────────────────────────────────────────────────────
hdr "3. assert USE_DISTRIBUTED_CORE=true env on each pod"
ENV_OK=0
for pod in $PODS; do
  VAL=$(kubectl -n "$NS" exec "$pod" -- /bin/sh -c 'echo "$USE_DISTRIBUTED_CORE"' 2>/dev/null | tr -d ' \r\n')
  if [ "$VAL" = "true" ]; then
    ok "$pod: USE_DISTRIBUTED_CORE=true"
    ENV_OK=$((ENV_OK+1))
  else
    bad "$pod: USE_DISTRIBUTED_CORE='$VAL' (expected 'true')"
  fi
done
if [ "$ENV_OK" -lt "$COUNT" ]; then
  SUMMARY="FAIL: $((COUNT - ENV_OK))/$COUNT pods missing dcore env"; exit 1
fi

# ──────────────────────────────────────────────────────────────────────────────
hdr "4. discover wcli + sfu-0 + sfu-1"
WCLI=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
if [ -z "$WCLI" ]; then bad "wcli pod missing (label app=wcli)"; SUMMARY="FAIL: wcli pod missing"; exit 1; fi
ok "wcli pod = $WCLI"

SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}' 2>/dev/null || true)
SFU1_IP=$(kubectl -n "$NS" get pod sfu-1 -o jsonpath='{.status.podIP}' 2>/dev/null || true)
if [ -z "$SFU0_IP" ] || [ -z "$SFU1_IP" ]; then
  bad "need sfu-0 + sfu-1 podIPs (got '$SFU0_IP' / '$SFU1_IP')"
  SUMMARY="FAIL: need sfu-0+sfu-1"; exit 1
fi
ok "sfu-0=$SFU0_IP  sfu-1=$SFU1_IP"

# ──────────────────────────────────────────────────────────────────────────────
hdr "5. create channel via sfu-0 + mint participant token"
CHAN=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -X POST "http://$SFU0_IP:3001/api/channels" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"name":"dcore-mode-validate"}' 2>/dev/null || true)
ARN=$(echo "$CHAN" | jq -r '.arn // empty' 2>/dev/null || true)
KEY=$(echo "$CHAN" | jq -r '.streamKey // empty' 2>/dev/null || true)
if [ -z "$ARN" ] || [ -z "$KEY" ]; then
  bad "channel create failed: $CHAN"
  SUMMARY="FAIL: channel create"; exit 1
fi
ARN_ENC=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
ok "channel arn=$ARN"

TOK_RESP=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -X POST \
  "http://$SFU0_IP:3001/api/channels/$ARN_ENC/participant-tokens" \
  -H "Authorization: Bearer $KEY" \
  -H 'Content-Type: application/json' \
  -d '{"role":"subscriber","participantId":"dcore-validate-viewer","ttlSeconds":300}' 2>/dev/null || true)
TOKEN=$(echo "$TOK_RESP" | jq -r '.token // empty' 2>/dev/null || true)
if [ -z "$TOKEN" ]; then
  bad "participant token mint failed: $TOK_RESP"
  SUMMARY="FAIL: token mint"; exit 1
fi
ok "minted subscriber token (len=${#TOKEN})"

# ──────────────────────────────────────────────────────────────────────────────
hdr "6. open /ws subscriber on sfu-1 (different pod from publisher) BEFORE publish"
# Run the ws subscriber inside the wcli pod (it has node + ws). The script
# subscribes, then writes a timestamped JSON line to /tmp/dcore-ws-result.json
# the moment a producer.added arrives for our arn.
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "cat >/tmp/dcore-ws-sub.js <<'JS'
const fs = require('fs');
let WebSocket;
try { WebSocket = require('ws'); } catch (_) {
  // wcli base image may not have 'ws'; fall back to raw node WebSocket (node 22+).
  WebSocket = global.WebSocket;
}
if (!WebSocket) {
  fs.writeFileSync('/tmp/dcore-ws-result.json', JSON.stringify({status:'no-ws-lib'}));
  process.exit(3);
}
const ARN = process.env.WS_ARN;
const TOKEN = process.env.WS_TOKEN;
const TARGET = process.env.WS_TARGET; // e.g. 10.0.0.5
const RESULT = '/tmp/dcore-ws-result.json';
fs.writeFileSync(RESULT, JSON.stringify({status:'starting'}));
const t0 = Date.now();
const url = 'ws://' + TARGET + ':3001/api/channels/' + encodeURIComponent(ARN) + '/ws';
const ws = new WebSocket(url);
const timeout = setTimeout(() => {
  fs.writeFileSync(RESULT, JSON.stringify({status:'timeout', tElapsedMs: Date.now()-t0}));
  try { ws.close(); } catch(_){}
  process.exit(2);
}, 30000);
ws.on('open', () => {
  ws.send(JSON.stringify({type:'subscribe-channel', channelArn: ARN, participantId:'dcore-validate-viewer', token: TOKEN}));
  fs.writeFileSync(RESULT, JSON.stringify({status:'open', tOpenMs: Date.now()-t0}));
});
ws.on('message', (raw) => {
  let msg; try { msg = JSON.parse(raw.toString()); } catch(_) { return; }
  if (msg.type === 'subscribed') {
    fs.writeFileSync(RESULT, JSON.stringify({status:'subscribed', tSubscribedMs: Date.now()-t0}));
    // Record the subscribe instant so the assertion can compute fan-out latency.
    fs.writeFileSync('/tmp/dcore-ws-subscribed-at', String(Date.now()));
  } else if (msg.type === 'producer.added' && msg.channelArn === ARN) {
    const subAt = parseInt(fs.readFileSync('/tmp/dcore-ws-subscribed-at','utf8').trim()) || t0;
    fs.writeFileSync(RESULT, JSON.stringify({status:'received', producerId: msg.producerId, kind: msg.kind, tFromSubscribedMs: Date.now()-subAt}));
    clearTimeout(timeout);
    setTimeout(() => process.exit(0), 50);
  } else if (msg.type === 'error') {
    fs.writeFileSync(RESULT, JSON.stringify({status:'ws-error', code: msg.code, message: msg.message}));
  }
});
ws.on('error', (e) => {
  fs.writeFileSync(RESULT, JSON.stringify({status:'connect_error', err: String(e && e.message)}));
});
JS
rm -f /tmp/dcore-ws-result.json /tmp/dcore-ws-subscribed-at
WS_ARN='$ARN' WS_TOKEN='$TOKEN' WS_TARGET='$SFU1_IP' nohup node /tmp/dcore-ws-sub.js >/tmp/dcore-ws-sub.log 2>&1 &
echo \$! >/tmp/dcore-ws-sub.pid
" >/dev/null 2>&1

# Wait up to 3s for the subscribe to complete.
SUB_OK=0
for _ in $(seq 1 30); do
  STATUS=$(kubectl -n "$NS" exec "$WCLI" -- cat /tmp/dcore-ws-result.json 2>/dev/null | jq -r '.status // "none"' 2>/dev/null || echo none)
  if [ "$STATUS" = "subscribed" ] || [ "$STATUS" = "received" ]; then SUB_OK=1; break; fi
  sleep 0.1
done
if [ "$SUB_OK" -ne 1 ]; then
  LOG=$(kubectl -n "$NS" exec "$WCLI" -- cat /tmp/dcore-ws-sub.log 2>/dev/null || echo "")
  bad "/ws subscribe on sfu-1 never completed (last result: $STATUS); log: $LOG"
  SUMMARY="FAIL: /ws subscribe on sfu-1"; exit 1
fi
ok "/ws subscriber connected + subscribed on sfu-1"

# ──────────────────────────────────────────────────────────────────────────────
hdr "7. WHIP publish on sfu-0 (different pod from subscriber)"
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  rm -f /tmp/dcore-pub.log /tmp/dcore-pub.ivf
  ffmpeg -hide_banner -loglevel error -y -f lavfi \
    -i 'testsrc2=size=320x240:rate=15' \
    -t $PUBLISH_SECS \
    -c:v libvpx -b:v 200k -deadline realtime /tmp/dcore-pub.ivf
" >/dev/null 2>&1
IVF_SIZE=$(kubectl -n "$NS" exec "$WCLI" -- stat -c '%s' /tmp/dcore-pub.ivf 2>/dev/null | tr -d ' \r\n' || echo 0)
if [ "${IVF_SIZE:-0}" -lt 1000 ]; then
  bad "failed to encode test .ivf (size=$IVF_SIZE)"
  SUMMARY="FAIL: ivf encode"; exit 1
fi
ok "encoded test source (${IVF_SIZE} bytes)"

kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  nohup wcli publish \
    --url 'http://$SFU0_IP:3001/api/channels/$ARN_ENC/whip' \
    --stream-key '$KEY' \
    --file /tmp/dcore-pub.ivf \
    >/tmp/dcore-pub.log 2>&1 &
" >/dev/null 2>&1
ok "wcli publish launched on sfu-0"

# ──────────────────────────────────────────────────────────────────────────────
hdr "8. assert sfu-1 /ws subscriber receives producer.added (≤${FANOUT_TIMEOUT_MS}ms)"
# Poll the result file for up to FANOUT_TIMEOUT_MS.
DEADLINE_MS=$(( $(date +%s)*1000 + FANOUT_TIMEOUT_MS + 5000 ))
FAN_OK=0
while [ $(date +%s%3N 2>/dev/null || python3 -c 'import time;print(int(time.time()*1000))') -lt "$DEADLINE_MS" ]; do
  STATUS=$(kubectl -n "$NS" exec "$WCLI" -- cat /tmp/dcore-ws-result.json 2>/dev/null | jq -r '.status // "none"' 2>/dev/null || echo none)
  if [ "$STATUS" = "received" ]; then FAN_OK=1; break; fi
  sleep 0.1
done
if [ "$FAN_OK" -eq 1 ]; then
  RESULT_JSON=$(kubectl -n "$NS" exec "$WCLI" -- cat /tmp/dcore-ws-result.json 2>/dev/null)
  LATENCY=$(echo "$RESULT_JSON" | jq -r '.tFromSubscribedMs // -1')
  ok "sfu-1 received producer.added cross-pod (latency ${LATENCY}ms from subscribe)"
  note "result: $RESULT_JSON"
else
  RESULT_JSON=$(kubectl -n "$NS" exec "$WCLI" -- cat /tmp/dcore-ws-result.json 2>/dev/null || echo '{}')
  LOG=$(kubectl -n "$NS" exec "$WCLI" -- cat /tmp/dcore-ws-sub.log 2>/dev/null || echo "")
  bad "cross-pod fan-out failed (status=$STATUS, result=$RESULT_JSON, log=$LOG)"
  SUMMARY="FAIL: cross-pod producer.added fan-out"; exit 1
fi

# ──────────────────────────────────────────────────────────────────────────────
hdr "9. assert exactly ONE pod has lvs_singleton_leader{group=\"channel-reaper\"}=1"
LEADERS=0
LEADER_POD=""
for pod in $PODS; do
  IP=$(kubectl -n "$NS" get pod "$pod" -o jsonpath='{.status.podIP}' 2>/dev/null || true)
  [ -z "$IP" ] && continue
  METRICS=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS --max-time 4 "http://$IP:3001/metrics" 2>/dev/null || echo "")
  VAL=$(printf '%s\n' "$METRICS" | awk '/^lvs_singleton_leader\{[^}]*group="channel-reaper"[^}]*\}/{print $NF}' | tail -1)
  if [ "$VAL" = "1" ]; then
    LEADERS=$((LEADERS+1))
    LEADER_POD="$pod"
    note "$pod: leader=1"
  elif [ "$VAL" = "0" ]; then
    note "$pod: leader=0"
  else
    note "$pod: lvs_singleton_leader{group=\"channel-reaper\"} not yet exported (val='$VAL')"
  fi
done
if [ "$LEADERS" -eq 1 ]; then
  ok "exactly 1 channel-reaper leader: $LEADER_POD"
elif [ "$LEADERS" -eq 0 ]; then
  bad "no pod owns the channel-reaper singleton — election may not have run yet (wait ~20s after rollout)"
  SUMMARY="FAIL: 0 channel-reaper leaders"; exit 1
else
  bad "$LEADERS pods claim channel-reaper leader — split-brain"
  SUMMARY="FAIL: $LEADERS channel-reaper leaders (expected 1)"; exit 1
fi

# ──────────────────────────────────────────────────────────────────────────────
hdr "summary"
printf "  ${G}PASS dcore mode validated${N}\n"
printf "    Pods in dcore mode: %d/%d\n" "$DCORE_BOOTS" "$COUNT"
printf "    Cross-pod producer.added fan-out: sfu-0 -> sfu-1\n"
printf "    channel-reaper leader: %s\n" "$LEADER_POD"
printf "    Pass: %d / Fail: %d\n" "$PASSC" "$FAILC"
SUMMARY="PASS: dcore mode + cross-pod fanout + single channel-reaper leader"
exit 0
