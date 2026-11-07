#!/usr/bin/env bash
# Cross-pod watch test — the load-bearing scenario:
#
#   Publisher → WHIP on sfu-0
#   N viewers → WHEP on sfu-1 (DIFFERENT pod)
#   Assert every viewer receives RTP bytes
#
# Why this exists: validate-fanout.sh tests the legacy /api/rooms cross-pod
# visibility. validate-sustained-load.sh aggregates over many publishers + many
# viewers. Neither pins "publisher on pod-A, viewer on pod-B" and asserts the
# media path works. This script does — it's the regression test for the
# user-visible feature "I stream from one pod, people watch from another."
#
# Mirrors validate-pod-kill.sh structure for colour helpers, trap cleanup,
# and in-cluster wcli driver.

set -euo pipefail

NS=${NS:-live-streaming}
# No default token: use $ADMIN_TOKEN, else the cluster's admin-token Secret.
ADMIN_TOKEN="${ADMIN_TOKEN:-$(kubectl -n live-streaming get secret admin-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d 2>/dev/null)}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN, or create the admin-token Secret with hack/genadmin.sh}"
N_VIEWERS=${N_VIEWERS:-5}
PUBLISH_SECS=${PUBLISH_SECS:-30}
SUBSCRIBE_SECS=${SUBSCRIBE_SECS:-15}
MESH_WAIT_SECS=${MESH_WAIT_SECS:-15}
# Each subscriber should receive at least this many bytes to count as "watched".
# wcli subscribe logs a "received <N> bytes" line; we parse it.
MIN_BYTES=${MIN_BYTES:-50000}

# tty colour helpers (mirror validate-pod-kill.sh).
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
      "pkill -f 'wcli publish' 2>/dev/null; pkill -f 'wcli subscribe' 2>/dev/null; true" \
      >/dev/null 2>&1
    note "killed any stray wcli processes in $WCLI"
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
hdr "1. discover wcli + sfu-0 + sfu-1"
WCLI=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
if [ -z "$WCLI" ]; then bad "wcli pod missing (label app=wcli)"; SUMMARY="FAIL: wcli pod missing"; exit 1; fi
ok "wcli pod = $WCLI"

SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}' 2>/dev/null || true)
SFU1_IP=$(kubectl -n "$NS" get pod sfu-1 -o jsonpath='{.status.podIP}' 2>/dev/null || true)
if [ -z "$SFU0_IP" ] || [ -z "$SFU1_IP" ]; then
  bad "need sfu-0 + sfu-1 podIPs (got '$SFU0_IP' / '$SFU1_IP')"
  SUMMARY="FAIL: need ≥2 sfu replicas"; exit 1
fi
ok "sfu-0=$SFU0_IP  sfu-1=$SFU1_IP"

# ──────────────────────────────────────────────────────────────────────────────
hdr "2. create channel via sfu-0"
CHAN=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -X POST "http://$SFU0_IP:3001/api/channels" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"name":"cross-pod-watch"}' 2>/dev/null || true)
ARN=$(echo "$CHAN" | jq -r '.arn // empty' 2>/dev/null || true)
KEY=$(echo "$CHAN" | jq -r '.streamKey // empty' 2>/dev/null || true)
if [ -z "$ARN" ] || [ -z "$KEY" ]; then
  bad "channel create failed: $CHAN"
  SUMMARY="FAIL: channel create"; exit 1
fi
ARN_ENC=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
ok "channel arn=$ARN"

# ──────────────────────────────────────────────────────────────────────────────
hdr "3. encode test source + start WHIP publish on sfu-0"
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  rm -f /tmp/xpod-pub.log /tmp/xpod-pub.ivf
  ffmpeg -hide_banner -loglevel error -y -f lavfi \
    -i 'testsrc2=size=640x360:rate=30' \
    -t $PUBLISH_SECS \
    -c:v libvpx -b:v 500k -deadline realtime /tmp/xpod-pub.ivf
" >/dev/null 2>&1
IVF_SIZE=$(kubectl -n "$NS" exec "$WCLI" -- stat -c '%s' /tmp/xpod-pub.ivf 2>/dev/null | tr -d ' \r\n' || echo 0)
if [ "${IVF_SIZE:-0}" -lt 1000 ]; then
  bad "failed to encode test .ivf (size=$IVF_SIZE)"
  SUMMARY="FAIL: ivf encode"; exit 1
fi
ok "encoded test source (${IVF_SIZE} bytes)"

kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  nohup wcli publish \
    --url 'http://$SFU0_IP:3001/api/channels/$ARN_ENC/whip' \
    --stream-key '$KEY' \
    --file /tmp/xpod-pub.ivf \
    >/tmp/xpod-pub.log 2>&1 &
" >/dev/null 2>&1
ok "wcli publish launched on sfu-0"

