#!/usr/bin/env bash
# Single-command production sanity check.
#
# Runs the core validate-*.sh scripts in a fixed order and aggregates the
# results. Fails fast on the first red unless --keep-going is passed.
# Designed to answer: "is the cluster currently shippable?"
#
# Usage:
#   scripts/validate-acceptance.sh                  # run all, fail-fast
#   scripts/validate-acceptance.sh --keep-going     # run all, report at end
#   scripts/validate-acceptance.sh --dcore          # also run dcore-specific tests
#
# Exit code: 0 = all green; non-zero = at least one suite failed.

set -uo pipefail

NS=${NS:-live-streaming}
KEEP_GOING=0
INCLUDE_DCORE=0
for a in "$@"; do
  case "$a" in
    --keep-going) KEEP_GOING=1 ;;
    --dcore) INCLUDE_DCORE=1 ;;
  esac
done

# ── colour helpers (mirror validate-cross-pod-watch.sh) ────────────────────
if [ -t 1 ]; then
  G='\033[32m'; R='\033[31m'; Y='\033[33m'; B='\033[36m'; D='\033[2m'; N='\033[0m'
else
  G= R= Y= B= D= N=
fi

# ── pre-flight ─────────────────────────────────────────────────────────────
printf "${B}== validate-acceptance.sh: cluster sanity check ==${N}\n"
printf "  namespace: %s\n" "$NS"
printf "  pods:\n"
kubectl -n "$NS" get pods -l app=sfu -o wide 2>&1 | head -5 | sed 's/^/    /'

if ! command -v kubectl >/dev/null 2>&1; then
  printf "${R}ERROR: kubectl not found${N}\n" >&2; exit 2
fi

# Health check upfront — if SFU isn't healthy, no point running deeper tests.
SFU0_IP=$(kubectl -n "$NS" get pod sfu-0 -o jsonpath='{.status.podIP}' 2>/dev/null || true)
if [ -z "$SFU0_IP" ]; then
  printf "${R}FAIL: sfu-0 pod not found — cluster not ready${N}\n" >&2
  exit 2
fi
WCLI=$(kubectl -n "$NS" get pod -l app=wcli -o jsonpath='{.items[0].metadata.name}' 2>/dev/null || true)
if [ -n "$WCLI" ]; then
  HEALTH=$(kubectl -n "$NS" exec "$WCLI" -- curl -sS --max-time 5 -o /dev/null -w "%{http_code}" "http://$SFU0_IP:3001/api/health" 2>/dev/null || echo "000")
  if [ "$HEALTH" != "200" ]; then
    printf "${R}FAIL: sfu-0 /api/health returned %s${N}\n" "$HEALTH" >&2
    exit 2
  fi
fi
printf "  ${G}pre-flight ok${N}\n\n"

# ── suite definitions ──────────────────────────────────────────────────────
# Each entry: <script> <human-name> [requires-dcore]
SUITES_CORE=(
  "validate-whip-whep.sh|WHIP/WHEP single-pod media path"
  "validate-cross-pod-watch.sh|cross-pod media (publisher A, viewers B)"
  "validate-stream-key-auth.sh|stream-key auth gating"
  "validate-channel-crud.sh|channel resource CRUD"
  "validate-chat.sh|IVS Chat WS"
  "validate-late-joiner.sh|stage WS late-joiner producer replay"
  "validate-jwt.sh|JWT minting + verification"
)

SUITES_DCORE=(
  "validate-dcore-mode.sh|distributed-core mode + cluster-wide /ws fanout"
)

# Some suites may not exist on every checkout; skip with note instead of fail.
declare -a PASS_LIST
declare -a FAIL_LIST
declare -a SKIP_LIST

run_suite() {
  local script="$1"
  local label="$2"
  local path="scripts/$script"

  if [ ! -x "$path" ]; then
    SKIP_LIST+=("$script ($label) — not present or not executable")
    printf "  ${Y}↷${N} skip %s — %s\n" "$script" "$label"
    return 0
  fi

  printf "\n${B}── %s — %s ──${N}\n" "$script" "$label"
  local start=$(date +%s)
  if bash "$path" >/tmp/acceptance-"$script".log 2>&1; then
    local dur=$(( $(date +%s) - start ))
    PASS_LIST+=("$script (${dur}s)")
    printf "  ${G}✓${N} %s (%ds)\n" "$script" "$dur"
    return 0
  else
    local dur=$(( $(date +%s) - start ))
    FAIL_LIST+=("$script (${dur}s) — see /tmp/acceptance-$script.log")
    printf "  ${R}✗${N} %s (%ds) — log: /tmp/acceptance-%s.log\n" "$script" "$dur" "$script"
    tail -20 /tmp/acceptance-"$script".log 2>/dev/null | sed 's/^/    /'
    if [ "$KEEP_GOING" -ne 1 ]; then
      return 1
    fi
    return 0
  fi
}

# ── run core suites ────────────────────────────────────────────────────────
ABORT=0
for entry in "${SUITES_CORE[@]}"; do
  IFS='|' read -r script label <<< "$entry"
  if ! run_suite "$script" "$label"; then
    ABORT=1
    break
  fi
done

# ── run dcore suites if requested ──────────────────────────────────────────
if [ "$ABORT" -eq 0 ] && [ "$INCLUDE_DCORE" -eq 1 ]; then
  for entry in "${SUITES_DCORE[@]}"; do
    IFS='|' read -r script label <<< "$entry"
    if ! run_suite "$script" "$label"; then
      ABORT=1
      break
    fi
  done
fi

# ── summary ────────────────────────────────────────────────────────────────
printf "\n${B}═══ acceptance summary ═══${N}\n"
printf "  ${G}passed${N}:  %d\n" "${#PASS_LIST[@]}"
printf "  ${R}failed${N}:  %d\n" "${#FAIL_LIST[@]}"
printf "  ${Y}skipped${N}: %d\n" "${#SKIP_LIST[@]}"

if [ "${#PASS_LIST[@]}" -gt 0 ]; then
  printf "\n  ${G}passing:${N}\n"
  printf "    ✓ %s\n" "${PASS_LIST[@]}"
fi
if [ "${#FAIL_LIST[@]}" -gt 0 ]; then
  printf "\n  ${R}failing:${N}\n"
  printf "    ✗ %s\n" "${FAIL_LIST[@]}"
fi
if [ "${#SKIP_LIST[@]}" -gt 0 ]; then
  printf "\n  ${Y}skipped:${N}\n"
  printf "    ↷ %s\n" "${SKIP_LIST[@]}"
fi

if [ "${#FAIL_LIST[@]}" -eq 0 ]; then
  printf "\n${G}✅ ACCEPTANCE: cluster is shippable${N}\n"
  exit 0
else
  printf "\n${R}✗ ACCEPTANCE: %d suite(s) failed — cluster is NOT shippable${N}\n" "${#FAIL_LIST[@]}"
  exit 1
fi
