#!/usr/bin/env bash
# Multi-pod fault-injection: trigger `kubectl rollout restart statefulset/sfu`
# while a publisher is live and observe whether the stream survives end-to-end
# or fails with an operator-actionable error.
#
# Today's expectation (pre phase-2): the stream FAILS — WHIP transport is
# pinned to one pod, and that pod gets terminated mid-rollout. We log
# whether the failure was clean (publisher exits with an error message) vs.
# silent (publisher hangs).
#
# After phase 2 we expect either: (a) survival via WHIP migration, or
# (b) a fast clean failure with a log line operators can grep for.
#
# Output: one-line summary. Exit 0 only if either survival OR a clean
# observable failure was seen; exit 1 only on test-harness errors.

set -euo pipefail

NS=${NS:-live-streaming}
# No default token: use $ADMIN_TOKEN, else the cluster's admin-token Secret.
ADMIN_TOKEN="${ADMIN_TOKEN:-$(kubectl -n live-streaming get secret admin-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d 2>/dev/null)}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN, or create the admin-token Secret with hack/genadmin.sh}"
PUBLISH_SECS=${PUBLISH_SECS:-180}
ROLLOUT_TIMEOUT=${ROLLOUT_TIMEOUT:-300}
STS=${STS:-sfu}

# tty colour helpers (mirror validate-full-lifecycle.sh)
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
warn() { printf "  ${Y}!${N} %s\n" "$1"; }
hdr()  { printf "\n${B}== %s ==${N}\n" "$1"; }

if ! command -v kubectl >/dev/null 2>&1; then
  printf "ERROR: kubectl not found in PATH.\n" >&2
  exit 2
fi
if ! command -v jq >/dev/null 2>&1; then
  printf "ERROR: jq not found in PATH.\n" >&2
  exit 2
fi

ARN=""
SFU0_IP=""
WCLI=""
SUMMARY="(no summary)"

cleanup() {
  set +e
  hdr "cleanup"
  if [ -n "$WCLI" ]; then
    kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c \
      "pkill -f 'wcli publish' 2>/dev/null; pkill -f 'wcli subscribe' 2>/dev/null; true" \
      >/dev/null 2>&1
    note "killed any stray wcli in $WCLI"
  fi
  if [ -n "$ARN" ]; then
    ARN_ENC_C=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
    # Try every running sfu pod IP for cleanup — owner may have moved.
    for ip in $(kubectl -n "$NS" get pods -l app=sfu -o jsonpath='{range .items[*]}{.status.podIP} {end}' 2>/dev/null); do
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
hdr "1. discover wcli + sfu-0"
WCLI=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
if [ -z "$WCLI" ]; then bad "wcli pod not found"; SUMMARY="FAIL: wcli missing"; exit 2; fi
ok "wcli pod = $WCLI"

SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}' 2>/dev/null || true)
if [ -z "$SFU0_IP" ]; then bad "sfu-0 podIP missing"; SUMMARY="FAIL: sfu-0 missing"; exit 2; fi
ok "sfu-0 = $SFU0_IP"

# ──────────────────────────────────────────────────────────────────────────────
hdr "2. create channel"
CHAN=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS -X POST "http://$SFU0_IP:3001/api/channels" \
  -H 'Content-Type: application/json' \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  -d '{"name":"rolling-restart-test"}' 2>/dev/null || true)
ARN=$(echo "$CHAN" | jq -r '.arn // empty' 2>/dev/null || true)
KEY=$(echo "$CHAN" | jq -r '.streamKey // empty' 2>/dev/null || true)
if [ -z "$ARN" ] || [ -z "$KEY" ]; then
  bad "channel create failed; response=$CHAN"
  SUMMARY="FAIL: channel create"
  exit 2
