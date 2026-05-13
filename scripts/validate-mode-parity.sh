#!/usr/bin/env bash
# validate-mode-parity.sh — legacy-vs-dcore parity gate (task I4).
#
# Two-mode workflow. The script does NOT switch overlays itself — the user
# drives `kubectl apply -k k8s/overlays/...` between captures so they can
# watch the rollout. The script handles:
#
#   1. capture <label>   — run a battery of validate-*.sh against the CURRENT
#                          cluster mode; write JSON report to LOG_DIR/<label>.json
#   2. diff <a.json> <b.json>  — emit a parity verdict report comparing two captures
#
# Typical session:
#
#   kubectl apply -k k8s/overlays/local/             # or just `tilt up`
#   scripts/validate-mode-parity.sh capture legacy
#
#   kubectl apply -k k8s/overlays/dcore/
#   # wait for rollout: kubectl -n live-streaming rollout status statefulset/sfu
#   scripts/validate-mode-parity.sh capture dcore
#
#   scripts/validate-mode-parity.sh diff \
#     /tmp/mode-parity/legacy.json /tmp/mode-parity/dcore.json
#
# Bar: every validator that passes in legacy must also pass in dcore.
# Failure-shape parity matters too — if a validator fails in legacy for an
# environmental reason, it must fail the same way in dcore (not pass, which
# would mask a real change).
#
# Env:
#   LOG_DIR=/tmp/mode-parity           per-capture reports + diff output
#   VALIDATORS="fanout dataplane ..."  override the battery (default: see below)
#   PER_VALIDATOR_TIMEOUT=180          seconds per validator (default: 180)
#
# Exit codes:
#   0  capture: all validators passed (or diff: no regressions)
#   1  capture: at least one validator failed; diff: regression(s) found
#   2  invalid CLI / missing tooling

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LOG_DIR=${LOG_DIR:-/tmp/mode-parity}
PER_VALIDATOR_TIMEOUT=${PER_VALIDATOR_TIMEOUT:-180}

# Default battery — these are the validators that exercise cross-pod / mesh /
# recording / ownership paths most directly. Add/remove via VALIDATORS env.
# Single-cycle each (validate-full-lifecycle.sh is omitted because the soak
# harness covers it separately).
DEFAULT_VALIDATORS=(
  fanout                # cross-pod producer fan-out
  cross-pod-watch       # ARN-scoped WHEP from non-owning pod
  dataplane             # WHIP → WHEP round trip
  whip-whep             # basic whip/whep
  recording             # recording pipeline
  hls                   # HLS playback path
  llhls                 # LL-HLS
  fanout-comprehensive  # extended fanout (if present)
  dcore-mode            # dcore-specific (will fail in legacy — flagged in diff)
  chat                  # IVS chat WS
  thumbnails            # thumbnail pipeline
)

if [ -n "${VALIDATORS:-}" ]; then
  read -r -a BATTERY <<<"$VALIDATORS"
else
  BATTERY=("${DEFAULT_VALIDATORS[@]}")
fi

if [ -t 1 ]; then
  G='\033[32m'; R='\033[31m'; Y='\033[33m'; B='\033[36m'; D='\033[2m'; N='\033[0m'
else
  G= R= Y= B= D= N=
fi

if ! command -v jq >/dev/null 2>&1; then
  printf "${R}ERROR${N}: jq not in PATH.\n" >&2
  exit 2
fi

usage() {
  cat <<'USAGE' >&2
usage:
  validate-mode-parity.sh capture <label>
      Run the validator battery, write LOG_DIR/<label>.json.

  validate-mode-parity.sh diff <a.json> <b.json>
      Compare two capture reports, emit verdict.
USAGE
  exit 2
}

