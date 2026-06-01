#!/usr/bin/env bash
# validate-dcore-flip.sh — click-to-run "is dcore ready for prod?" gate.
#
# Chains the existing validators that cover the I1/I2/I3 surface from the
# migration-validation backlog:
#
#   I1 cross-pod fan-out          → scripts/validate-cross-pod-watch.sh
#   I2 channel ownership routing  → scripts/validate-channel-pinning.sh
#   I3 pod-restart resilience     → scripts/validate-pod-kill.sh
#
# Run this AFTER applying the dcore overlay:
#
#   kubectl apply -k k8s/overlays/dcore/
#   kubectl -n live-streaming rollout status statefulset/sfu --timeout=300s
#   scripts/validate-dcore-flip.sh
#
# This script does NOT switch overlays — same separation-of-concerns as
# validate-mode-parity.sh.
#
# Env:
#   PUBLISH_SECS / WHEP_SECS  forwarded to validate-cross-pod-watch.sh
#
# Exit codes: 0 all green, 1 any validator failed, 2 tooling missing.

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"

if [ -t 1 ]; then
  G='\033[32m'; R='\033[31m'; Y='\033[33m'; B='\033[36m'; D='\033[2m'; N='\033[0m'
else
  G= R= Y= B= D= N=
fi

if ! command -v kubectl >/dev/null 2>&1; then
  printf "${R}ERROR${N}: kubectl not in PATH.\n" >&2
  exit 2
fi

# Confirm we're in dcore mode before we waste an hour failing on the wrong
# assumption. scripts/validate-dcore-mode.sh asserts USE_DISTRIBUTED_CORE=true
# is set on the running sfu pods.
hdr() { printf "\n${B}== %s ==${N}\n" "$1"; }
hdr "preflight: confirm dcore mode"
if ! "$SCRIPT_DIR/validate-dcore-mode.sh" >/tmp/dcore-mode-precheck.log 2>&1; then
  printf "${R}✗${N} cluster is NOT in dcore mode — apply k8s/overlays/dcore/ first.\n"
  printf "    tail of validate-dcore-mode.sh:\n"
  tail -20 /tmp/dcore-mode-precheck.log | sed 's/^/      /'
  exit 1
fi
printf "${G}✓${N} cluster is in dcore mode\n"

FAILED=()
run_step() {
  local label="$1"; shift
  hdr "$label"
  if "$@"; then
    printf "${G}✓ %s passed${N}\n" "$label"
    return 0
  else
    printf "${R}✗ %s FAILED${N}\n" "$label"
    FAILED+=("$label")
    return 1
  fi
}

# ── I1: cross-pod fan-out (mesh-pipe RPC via dcore PeerMessaging) ────────────
run_step "I1 cross-pod-watch" \
  "$SCRIPT_DIR/validate-cross-pod-watch.sh" || true

# ── I2: channel ownership routing ────────────────────────────────────────────
run_step "I2 channel-pinning (ownership routing)" \
  "$SCRIPT_DIR/validate-channel-pinning.sh" || true

# ── I3: pod-restart resilience ───────────────────────────────────────────────
run_step "I3 pod-kill (singleton + reclaim resilience)" \
  "$SCRIPT_DIR/validate-pod-kill.sh" || true

# ── metrics parity (cheap; piggyback) ────────────────────────────────────────
run_step "metrics parity (auto-detected mode)" \
  "$SCRIPT_DIR/validate-metrics-parity.sh" || true

# ── summary ──────────────────────────────────────────────────────────────────
hdr "dcore-flip readiness gate"
if [ "${#FAILED[@]}" -eq 0 ]; then
  printf "${G}all green — dcore mode passes I1+I2+I3+metrics parity.${N}\n"
  exit 0
else
  printf "${R}%d failure(s):${N}\n" "${#FAILED[@]}"
  for f in "${FAILED[@]}"; do
    printf "  ${R}✗${N} %s\n" "$f"
  done
  exit 1
fi
