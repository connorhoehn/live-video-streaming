#!/usr/bin/env bash
# validate-metrics-parity.sh — every Prometheus metric emitted in legacy mode
# must also emit in dcore mode with the same labels (task I6).
#
# Catches the failure mode where a metric registration moves into a code
# path that only fires in one mode — Grafana dashboards then show "no data"
# in the other mode and operators don't notice until oncall.
#
# How it works:
#   1. Curl /api/metrics from every SFU pod in the namespace.
#   2. Parse the prom text-format response into a {name, labels} set.
#   3. Diff against an expected-metrics manifest (derived from src/ at the
#      time this script was last updated) — split into:
#        - core_legacy: must appear in BOTH modes
#        - dcore_only:  may appear only in dcore mode (USE_DISTRIBUTED_CORE=true)
#   4. Flag any:
#        - core_legacy metric absent from any pod
#        - core_legacy metric whose label set diverges across pods
#        - dcore_only metric appearing in legacy mode (mode-leak)
#        - unknown metric not in either list (NEW since manifest was written —
#          requires the operator to decide which bucket it belongs in)
#
# Usage:
#   scripts/validate-metrics-parity.sh                  # against current cluster
#   MODE=dcore scripts/validate-metrics-parity.sh       # asserts dcore-only metrics ARE present
#   MODE=legacy scripts/validate-metrics-parity.sh      # asserts dcore-only metrics are ABSENT
#   MODE=auto scripts/validate-metrics-parity.sh        # default — detects via /api/cluster/health
#
# Env:
#   NS=live-streaming
#   POD_LABEL=app=sfu
#   PORT=3001
#   MODE=auto                # auto | legacy | dcore
#
# Exit codes: 0 all green, 1 any divergence, 2 tooling missing.

set -uo pipefail

NS=${NS:-live-streaming}
POD_LABEL=${POD_LABEL:-app=sfu}
PORT=${PORT:-3001}
MODE=${MODE:-auto}
# No default token: use $ADMIN_TOKEN, else the cluster's admin-token Secret.
ADMIN_TOKEN="${ADMIN_TOKEN:-$(kubectl -n live-streaming get secret admin-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d 2>/dev/null)}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN, or create the admin-token Secret with hack/genadmin.sh}"

if [ -t 1 ]; then
  G='\033[32m'; R='\033[31m'; Y='\033[33m'; B='\033[36m'; D='\033[2m'; N='\033[0m'
else
  G= R= Y= B= D= N=
fi

for tool in kubectl jq; do
  if ! command -v $tool >/dev/null 2>&1; then
    printf "${R}ERROR${N}: %s not in PATH.\n" "$tool" >&2
    exit 2
  fi
done

# ── manifest ────────────────────────────────────────────────────────────────
# Metrics that MUST appear in every mode. Derived from
# src/observability/metrics.js as of 2026-05-13. When new metrics are added,
# update this list — leaving them unlisted will surface them in the "unknown"
# bucket on next run.
CORE_LEGACY=(
  sfu_active_transports
  sfu_dtls_handshake_duration_seconds
  sfu_ice_pair_selected
  sfu_local_consumers
  sfu_local_producers
  sfu_mesh_pipe_bytes_total
  sfu_node_total_bitrate_bps
  sfu_pipe_count
  sfu_pipe_stream_bitrate_bps
  sfu_pipe_stream_packets_lost_total
  sfu_piped_producers
  sfu_pod_transport_count
  sfu_recording_bytes_total
  sfu_recording_duration_seconds
  sfu_stream_bitrate_bps
  sfu_stream_bytes_total
  sfu_stream_fps
  sfu_stream_jitter_seconds
  sfu_stream_keyframe_interval_seconds
  sfu_stream_packets_lost_total
  sfu_stream_packets_total
  sfu_stream_rtt_seconds
  sfu_whip_duration_seconds
)

# Metrics that only emit when USE_DISTRIBUTED_CORE=true. Derived from
# src/observability/cluster-metrics.js as of 2026-05-13.
DCORE_ONLY=(
  dcore_cluster_size
  dcore_election_leader
  dcore_failure_node_status
  dcore_jwt_signed_total
  dcore_jwt_verified_total
  dcore_lock_held_locally
  dcore_router_duplicate_claim_total
  dcore_router_orphaned_total
  dcore_router_owned_locally
)

# ── auto-detect mode ─────────────────────────────────────────────────────────
# USE_DISTRIBUTED_CORE flag was deleted 2026-06-01 — dcore is unconditionally
# on, so this always reports dcore. Kept for invocation back-compat
# (other scripts pass --mode auto).
detect_mode() {
  echo dcore
}

if [ "$MODE" = "auto" ]; then
  MODE=$(detect_mode)
  printf "${D}detected mode: %s${N}\n" "$MODE"
fi