fi
ARN_ENC=$(printf '%s' "$ARN" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
ok "channel arn=$ARN"

# ──────────────────────────────────────────────────────────────────────────────
hdr "3. encode + start wcli WHIP publish"
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  rm -f /tmp/rollout-pub.log /tmp/rollout-pub.ivf
  ffmpeg -hide_banner -loglevel error -y -f lavfi \
    -i 'testsrc2=size=640x360:rate=30' \
    -t $PUBLISH_SECS \
    -c:v libvpx -b:v 500k -deadline realtime /tmp/rollout-pub.ivf
" >/dev/null 2>&1
IVF_SIZE=$(kubectl -n "$NS" exec "$WCLI" -- stat -c '%s' /tmp/rollout-pub.ivf 2>/dev/null | tr -d ' \r\n' || echo 0)
if [ "${IVF_SIZE:-0}" -lt 1000 ]; then
  bad "ivf encode failed (size=$IVF_SIZE)"
  SUMMARY="FAIL: ivf encode"
  exit 2
fi
ok "encoded source (${IVF_SIZE}B)"

kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  nohup wcli publish \
    --url 'http://$SFU0_IP:3001/api/channels/$ARN_ENC/whip' \
    --stream-key '$KEY' \
    --file /tmp/rollout-pub.ivf \
    >/tmp/rollout-pub.log 2>&1 &
" >/dev/null 2>&1
ok "wcli publish launched on sfu-0"

# Confirm producer is live before we wreck the cluster.
PROD_OK=0
for i in 1 2 3 4 5 6 7 8 9 10; do
  PRODS=$(kubectl -n "$NS" exec "$WCLI" -- \
    curl -sS --max-time 3 -H "Authorization: Bearer $ADMIN_TOKEN" \
    "http://$SFU0_IP:3001/api/channels/$ARN_ENC/producers" 2>/dev/null || echo '[]')
  COUNT=$(echo "$PRODS" | jq '[.[] | select(.isPiped == false)] | length' 2>/dev/null || echo 0)
  if [ "${COUNT:-0}" -ge 1 ]; then PROD_OK=1; break; fi
  sleep 1
done
if [ "$PROD_OK" -ne 1 ]; then
  bad "producer never registered on sfu-0; cannot exercise rolling restart"
  SUMMARY="FAIL: producer never registered"
  exit 2
fi
ok "producer registered on sfu-0"

# ──────────────────────────────────────────────────────────────────────────────
hdr "4. kubectl rollout restart statefulset/$STS"
ROLL_T0=$(date +%s)
if ! kubectl -n "$NS" rollout restart "statefulset/$STS" >/dev/null 2>&1; then
  bad "rollout restart command failed"
  SUMMARY="FAIL: rollout restart command"
  exit 2
fi
ok "rollout restart issued at T0=${ROLL_T0}"

# Wait for rollout to finish (or timeout). We don't fail if it times out —
# we just record what happened.
ROLLOUT_RESULT="unknown"
if kubectl -n "$NS" rollout status "statefulset/$STS" --timeout="${ROLLOUT_TIMEOUT}s" >/dev/null 2>&1; then
  ROLLOUT_RESULT="completed"
  ok "rollout completed"
else
  ROLLOUT_RESULT="timed-out"
  warn "rollout did not complete within ${ROLLOUT_TIMEOUT}s"
fi
ROLL_T1=$(date +%s)
ROLLOUT_DUR=$((ROLL_T1 - ROLL_T0))

# ──────────────────────────────────────────────────────────────────────────────
hdr "5. check publisher state post-rollout"
# Three buckets:
#   (a) survived: wcli still running AND a non-piped producer is visible
#       on *some* sfu pod for this channel
#   (b) clean failure: wcli exited and its log contains an error string
#       (operator-actionable: e.g. WHIP closed, ICE failed, transport gone)
#   (c) silent failure: wcli still running but no producer anywhere
PUB_RUNNING=$(kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c \
  "pgrep -f 'wcli publish' >/dev/null && echo yes || echo no" 2>/dev/null | tr -d ' \r\n')
note "wcli publish process running: $PUB_RUNNING"

# Find any producer for this ARN across all currently-Ready sfu pods.
PROD_SEEN_ON=""
for ip in $(kubectl -n "$NS" get pods -l app=sfu -o jsonpath='{range .items[*]}{.status.podIP} {end}' 2>/dev/null); do
  [ -z "$ip" ] && continue
  PRODS=$(kubectl -n "$NS" exec "$WCLI" -- \
    curl -sS --max-time 3 -H "Authorization: Bearer $ADMIN_TOKEN" \
    "http://$ip:3001/api/channels/$ARN_ENC/producers" 2>/dev/null || echo '[]')
  COUNT=$(echo "$PRODS" | jq '[.[] | select(.isPiped == false)] | length' 2>/dev/null || echo 0)
  if [ "${COUNT:-0}" -ge 1 ]; then
    PROD_SEEN_ON="$ip"
    break
  fi
done

PUB_LOG=$(kubectl -n "$NS" exec "$WCLI" -- tail -50 /tmp/rollout-pub.log 2>/dev/null || true)

if [ "$PUB_RUNNING" = "yes" ] && [ -n "$PROD_SEEN_ON" ]; then
  CASE="survived"
  ok "stream SURVIVED: producer still live on $PROD_SEEN_ON, publisher still running"
elif [ "$PUB_RUNNING" = "no" ]; then
  ERR_MATCH=$(printf "%s" "$PUB_LOG" | grep -iE 'error|failed|closed|ICE|disconnect|gone|EOF|WHIP' | tail -3 || true)
  if [ -n "$ERR_MATCH" ]; then
    CASE="clean-failure"
    warn "stream FAILED CLEANLY (operator-actionable error in publisher log)"
    note "log tail: $(printf "%s" "$ERR_MATCH" | tr '\n' ' | ')"
  else
    CASE="silent-failure"
    bad "publisher exited but no obvious error string in log"
  fi
else
  # Publisher running but no producer registered anywhere.
  CASE="silent-failure"
  bad "publisher still running but no live producer found post-rollout"
fi

# ──────────────────────────────────────────────────────────────────────────────
hdr "6. summary"
case "$CASE" in
  survived)
    SUMMARY="PASS [survived]: rollout=${ROLLOUT_RESULT} in ${ROLLOUT_DUR}s; publisher and producer survived end-to-end"
    printf "${G}%s${N}\n" "$SUMMARY"
    exit 0
    ;;
  clean-failure)
    # Today's expected baseline. Operator can act; counts as PASS for the
    # observability gate.
    SUMMARY="PASS [clean-failure, baseline]: rollout=${ROLLOUT_RESULT} in ${ROLLOUT_DUR}s; publisher exited with actionable error"
    printf "${Y}%s${N}\n" "$SUMMARY"
    exit 0
    ;;
  silent-failure|*)
    SUMMARY="FAIL [silent-failure]: rollout=${ROLLOUT_RESULT} in ${ROLLOUT_DUR}s; stream broken with no actionable signal"
    printf "${R}%s${N}\n" "$SUMMARY"
    exit 1
    ;;
esac