# ──────────────────────────────────────────────────────────────────────────────
hdr "4. wait for producer to be active on sfu-0 (up to 8s)"
PROD_OK=0
for i in $(seq 1 8); do
  PRODS=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS --max-time 3 \
    "http://$SFU0_IP:3001/api/channels/$ARN_ENC/producers" \
    -H "Authorization: Bearer $ADMIN_TOKEN" 2>/dev/null || echo '[]')
  COUNT=$(echo "$PRODS" | jq 'length' 2>/dev/null || echo 0)
  if [ "${COUNT:-0}" -ge 1 ]; then PROD_OK=1; break; fi
  sleep 1
done
[ "$PROD_OK" -eq 1 ] && ok "producer active on sfu-0" || { bad "no producer after 8s"; SUMMARY="FAIL: publish never started"; exit 1; }

# ──────────────────────────────────────────────────────────────────────────────
hdr "5. wait for mesh fan-out to sfu-1 (up to ${MESH_WAIT_SECS}s)"
MESH_OK=0
for i in $(seq 1 "$MESH_WAIT_SECS"); do
  PIPED=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS --max-time 3 \
    "http://$SFU1_IP:3001/api/channels/$ARN_ENC/producers" \
    -H "Authorization: Bearer $ADMIN_TOKEN" 2>/dev/null || echo '[]')
  COUNT=$(echo "$PIPED" | jq 'length' 2>/dev/null || echo 0)
  if [ "${COUNT:-0}" -ge 1 ]; then MESH_OK=1; break; fi
  sleep 1
done
if [ "$MESH_OK" -eq 1 ]; then
  ok "sfu-1 has piped producer for arn"
else
  note "sfu-1 has no proactively-piped producer — WHEP must trigger pull-on-demand"
fi

# ──────────────────────────────────────────────────────────────────────────────
hdr "6. spawn $N_VIEWERS WHEP subscribers against sfu-1"
for n in $(seq 1 "$N_VIEWERS"); do
  kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
    rm -f /tmp/xpod-sub-$n.log
    nohup wcli subscribe \
      --url 'http://$SFU1_IP:3001/api/channels/$ARN_ENC/whep' \
      --duration ${SUBSCRIBE_SECS}s \
      >/tmp/xpod-sub-$n.log 2>&1 &
  " >/dev/null 2>&1
  ok "viewer #$n started against sfu-1"
done

# ──────────────────────────────────────────────────────────────────────────────
hdr "7. wait for subscribes to complete (${SUBSCRIBE_SECS}s + buffer)"
sleep $((SUBSCRIBE_SECS + 3))

# ──────────────────────────────────────────────────────────────────────────────
hdr "8. verify each viewer received ≥ ${MIN_BYTES} bytes"
WATCHED=0
FAILED_VIEWERS=""
for n in $(seq 1 "$N_VIEWERS"); do
  LOG=$(kubectl -n "$NS" exec "$WCLI" -- cat /tmp/xpod-sub-$n.log 2>/dev/null || echo "")
  # wcli subscribe logs one line per m-line: "subscribe: kind=video packets=N bytes=N".
  # A video-only publisher means the audio line will show bytes=0 — take the
  # MAX across all logged kinds, not just the last line. Trailing `|| true`
  # is load-bearing: with `set -e + pipefail` an empty LOG would make grep
  # exit non-zero and silently abort the for-loop before any viewer is
  # checked. Was a real bug — surfaced 2026-05-13 (defect 2c verification).
  BYTES=$(echo "$LOG" | grep -oE '(bytes[=:]|received[ ]+|rx[=:]|bytes[Rr]eceived[ :=]+)[ ]*[0-9]+' | grep -oE '[0-9]+' | sort -n | tail -1 || true)
  [ -z "$BYTES" ] && BYTES=0
  if [ "${BYTES:-0}" -ge "$MIN_BYTES" ]; then
    ok "viewer #$n: $BYTES bytes received"
    WATCHED=$((WATCHED+1))
  else
    bad "viewer #$n: only ${BYTES:-0} bytes (last log line: $(echo "$LOG" | tail -1))"
    FAILED_VIEWERS="$FAILED_VIEWERS #$n"
  fi
done

# ──────────────────────────────────────────────────────────────────────────────
hdr "summary"
if [ "$WATCHED" -eq "$N_VIEWERS" ]; then
  printf "  ${G}✅ ALL $N_VIEWERS VIEWERS RECEIVED MEDIA${N}\n"
  printf "    Publisher: sfu-0  Viewers: sfu-1\n"
  printf "    Pass: %d / Fail: %d\n" "$PASSC" "$FAILC"
  SUMMARY="PASS: $WATCHED/$N_VIEWERS viewers received ≥${MIN_BYTES} bytes via sfu-1"
  exit 0
else
  printf "  ${R}✗ ONLY $WATCHED/$N_VIEWERS RECEIVED MEDIA${N}\n"
  printf "    Failed: %s\n" "$FAILED_VIEWERS"
  printf "    Pass: %d / Fail: %d\n" "$PASSC" "$FAILC"
  SUMMARY="FAIL: $WATCHED/$N_VIEWERS viewers received media"
  exit 1
fi
