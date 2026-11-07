#!/usr/bin/env bash
# Multi-pod baseline: observe channel distribution before/after scale-up.
#
# Phase-3 goal is per-pod balanced ownership. Today there's no rebalancing,
# so the expected behavior is:
#   - Old channels stay where they were created (no migration).
#   - New channels created post-scale-up land on whichever pod the WHIP
#     POST happens to hit ("first-WHIP-wins").
#
# This script does NOT assert balance. It records the distribution as a
# baseline so phase 3 can show improvement.
#
# Steps:
#   1. Scale statefulset/sfu to 2 replicas; wait Ready.
#   2. Create 6 channels and record owner pod for each (Redis or producers API).
#   3. Scale to 4 replicas; wait Ready.
#   4. Create 6 more channels with WHIP POSTs hitting any pod (round-robin).
#   5. Print distribution histogram. PASS if at least one new channel
#      registered on a pod that didn't exist at step 2.

set -euo pipefail

NS=${NS:-live-streaming}
# No default token: use $ADMIN_TOKEN, else the cluster's admin-token Secret.
ADMIN_TOKEN="${ADMIN_TOKEN:-$(kubectl -n live-streaming get secret admin-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d 2>/dev/null)}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN, or create the admin-token Secret with hack/genadmin.sh}"
STS=${STS:-sfu}
INITIAL_REPLICAS=${INITIAL_REPLICAS:-2}
SCALED_REPLICAS=${SCALED_REPLICAS:-4}
CHANNELS_PER_PHASE=${CHANNELS_PER_PHASE:-6}
READY_TIMEOUT=${READY_TIMEOUT:-180}

# tty colour helpers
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

# Tracked across phases: arn list and a parallel "owner_pod" list so cleanup
# can delete each one. Plain shell-array — bash is fine here.
ARNS=()
WCLI=""
SUMMARY="(no summary)"

# Resolve a pod IP for any given ordinal (sfu-N).
sfu_ip() {
  kubectl -n "$NS" get pod "sfu-$1" -o jsonpath='{.status.podIP}' 2>/dev/null || true
}

# Resolve a pod IP for *any* currently-running sfu pod (fallback for cleanup).
any_sfu_ip() {
  kubectl -n "$NS" get pods -l app=sfu -o jsonpath='{range .items[*]}{.status.podIP} {end}' 2>/dev/null \
    | tr ' ' '\n' | grep -v '^$' | head -1
}