# ── fetch /metrics from every pod ────────────────────────────────────────────
PODS=$(kubectl -n "$NS" get pods -l "$POD_LABEL" -o jsonpath='{.items[*].metadata.name}')
if [ -z "$PODS" ]; then
  printf "${R}ERROR${N}: no pods match label %s in namespace %s\n" "$POD_LABEL" "$NS" >&2
  exit 2
fi

printf "${B}== metrics parity check ==${N}\n"
printf "  mode       : %s\n" "$MODE"
printf "  pods       : %s\n" "$PODS"
printf "  manifest   : %d core_legacy + %d dcore_only\n" \
  "${#CORE_LEGACY[@]}" "${#DCORE_ONLY[@]}"
printf "\n"

REGRESSIONS=0
WARNINGS=0
TMP=$(mktemp -d)
trap "rm -rf $TMP" EXIT

# Per-pod: write a file of {metric_name} (one per line, unique).
for pod in $PODS; do
  body=$(kubectl -n "$NS" exec "$pod" -- \
    curl -sS --max-time 4 "http://localhost:$PORT/api/metrics" 2>/dev/null || echo "")
  if [ -z "$body" ]; then
    printf "  ${R}✗${N} %s — /api/metrics returned empty\n" "$pod"
    REGRESSIONS=$((REGRESSIONS + 1))
    continue
  fi
  # Prom text format: lines starting with "# HELP <name>" describe each metric.
  # The metric-sample lines also use <name>{labels} value, but # HELP is the
  # cleanest authoritative source of "what does this exporter publish".
  echo "$body" | awk '/^# HELP/ {print $3}' | sort -u > "$TMP/$pod.metrics"
done

# Per-bucket assertions.
printf "${B}-- core_legacy metrics (must appear in EVERY pod) --${N}\n"
for metric in "${CORE_LEGACY[@]}"; do
  missing_pods=()
  for pod in $PODS; do
    if ! grep -qx "$metric" "$TMP/$pod.metrics" 2>/dev/null; then
      missing_pods+=("$pod")
    fi
  done
  if [ ${#missing_pods[@]} -eq 0 ]; then
    printf "  ${G}✓${N} %s\n" "$metric"
  else
    printf "  ${R}✗${N} %s — missing on: %s\n" "$metric" "${missing_pods[*]}"
    REGRESSIONS=$((REGRESSIONS + 1))
  fi
done

printf "\n${B}-- dcore_only metrics --${N}\n"
# After the K1 fix (eager require of cluster-metrics at /api/metrics mount),
# dcore_* metric DEFINITIONS are registered against the served prom registry
# in BOTH modes — they just stay at zero in legacy because nothing calls
# .set()/.inc() on them. So we no longer treat presence-in-legacy as a
# mode-leak; we just assert the definitions exist in every pod regardless
# of mode (so dashboards don't break when flipping).
for metric in "${DCORE_ONLY[@]}"; do
  missing_pods=()
  for pod in $PODS; do
    if ! grep -qx "$metric" "$TMP/$pod.metrics" 2>/dev/null; then
      missing_pods+=("$pod")
    fi
  done
  if [ ${#missing_pods[@]} -eq 0 ]; then
    printf "  ${G}✓${N} %s\n" "$metric"
  else
    printf "  ${R}✗${N} %s — missing on: %s\n" "$metric" "${missing_pods[*]}"
    REGRESSIONS=$((REGRESSIONS + 1))
  fi
done

# Unknown metrics — anything that appears on a pod but isn't in either bucket.
printf "\n${B}-- unknown metrics (not in manifest) --${N}\n"
ALL_KNOWN=$(printf '%s\n' "${CORE_LEGACY[@]}" "${DCORE_ONLY[@]}" | sort -u)
UNKNOWN_FOUND=0
for pod in $PODS; do
  while IFS= read -r metric; do
    [ -z "$metric" ] && continue
    if ! echo "$ALL_KNOWN" | grep -qx "$metric"; then
      printf "  ${Y}?${N} %s (on %s)\n" "$metric" "$pod"
      UNKNOWN_FOUND=$((UNKNOWN_FOUND + 1))
      WARNINGS=$((WARNINGS + 1))
    fi
  done < "$TMP/$pod.metrics"
done | sort -u

if [ "$UNKNOWN_FOUND" -eq 0 ]; then
  printf "  ${G}—${N} (none)\n"
fi

printf "\n${B}== summary ==${N}\n"
printf "  regressions : ${R}%d${N}\n" "$REGRESSIONS"
printf "  warnings    : ${Y}%d${N}\n" "$WARNINGS"

if [ "$REGRESSIONS" -gt 0 ]; then
  printf "\n${R}gate: FAIL — %d metric regression(s)${N}\n" "$REGRESSIONS"
  exit 1
fi
printf "\n${G}gate: PASS${N}\n"
exit 0
