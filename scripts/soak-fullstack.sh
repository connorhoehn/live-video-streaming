#!/usr/bin/env bash
# soak-fullstack.sh — endless front-of-user simulation (task I5).
#
# Wraps scripts/validate-full-lifecycle.sh in a loop with cycle accounting,
# pass/fail stats, and a structured cycle log so failures are diagnosable
# from the log alone. Per-cycle the validator drives the full
# WHIP → mesh → recording → WHEP → cleanup loop.
#
# Run continuously while migrating to catch slow-burn regressions that
# unit tests miss: publisher restart races, viewer churn leaks,
# recording-pipeline regressions, thumbnail-pipeline regressions, S3
# finalize bugs, mediasoup worker memory creep.
#
# Usage:
#   scripts/soak-fullstack.sh                          # infinite, break-on-fail
#   MAX_CYCLES=20 scripts/soak-fullstack.sh            # bounded
#   STOP_ON_FAIL=0 scripts/soak-fullstack.sh           # accumulate stats, don't break
#   CYCLE_DELAY_SEC=10 scripts/soak-fullstack.sh       # slower cadence
#   PUBLISH_SECS=10 WHEP_SECS=5 scripts/soak-fullstack.sh  # faster cycles
#
# Env (all optional):
#   MAX_CYCLES=0              # 0 = infinite
#   STOP_ON_FAIL=1            # 1 = exit on first fail; 0 = keep going
#   CYCLE_DELAY_SEC=2         # delay between cycles
#   STATS_INTERVAL=10         # print rolling stats every N cycles
#   PUBLISH_SECS=20           # forwarded to validate-full-lifecycle.sh
#   WHEP_SECS=15              # forwarded to validate-full-lifecycle.sh
#   DOCTOR=skip               # skip preflight on cycle >1 (default: keep)
#   LOG_DIR=/tmp/soak-logs    # per-cycle logs land here
#
# Output:
#   - stdout: cycle banners + rolling summary
#   - $LOG_DIR/cycle-NNNN.log: full validator output per cycle
#   - $LOG_DIR/summary.tsv: cycle, outcome, duration_sec, fail_step
#
# Exit codes:
#   0   STOP_ON_FAIL=0 and reached MAX_CYCLES, OR STOP_ON_FAIL=1 and no failure
#   1   STOP_ON_FAIL=1 and a cycle failed (exits at first fail)
#   2   preflight tooling missing

set -uo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
LIFECYCLE="$SCRIPT_DIR/validate-full-lifecycle.sh"

MAX_CYCLES=${MAX_CYCLES:-0}
STOP_ON_FAIL=${STOP_ON_FAIL:-1}
CYCLE_DELAY_SEC=${CYCLE_DELAY_SEC:-2}
STATS_INTERVAL=${STATS_INTERVAL:-10}
LOG_DIR=${LOG_DIR:-/tmp/soak-logs}

export PUBLISH_SECS=${PUBLISH_SECS:-20}
export WHEP_SECS=${WHEP_SECS:-15}
# Doctor.sh preflight is cheap (~3s) but we skip after cycle 1 by default to
# keep iteration tight. Override DOCTOR=keep to run it every cycle.
DOCTOR_MODE=${DOCTOR:-skip-after-first}

if [ -t 1 ]; then
  G='\033[32m'; R='\033[31m'; Y='\033[33m'; B='\033[36m'; D='\033[2m'; N='\033[0m'
else
  G= R= Y= B= D= N=
fi

# Preflight: tooling + lifecycle script.
if [ ! -x "$LIFECYCLE" ]; then
  printf "${R}ERROR${N}: %s not found or not executable.\n" "$LIFECYCLE" >&2
  exit 2
fi
if ! command -v kubectl >/dev/null 2>&1; then
  printf "${R}ERROR${N}: kubectl not in PATH.\n" >&2
  exit 2
fi

mkdir -p "$LOG_DIR"
SUMMARY="$LOG_DIR/summary.tsv"
# Truncate-or-create with header so each run starts clean. If you want
# append-across-runs, mv summary.tsv before re-running.
printf "cycle\toutcome\tduration_sec\tfail_step\n" > "$SUMMARY"

CYCLE=0
PASSES=0
FAILS=0
START_TS=$(date +%s)
# Set explicitly before `exit N` anywhere in the script. The EXIT trap reads
# this rather than $? — using $? is unreliable across the trap boundary in
# some bash builds (the awk subshell inside the summary printer can clobber
# it). Default 0 = success; set to 1 on the STOP_ON_FAIL path.
EXIT_CODE=0