cleanup() {
  set +e
  hdr "cleanup"
  if [ "${#ARNS[@]}" -gt 0 ] && [ -n "$WCLI" ]; then
    IP=$(any_sfu_ip)
    if [ -n "$IP" ]; then
      for arn in "${ARNS[@]}"; do
        ARN_ENC_C=$(printf '%s' "$arn" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
        kubectl -n "$NS" exec "$WCLI" -- \
          curl -sS --max-time 4 -X DELETE "http://$IP:3001/api/channels/$ARN_ENC_C" \
          -H "Authorization: Bearer $ADMIN_TOKEN" -o /dev/null >/dev/null 2>&1 || true
      done
      note "deleted ${#ARNS[@]} test channel(s)"
    else
      warn "no sfu pod available for cleanup; channels may be left behind: ${ARNS[*]}"
    fi
  fi
  printf "\n${B}== final ==${N}\n  %s\n" "$SUMMARY"
}
trap cleanup EXIT

# ──────────────────────────────────────────────────────────────────────────────
hdr "0. discover wcli"
WCLI=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
if [ -z "$WCLI" ]; then bad "wcli pod not found"; SUMMARY="FAIL: wcli missing"; exit 2; fi
ok "wcli pod = $WCLI"

# ──────────────────────────────────────────────────────────────────────────────
hdr "1. scale to $INITIAL_REPLICAS replicas"
kubectl -n "$NS" scale "statefulset/$STS" --replicas="$INITIAL_REPLICAS" >/dev/null
if ! kubectl -n "$NS" rollout status "statefulset/$STS" --timeout="${READY_TIMEOUT}s" >/dev/null 2>&1; then
  bad "statefulset never reached $INITIAL_REPLICAS Ready replicas in ${READY_TIMEOUT}s"
  SUMMARY="FAIL: initial scale never Ready"
  exit 2
fi
ok "$STS at $INITIAL_REPLICAS replicas, all Ready"

# Snapshot pod set BEFORE scale-up — used later to identify "new" pods.
PRE_PODS=$(kubectl -n "$NS" get pods -l app=sfu -o jsonpath='{range .items[*]}{.metadata.name} {end}' 2>/dev/null | tr ' ' '\n' | grep -v '^$' | sort)
note "pre-scale pods: $(echo $PRE_PODS | tr '\n' ' ')"

# ──────────────────────────────────────────────────────────────────────────────
# Helper: create a channel via WHIP POST hitting target_pod_ip, do a 5s
# publish so claim() runs, and emit the owning pod ordinal.
create_and_claim() {
  local label=$1
  local ip=$2
  local out_arn out_key arn_enc owner

  CHAN_BODY="{\"name\":\"$label\"}"
  CHAN=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS --max-time 5 -X POST \
    "http://$ip:3001/api/channels" \
    -H 'Content-Type: application/json' \
    -H "Authorization: Bearer $ADMIN_TOKEN" \
    -d "$CHAN_BODY" 2>/dev/null || true)
  out_arn=$(echo "$CHAN" | jq -r '.arn // empty' 2>/dev/null || true)
  out_key=$(echo "$CHAN" | jq -r '.streamKey // empty' 2>/dev/null || true)
  if [ -z "$out_arn" ] || [ -z "$out_key" ]; then
    echo "ERR_CREATE"
    return
  fi
  arn_enc=$(printf '%s' "$out_arn" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
  ARNS+=("$out_arn")

  # Short publish to claim ownership. We don't care if it actually streams —
  # we just need the WHIP claim() to fire so /api/channels/<arn>/producers
  # can identify the owner pod.
  kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
    pkill -f 'wcli publish' 2>/dev/null
    rm -f /tmp/scaleup-pub.ivf /tmp/scaleup-pub.log
    ffmpeg -hide_banner -loglevel error -y -f lavfi \
      -i 'testsrc2=size=320x240:rate=15' -t 6 \
      -c:v libvpx -b:v 300k -deadline realtime /tmp/scaleup-pub.ivf 2>/dev/null
    nohup wcli publish \
      --url 'http://$ip:3001/api/channels/$arn_enc/whip' \
      --stream-key '$out_key' \
      --file /tmp/scaleup-pub.ivf \
      >/tmp/scaleup-pub.log 2>&1 &
  " >/dev/null 2>&1 || true

  # Find the owner pod by polling each running sfu pod's
  # /api/channels/<arn>/producers (non-piped). First pod that has it = owner.
  owner="unknown"
  for attempt in 1 2 3 4 5 6 7 8; do
    sleep 1
    for p in $(kubectl -n "$NS" get pods -l app=sfu -o jsonpath='{range .items[*]}{.metadata.name},{.status.podIP} {end}' 2>/dev/null); do
      pname=${p%,*}
      pip=${p##*,}
      [ -z "$pip" ] && continue
      PRODS=$(kubectl -n "$NS" exec "$WCLI" -- \
        curl -sS --max-time 2 -H "Authorization: Bearer $ADMIN_TOKEN" \
        "http://$pip:3001/api/channels/$arn_enc/producers" 2>/dev/null || echo '[]')
      COUNT=$(echo "$PRODS" | jq '[.[] | select(.isPiped == false)] | length' 2>/dev/null || echo 0)
      if [ "${COUNT:-0}" -ge 1 ]; then
        owner=$pname
        break 2
      fi
    done
  done

  # Stop the publish before next iteration.
  kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c \
    "pkill -f 'wcli publish' 2>/dev/null; true" >/dev/null 2>&1 || true

  echo "$owner"
}

# ──────────────────────────────────────────────────────────────────────────────
hdr "2. create $CHANNELS_PER_PHASE channels (phase A — pre-scale)"
declare -a PHASE_A_OWNERS=()
SFU0_IP_A=$(sfu_ip 0)
if [ -z "$SFU0_IP_A" ]; then bad "sfu-0 IP missing"; SUMMARY="FAIL: sfu-0 missing"; exit 2; fi

for n in $(seq 1 "$CHANNELS_PER_PHASE"); do
  owner=$(create_and_claim "scaleup-A-$n" "$SFU0_IP_A")
  if [ "$owner" = "ERR_CREATE" ]; then
    warn "channel A-$n: create failed"
    PHASE_A_OWNERS+=("create-failed")
    continue
  fi
  ok "channel A-$n owner = $owner"
  PHASE_A_OWNERS+=("$owner")
done

# ──────────────────────────────────────────────────────────────────────────────
hdr "3. scale to $SCALED_REPLICAS replicas"
kubectl -n "$NS" scale "statefulset/$STS" --replicas="$SCALED_REPLICAS" >/dev/null
if ! kubectl -n "$NS" rollout status "statefulset/$STS" --timeout="${READY_TIMEOUT}s" >/dev/null 2>&1; then
  bad "statefulset never reached $SCALED_REPLICAS Ready replicas in ${READY_TIMEOUT}s"
  SUMMARY="FAIL: scaled rollout never Ready"
  exit 2
fi
ok "$STS at $SCALED_REPLICAS replicas, all Ready"

POST_PODS=$(kubectl -n "$NS" get pods -l app=sfu -o jsonpath='{range .items[*]}{.metadata.name} {end}' 2>/dev/null | tr ' ' '\n' | grep -v '^$' | sort)
note "post-scale pods: $(echo $POST_PODS | tr '\n' ' ')"

# Compute "new pods" = post-scale set - pre-scale set
NEW_PODS=$(comm -23 <(echo "$POST_PODS") <(echo "$PRE_PODS") | tr '\n' ' ')
note "new pods after scale-up: $NEW_PODS"

# ──────────────────────────────────────────────────────────────────────────────
hdr "4. create $CHANNELS_PER_PHASE channels (phase B — post-scale, round-robin WHIP target)"
# Round-robin WHIP target across all current pods so we exercise
# "first-WHIP-wins" on every pod, not just sfu-0.
# Bash 3.2 (macOS default) lacks mapfile; use a portable read-loop.
POST_POD_ARR=()
while IFS= read -r _line; do
  [ -z "$_line" ] && continue
  POST_POD_ARR+=("$_line")
done < <(kubectl -n "$NS" get pods -l app=sfu -o jsonpath='{range .items[*]}{.metadata.name}{"\n"}{end}' 2>/dev/null)
declare -a PHASE_B_OWNERS=()
for n in $(seq 1 "$CHANNELS_PER_PHASE"); do
  TARGET=${POST_POD_ARR[$(( (n-1) % ${#POST_POD_ARR[@]} ))]}
  TARGET_IP=$(kubectl -n "$NS" get pod "$TARGET" -o jsonpath='{.status.podIP}' 2>/dev/null || true)
  if [ -z "$TARGET_IP" ]; then
    warn "could not resolve $TARGET; skipping"
    PHASE_B_OWNERS+=("unresolvable")
    continue
  fi
  note "WHIP target for B-$n = $TARGET ($TARGET_IP)"
  owner=$(create_and_claim "scaleup-B-$n" "$TARGET_IP")
  if [ "$owner" = "ERR_CREATE" ]; then
    warn "channel B-$n: create failed"
    PHASE_B_OWNERS+=("create-failed")
    continue
  fi
  ok "channel B-$n owner = $owner (WHIP target was $TARGET)"
  PHASE_B_OWNERS+=("$owner")
done

# ──────────────────────────────────────────────────────────────────────────────
hdr "5. distribution histogram"
print_hist() {
  local label=$1; shift
  printf "  ${B}%s${N}\n" "$label"
  printf '%s\n' "$@" | sort | uniq -c | sort -rn | awk '{printf "    %3d  %s\n", $1, $2}'
}
print_hist "phase A (pre-scale, $CHANNELS_PER_PHASE channels):" "${PHASE_A_OWNERS[@]}"
print_hist "phase B (post-scale, $CHANNELS_PER_PHASE channels):" "${PHASE_B_OWNERS[@]}"

# Did any phase-B channel land on a *new* pod?
NEW_POD_HITS=0
for owner in "${PHASE_B_OWNERS[@]}"; do
  for np in $NEW_PODS; do
    [ "$owner" = "$np" ] && NEW_POD_HITS=$((NEW_POD_HITS+1))
  done
done
note "phase-B channels owned by new pods: $NEW_POD_HITS / ${#PHASE_B_OWNERS[@]}"

# ──────────────────────────────────────────────────────────────────────────────
hdr "6. result"
# Today's pass criterion (phase-3 baseline): at least 1 of the new channels
# must register on a pod that didn't exist before scale-up. This proves
# WHIP-routing reaches new pods. Balance is NOT asserted.
if [ "$NEW_POD_HITS" -ge 1 ]; then
  SUMMARY="PASS [baseline]: $NEW_POD_HITS/$CHANNELS_PER_PHASE phase-B channels landed on new pods (no rebalance asserted; phase-3 will tighten)"
  printf "${G}%s${N}\n" "$SUMMARY"
  exit 0
else
  SUMMARY="FAIL: no phase-B channel landed on a new pod — WHIP routing not reaching scaled-up replicas"
  printf "${R}%s${N}\n" "$SUMMARY"
  exit 1
fi