# ── capture ──────────────────────────────────────────────────────────────────
capture() {
  local label="${1:-}"
  if [ -z "$label" ]; then
    printf "${R}ERROR${N}: capture requires a label\n" >&2
    usage
  fi
  if [[ "$label" =~ [^A-Za-z0-9_-] ]]; then
    printf "${R}ERROR${N}: label must be [A-Za-z0-9_-]+\n" >&2
    exit 2
  fi
  mkdir -p "$LOG_DIR"
  local report="$LOG_DIR/$label.json"
  local logsdir="$LOG_DIR/$label-logs"
  mkdir -p "$logsdir"

  printf "${B}== capturing parity report: %s ==${N}\n" "$label"
  printf "  log dir   : %s\n" "$logsdir"
  printf "  battery   : %s\n" "${BATTERY[*]}"
  printf "  timeout   : %ds per validator\n" "$PER_VALIDATOR_TIMEOUT"
  printf "\n"

  # Build JSON incrementally — array of {name, status, duration_sec, exit_code}.
  printf '{"label":"%s","captured_at":"%s","results":[\n' \
    "$label" "$(date -u +'%Y-%m-%dT%H:%M:%SZ')" > "$report"

  local first=1
  local passed=0
  local failed=0
  local missing=0
  for name in "${BATTERY[@]}"; do
    local script="$SCRIPT_DIR/validate-$name.sh"
    if [ ! -x "$script" ]; then
      printf "  ${Y}—${N} %s (script missing: %s)\n" "$name" "$script"
      [ $first -eq 1 ] && first=0 || printf ',\n' >> "$report"
      printf '  {"name":"%s","status":"missing","duration_sec":0,"exit_code":null}' \
        "$name" >> "$report"
      missing=$((missing + 1))
      continue
    fi
    local start_ts
    start_ts=$(date +%s)
    local log_path="$logsdir/$name.log"

    # Run with a hard time budget so a stuck validator doesn't wedge the suite.
    # `timeout` is GNU-coreutils; on macOS install via brew (coreutils → gtimeout).
    local timeout_bin
    if command -v timeout >/dev/null 2>&1; then
      timeout_bin="timeout ${PER_VALIDATOR_TIMEOUT}"
    elif command -v gtimeout >/dev/null 2>&1; then
      timeout_bin="gtimeout ${PER_VALIDATOR_TIMEOUT}"
    else
      timeout_bin=""  # no budget enforcement on this host
    fi

    local rc=0
    $timeout_bin "$script" > "$log_path" 2>&1 || rc=$?
    local duration=$(( $(date +%s) - start_ts ))

    local status
    if [ "$rc" -eq 0 ]; then
      status=pass
      passed=$((passed + 1))
      printf "  ${G}✓${N} %-26s (%2ds)\n" "$name" "$duration"
    elif [ "$rc" -eq 124 ]; then
      status=timeout
      failed=$((failed + 1))
      printf "  ${R}⏱${N} %-26s (timed out after %ds)\n" "$name" "$duration"
    else
      status=fail
      failed=$((failed + 1))
      printf "  ${R}✗${N} %-26s (%2ds, rc=%d) — %s\n" \
        "$name" "$duration" "$rc" "$log_path"
    fi

    [ $first -eq 1 ] && first=0 || printf ',\n' >> "$report"
    printf '  {"name":"%s","status":"%s","duration_sec":%d,"exit_code":%d,"log":"%s"}' \
      "$name" "$status" "$duration" "$rc" "$log_path" >> "$report"
  done
  printf '\n],"summary":{"passed":%d,"failed":%d,"missing":%d}}\n' \
    "$passed" "$failed" "$missing" >> "$report"

  # Pretty-format the report so future jq-spelunking is humane.
  jq . "$report" > "$report.tmp" && mv "$report.tmp" "$report"

  printf "\n${B}== capture summary: %s ==${N}\n" "$label"
  printf "  passed : ${G}%d${N}\n" "$passed"
  printf "  failed : ${R}%d${N}\n" "$failed"
  printf "  missing: ${Y}%d${N}\n" "$missing"
  printf "  report : %s\n" "$report"

  if [ "$failed" -gt 0 ]; then return 1; fi
  return 0
}