# Trap so Ctrl-C still emits a summary. INT/TERM go through here too.
on_exit() {
  local elapsed=$(( $(date +%s) - START_TS ))
  printf "\n${B}== soak summary ==${N}\n"
  printf "  cycles  : %d\n" "$CYCLE"
  printf "  passed  : ${G}%d${N}\n" "$PASSES"
  printf "  failed  : ${R}%d${N}\n" "$FAILS"
  if [ "$CYCLE" -gt 0 ]; then
    local pct
    pct=$(awk -v p="$PASSES" -v c="$CYCLE" 'BEGIN{printf "%.1f", (p*100.0)/c}')
    printf "  pass%%   : %s%%\n" "$pct"
  fi
  printf "  elapsed : %ds\n" "$elapsed"
  printf "  log dir : %s\n" "$LOG_DIR"
  exit "$EXIT_CODE"
}
trap on_exit EXIT INT TERM

print_stats() {
  local elapsed=$(( $(date +%s) - START_TS ))
  local pct="n/a"
  if [ "$CYCLE" -gt 0 ]; then
    pct=$(awk -v p="$PASSES" -v c="$CYCLE" 'BEGIN{printf "%.1f%%", (p*100.0)/c}')
  fi
  printf "  ${D}rolling: %d/%d passed (%s) over %ds${N}\n" "$PASSES" "$CYCLE" "$pct" "$elapsed"
}

extract_fail_step() {
  # Find the first "  ✗ <text>" line in the log. validate-full-lifecycle.sh
  # uses '✗' for fails (see its `bad()` function), so we look for that.
  # Strip the unicode marker and any leading whitespace.
  local log="$1"
  grep -m1 -E '✗' "$log" 2>/dev/null \
    | sed -E 's/^[[:space:]]*✗[[:space:]]*//' \
    | head -c 120 \
    || echo "unknown"
}

# ── main loop ────────────────────────────────────────────────────────────────
printf "${B}== soak: validate-full-lifecycle.sh in a loop ==${N}\n"
printf "  log dir : %s\n" "$LOG_DIR"
printf "  budget  : %s cycles\n" "${MAX_CYCLES:-infinite}"
printf "  stop-on-fail: %s\n" "$STOP_ON_FAIL"
printf "\n"

while :; do
  CYCLE=$((CYCLE + 1))
  CYCLE_LOG=$(printf "%s/cycle-%04d.log" "$LOG_DIR" "$CYCLE")
  CYCLE_START=$(date +%s)

  printf "${B}── cycle %04d ──${N} %s\n" "$CYCLE" "$(date '+%H:%M:%S')"

  # Doctor preflight cadence.
  if [ "$DOCTOR_MODE" = "skip-after-first" ] && [ "$CYCLE" -gt 1 ]; then
    export DOCTOR=skip
  elif [ "$DOCTOR_MODE" = "skip" ]; then
    export DOCTOR=skip
  fi

  if "$LIFECYCLE" >"$CYCLE_LOG" 2>&1; then
    PASSES=$((PASSES + 1))
    DURATION=$(( $(date +%s) - CYCLE_START ))
    printf "  ${G}✓${N} cycle %04d OK (%ds)\n" "$CYCLE" "$DURATION"
    printf "%d\tpass\t%d\t-\n" "$CYCLE" "$DURATION" >> "$SUMMARY"
  else
    FAILS=$((FAILS + 1))
    DURATION=$(( $(date +%s) - CYCLE_START ))
    FAIL_STEP=$(extract_fail_step "$CYCLE_LOG")
    printf "  ${R}✗${N} cycle %04d FAIL (%ds) — %s\n" "$CYCLE" "$DURATION" "$FAIL_STEP"
    printf "%d\tfail\t%d\t%s\n" "$CYCLE" "$DURATION" "$FAIL_STEP" >> "$SUMMARY"
    printf "    log: %s\n" "$CYCLE_LOG"
    # Show the last 30 lines so the operator doesn't have to switch terminals.
    printf "    ${D}--- tail of cycle log ---${N}\n"
    tail -30 "$CYCLE_LOG" 2>/dev/null | sed 's/^/    /'
    if [ "$STOP_ON_FAIL" -eq 1 ]; then
      printf "  ${R}STOP_ON_FAIL=1 — exiting.${N}\n"
      EXIT_CODE=1
      exit 1
    fi
  fi

  # Rolling stats every STATS_INTERVAL cycles.
  if [ "$STATS_INTERVAL" -gt 0 ] && [ $((CYCLE % STATS_INTERVAL)) -eq 0 ]; then
    print_stats
  fi

  # Cycle-budget check.
  if [ "$MAX_CYCLES" -gt 0 ] && [ "$CYCLE" -ge "$MAX_CYCLES" ]; then
    printf "${B}reached MAX_CYCLES=%d${N}\n" "$MAX_CYCLES"
    break
  fi

  if [ "$CYCLE_DELAY_SEC" -gt 0 ]; then
    sleep "$CYCLE_DELAY_SEC"
  fi
done

# Normal exit path — let the trap print the summary.
if [ "$FAILS" -gt 0 ] && [ "$STOP_ON_FAIL" -eq 0 ]; then
  exit 0  # stats accumulated; report-mode success
fi
exit 0
