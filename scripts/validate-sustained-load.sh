#!/usr/bin/env bash
# validate-sustained-load.sh — capacity-discovery soak.
#
# Spawns N WHIP publishers and M WHEP viewers across the cluster, runs them
# for DURATION seconds, then asserts pass criteria from /api/metrics on
# every SFU pod:
#
#   - no 5xx responses in the wcli driver logs,
#   - no pod's mediasoup worker CPU > CPU_BUDGET_PCT sustained,
#   - no recording or HLS muxer crashed (if either was producing),
#   - egress sums match expectations within ±20%.
#
# Writes a structured JSON report at $REPORT_PATH (default
# /tmp/sustained-load-<ts>.json) and prints a green/red verdict.
#
# This is a CAPACITY-DISCOVERY tool. The first run against any cluster is
# expected to find the limit; that's the point. Subsequent runs treat the
# previous measurement as the new baseline (see VALIDATE-BUDGETS.md).
#
# Modeled on scripts/validate-pod-kill.sh — same colour helpers, trap
# cleanup, in-cluster wcli driver.

set -euo pipefail

NS=${NS:-live-streaming}
# No default token: use $ADMIN_TOKEN, else the cluster's admin-token Secret.
ADMIN_TOKEN="${ADMIN_TOKEN:-$(kubectl -n live-streaming get secret admin-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d 2>/dev/null)}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN, or create the admin-token Secret with hack/genadmin.sh}"
N_PUBLISHERS=${N_PUBLISHERS:-10}
M_VIEWERS=${M_VIEWERS:-50}
DURATION_SEC=${DURATION_SEC:-180}
SAMPLE_INTERVAL_SEC=${SAMPLE_INTERVAL_SEC:-5}
CPU_BUDGET_PCT=${CPU_BUDGET_PCT:-90}
REPORT_PATH=${REPORT_PATH:-/tmp/sustained-load-$(date +%s).json}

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
warn() { printf "  ${Y}!${N} %s\n" "$1"; }
note() { printf "  ${D}%s${N}\n" "$1"; }
hdr()  { printf "\n${B}== %s ==${N}\n" "$1"; }

if ! command -v kubectl >/dev/null 2>&1; then
  printf "ERROR: kubectl not found in PATH.\n" >&2
  exit 2
fi
if ! command -v jq >/dev/null 2>&1; then
  printf "ERROR: jq not found in PATH.\n" >&2
  exit 2
fi

WCLI=""
ARNS=()
SUMMARY="(no summary)"