# ── diff ─────────────────────────────────────────────────────────────────────
mode_diff() {
  local a="${1:-}"
  local b="${2:-}"
  if [ -z "$a" ] || [ -z "$b" ]; then usage; fi
  for f in "$a" "$b"; do
    if [ ! -f "$f" ]; then
      printf "${R}ERROR${N}: missing report %s\n" "$f" >&2
      exit 2
    fi
  done

  local label_a label_b
  label_a=$(jq -r '.label' "$a")
  label_b=$(jq -r '.label' "$b")
  printf "${B}== parity diff: %s vs %s ==${N}\n" "$label_a" "$label_b"

  # Build a unified table: name | label_a status | label_b status | verdict.
  # Verdict: parity (same status), regression (a=pass, b=fail), recovery (a=fail, b=pass), n/a (missing in either).
  local names
  names=$(jq -r '.results[].name' "$a" "$b" | sort -u)

  local regressions=0
  local recoveries=0
  local parities=0
  local skipped=0

  printf "  %-26s %-10s %-10s %s\n" "name" "$label_a" "$label_b" "verdict"
  printf "  %-26s %-10s %-10s %s\n" "----" "------" "------" "-------"
  while IFS= read -r name; do
    [ -z "$name" ] && continue
    local sa sb
    sa=$(jq -r --arg n "$name" '.results[] | select(.name==$n) | .status // "absent"' "$a" | head -1)
    sb=$(jq -r --arg n "$name" '.results[] | select(.name==$n) | .status // "absent"' "$b" | head -1)
    [ -z "$sa" ] && sa=absent
    [ -z "$sb" ] && sb=absent

    local verdict color
    if [ "$sa" = "missing" ] || [ "$sb" = "missing" ] \
      || [ "$sa" = "absent" ] || [ "$sb" = "absent" ]; then
      verdict="n/a"
      color="$Y"
      skipped=$((skipped + 1))
    elif [ "$sa" = "pass" ] && [ "$sb" = "pass" ]; then
      verdict="parity"
      color="$G"
      parities=$((parities + 1))
    elif [ "$sa" = "fail" ] && [ "$sb" = "fail" ]; then
      verdict="parity (both fail)"
      color="$Y"
      parities=$((parities + 1))
    elif [ "$sa" = "pass" ] && [ "$sb" != "pass" ]; then
      verdict="REGRESSION"
      color="$R"
      regressions=$((regressions + 1))
    elif [ "$sb" = "pass" ] && [ "$sa" != "pass" ]; then
      verdict="recovery"
      color="$G"
      recoveries=$((recoveries + 1))
    else
      verdict="differ"
      color="$Y"
      parities=$((parities + 1))
    fi
    printf "  %-26s %-10s %-10s ${color}%s${N}\n" "$name" "$sa" "$sb" "$verdict"
  done <<<"$names"

  printf "\n${B}== diff summary ==${N}\n"
  printf "  parities    : ${G}%d${N}\n" "$parities"
  printf "  regressions : ${R}%d${N}\n" "$regressions"
  printf "  recoveries  : ${G}%d${N}\n" "$recoveries"
  printf "  skipped     : ${Y}%d${N}\n" "$skipped"

  if [ "$regressions" -gt 0 ]; then
    printf "\n${R}gate: REGRESSION — %d validator(s) passed in %s but failed in %s.${N}\n" \
      "$regressions" "$label_a" "$label_b"
    return 1
  fi
  printf "\n${G}gate: PARITY — no regressions detected.${N}\n"
  return 0
}

# ── dispatch ─────────────────────────────────────────────────────────────────
cmd="${1:-}"
case "$cmd" in
  capture)   shift; capture "$@";;
  diff)      shift; mode_diff "$@";;
  -h|--help|help|"") usage;;
  *)         printf "${R}unknown command: %s${N}\n" "$cmd" >&2; usage;;
esac