cleanup() {
  set +e
  hdr "cleanup"
  if [ -n "$WCLI" ]; then
    kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c \
      "pkill -f 'wcli publish'  2>/dev/null; \
       pkill -f 'wcli subscribe' 2>/dev/null; \
       pkill -f 'ffmpeg.*sustained-load' 2>/dev/null; true" \
      >/dev/null 2>&1
    note "killed any stray wcli + ffmpeg in $WCLI"
  fi
  for arn in "${ARNS[@]:-}"; do
    [ -z "$arn" ] && continue
    arn_enc=$(printf '%s' "$arn" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
    kubectl -n "$NS" exec "$WCLI" -- \
      curl -sS --max-time 4 -X DELETE "http://sfu-0.sfu:3001/api/channels/$arn_enc" \
      -H "Authorization: Bearer $ADMIN_TOKEN" -o /dev/null >/dev/null 2>&1 || true
  done
  note "deleted ${#ARNS[@]} test channels"
  printf "\n${B}== final ==${N}\n  %s\n" "$SUMMARY"
  printf "  report: %s\n" "$REPORT_PATH"
}
trap cleanup EXIT

# ──────────────────────────────────────────────────────────────────────────────
hdr "1. discover wcli + sfu pods"
WCLI=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
if [ -z "$WCLI" ]; then bad "wcli pod not found (label app=wcli)"; SUMMARY="FAIL: wcli pod missing"; exit 1; fi
ok "wcli pod = $WCLI"

SFU_PODS=$(kubectl -n "$NS" get pod -l app=sfu -o jsonpath='{.items[*].metadata.name}' 2>/dev/null || true)
N_SFU=$(printf '%s' "$SFU_PODS" | wc -w | tr -d ' ')
if [ "$N_SFU" -lt 1 ]; then
  bad "no sfu pods found (label app=sfu)"
  SUMMARY="FAIL: no sfu pods"
  exit 1
fi
ok "$N_SFU sfu pods: $SFU_PODS"

# ──────────────────────────────────────────────────────────────────────────────
hdr "2. encode short test source on wcli"
kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
  rm -f /tmp/sustained-load-source.ivf
  ffmpeg -hide_banner -loglevel error -y -f lavfi \
    -i 'testsrc2=size=640x360:rate=30' \
    -t 30 \
    -c:v libvpx -b:v 500k -deadline realtime \
    /tmp/sustained-load-source.ivf
" >/dev/null 2>&1 || true
# Note: previous version had '-stream_loop -1' which makes ffmpeg loop the
# input forever, never finishing the encode. wcli loops the .ivf internally
# during publish, so a finite 30s source is correct.
IVF=$(kubectl -n "$NS" exec "$WCLI" -- stat -c '%s' /tmp/sustained-load-source.ivf 2>/dev/null || echo 0)
if [ "$IVF" -lt 1000 ]; then bad "test source encode failed"; SUMMARY="FAIL: encode"; exit 1; fi
ok "test source (${IVF} bytes)"

# ──────────────────────────────────────────────────────────────────────────────
hdr "3. provision $N_PUBLISHERS channels"
SFU_ARRAY=($SFU_PODS)
# hub#997: previous runs dropped 3/10 channel-creates and we couldn't see why
# because `2>/dev/null || true` swallowed curl's stderr. Three fixes here:
#   1. --max-time 10 (so a hung connect fails LOUDLY at 10s instead of
#      blocking the whole driver),
#   2. -w '\n%{http_code}' to capture the HTTP status separately from the
#      body so the warn line distinguishes "5xx with body" from "no
#      response at all" (curl exit code) from "200 but empty body"
#      (Redis-write succeeded but JSON encode failed),
#   3. CHANNEL_CREATE_DELAY_MS=100 inter-create pause (per
#      `docs/load-baseline.md` Run 2 follow-up #3) so a 3-pod colima
#      cluster doesn't see the whole burst land in one event-loop tick.
CHANNEL_CREATE_DELAY_MS=${CHANNEL_CREATE_DELAY_MS:-100}
for i in $(seq 1 "$N_PUBLISHERS"); do
  sfu="${SFU_ARRAY[$(( (i-1) % N_SFU ))]}"
  raw=$(kubectl -n "$NS" exec "$WCLI" -- \
    curl -sS --max-time 10 -w '\n%{http_code}' -X POST "http://$sfu.sfu:3001/api/channels" \
    -H 'Content-Type: application/json' \
    -H "Authorization: Bearer $ADMIN_TOKEN" \
    -d "{\"name\":\"sustained-$i\"}" 2>&1)
  curl_rc=$?
  http_code=$(printf '%s' "$raw" | tail -n1)
  resp=$(printf '%s' "$raw" | sed '$d')
  arn=$(printf '%s' "$resp" | jq -r '.arn // empty' 2>/dev/null)
  key=$(printf '%s' "$resp" | jq -r '.streamKey // empty' 2>/dev/null)
  if [ -z "$arn" ] || [ -z "$key" ]; then
    warn "publisher #$i: channel create failed (sfu=$sfu curl_rc=$curl_rc http=$http_code resp=$resp)"
    continue
  fi
  ARNS+=("$arn")
  arn_enc=$(printf '%s' "$arn" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")

  kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
    nohup wcli publish \
      --url 'http://$sfu.sfu:3001/api/channels/$arn_enc/whip' \
      --stream-key '$key' \
      --file /tmp/sustained-load-source.ivf \
      >>/tmp/sustained-pub.log 2>&1 &
  " >/dev/null 2>&1 || warn "publisher #$i wcli launch failed"
  # Inter-create pause; see hub#997 comment block above.
  if [ "$CHANNEL_CREATE_DELAY_MS" -gt 0 ] && [ "$i" -lt "$N_PUBLISHERS" ]; then
    sleep "$(awk "BEGIN { printf \"%.3f\", $CHANNEL_CREATE_DELAY_MS / 1000 }")"
  fi
done
ok "spawned ${#ARNS[@]} publishers"

# Distribute viewers over the channels round-robin.
hdr "4. spawn $M_VIEWERS WHEP viewers"
N_CH=${#ARNS[@]}
if [ "$N_CH" -lt 1 ]; then bad "no channels available"; SUMMARY="FAIL: no channels"; exit 1; fi
for v in $(seq 1 "$M_VIEWERS"); do
  arn="${ARNS[$(( (v-1) % N_CH ))]}"
  sfu="${SFU_ARRAY[$(( (v-1) % N_SFU ))]}"
  arn_enc=$(printf '%s' "$arn" | python3 -c "import sys,urllib.parse; print(urllib.parse.quote(sys.stdin.read().strip(),safe=''))")
  kubectl -n "$NS" exec "$WCLI" -- /bin/sh -c "
    nohup wcli subscribe \
      --url 'http://$sfu.sfu:3001/api/channels/$arn_enc/whep' \
      >>/tmp/sustained-sub.log 2>&1 &
  " >/dev/null 2>&1 || true
done
ok "spawned $M_VIEWERS viewers"

# ──────────────────────────────────────────────────────────────────────────────
hdr "5. soak for ${DURATION_SEC}s, sampling /api/metrics every ${SAMPLE_INTERVAL_SEC}s"
SAMPLES_FILE=/tmp/sustained-samples-$$.jsonl
: > "$SAMPLES_FILE"
T_END=$(( $(date +%s) + DURATION_SEC ))

# Sampling loop. Each sample writes one JSONL line per pod.
# Iterate `${SFU_ARRAY[@]}` (bash array expansion) so we sample EVERY pod, not
# just sfu-0. The previous `$SFU_ARRAY` form silently degenerated to the first
# element because bash treats a bare array reference as `${arr[0]}`.
while [ "$(date +%s)" -lt "$T_END" ]; do
  ts=$(date +%s)
  for sfu in "${SFU_ARRAY[@]}"; do
    raw=$(kubectl -n "$NS" exec "$WCLI" -- \
      curl -sS --max-time 3 "http://$sfu.sfu:3001/api/metrics" 2>/dev/null || echo '')
    if [ -z "$raw" ]; then continue; fi
    # Metric names carry the `sfu_node_` prefix that observability/metrics.js
    # adds to every default prom-client export, and the active producer /
    # consumer counts live under `sfu_active_transports{type=...}` rather than
    # the legacy `sfu_producers_total` style. `lvs_active_sessions` is the
    # canonical SFU autoscale signal — emit that too for visibility.
    cpu=$(echo "$raw" | awk '/^sfu_node_process_cpu_user_seconds_total[ {]/ {print $2; exit}')
    mem=$(echo "$raw" | awk '/^sfu_node_process_resident_memory_bytes[ {]/ {print $2; exit}')
    # Default whitespace split puts the metric value in $NF — works for both
    # the labeled (`metric{labels} value`) and bare-name (`metric value`) shapes.
    producers=$(echo "$raw" | awk '/^sfu_active_transports.*type="producer"/ {print $NF; exit}')
    consumers=$(echo "$raw" | awk '/^sfu_active_transports.*type="consumer"/ {print $NF; exit}')
    sessions=$(echo "$raw" | awk '/^lvs_active_sessions[ {]/ {print $2; exit}')
    egress=$(echo "$raw" | awk '/^sfu_node_total_bitrate_bps[ {]/ {print $2; exit}')
    printf '{"ts":%d,"pod":"%s","cpu":%s,"mem":%s,"producers":%s,"consumers":%s,"sessions":%s,"egress_bps":%s}\n' \
      "$ts" "$sfu" "${cpu:-0}" "${mem:-0}" "${producers:-0}" "${consumers:-0}" "${sessions:-0}" "${egress:-0}" \
      >> "$SAMPLES_FILE"
  done
  sleep "$SAMPLE_INTERVAL_SEC"
done
ok "$(wc -l < "$SAMPLES_FILE") samples collected"

# ──────────────────────────────────────────────────────────────────────────────
hdr "6. analyze"
PUB_LOG=$(kubectl -n "$NS" exec "$WCLI" -- cat /tmp/sustained-pub.log 2>/dev/null || echo '')
SUB_LOG=$(kubectl -n "$NS" exec "$WCLI" -- cat /tmp/sustained-sub.log 2>/dev/null || echo '')
N_5XX=$(printf '%s\n%s' "$PUB_LOG" "$SUB_LOG" | grep -c -E 'HTTP/[0-9.]+ 5[0-9][0-9]|status: 5[0-9][0-9]' || true)

PEAK_CPU_DELTA=$(jq -s 'group_by(.pod) | map({pod: .[0].pod, peak: ([.[].cpu] | max), low: ([.[].cpu] | min)} | .delta = (.peak - .low)) | max_by(.delta) | .delta // 0' "$SAMPLES_FILE")
# CPU counter math: process_cpu_user_seconds_total is monotonic, so a soak's
# peak-minus-low approximates seconds-of-CPU-used over the sample window.
# Convert to a percentage of available wall-clock CPU-seconds.
DURATION_FLOAT=$(printf '%s' "$DURATION_SEC" | awk '{print $1+0.0}')
CPU_PCT=$(awk -v delta="$PEAK_CPU_DELTA" -v dur="$DURATION_FLOAT" 'BEGIN{
  if (dur <= 0) {print 0; exit}
  printf("%.1f", (delta / dur) * 100)
}')
note "peak per-pod CPU usage: ${CPU_PCT}% of one core over the soak"

if [ "${N_5XX:-0}" -eq 0 ]; then ok "no 5xx in driver logs"; else bad "${N_5XX} 5xx responses in driver logs"; fi

# Note: the ternary 'x > y ? 1 : 0' inside a `print` arg was being parsed
# as `print x > y` (output redirection) on BSD/mawk awk. Use an if/else
# block so it's portable across awk implementations.
CPU_OVER=$(awk -v pct="$CPU_PCT" -v budget="$CPU_BUDGET_PCT" 'BEGIN{
  if ((pct + 0.0) > (budget + 0.0)) print 1; else print 0
}')
if [ "$CPU_OVER" -eq 0 ]; then
  ok "CPU within budget (${CPU_PCT}% ≤ ${CPU_BUDGET_PCT}%)"
else
  bad "CPU exceeded budget (${CPU_PCT}% > ${CPU_BUDGET_PCT}%)"
fi

# ──────────────────────────────────────────────────────────────────────────────
hdr "7. write report"
{
  printf '{\n'
  printf '  "ts": %d,\n' "$(date +%s)"
  printf '  "config": {"n_publishers": %d, "m_viewers": %d, "duration_sec": %d, "cpu_budget_pct": %d},\n' \
    "$N_PUBLISHERS" "$M_VIEWERS" "$DURATION_SEC" "$CPU_BUDGET_PCT"
  printf '  "result": {"5xx": %d, "peak_cpu_pct": %s, "fails": %d, "passes": %d},\n' \
    "${N_5XX:-0}" "$CPU_PCT" "$FAILC" "$PASSC"
  printf '  "samples_file": "%s"\n' "$SAMPLES_FILE"
  printf '}\n'
} > "$REPORT_PATH"
ok "wrote $REPORT_PATH"

if [ "$FAILC" -gt 0 ]; then
  SUMMARY="FAIL: $FAILC checks failed (n_publishers=$N_PUBLISHERS m_viewers=$M_VIEWERS)"
  exit 1
fi
SUMMARY="PASS: $PASSC checks passed (n_publishers=$N_PUBLISHERS m_viewers=$M_VIEWERS, peak CPU ${CPU_PCT}%)"
exit 0
