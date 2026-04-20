#!/usr/bin/env bash
# Run every validator in parallel and aggregate pass/fail.
set -uo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
LOG=/tmp/validate-all-$$
mkdir -p "$LOG"

run() {
  local name=$1 script=$2
  if [ ! -x "$DIR/$script" ]; then
    echo "SKIP   $name (no $script)"
    return
  fi
  ( "$DIR/$script" >"$LOG/$name.log" 2>&1 ; echo $? >"$LOG/$name.exit" ) &
}

echo "== Launching validators in parallel =="
run pion           validate-pion.sh
run rtmp           validate-rtmp.sh
run hls            validate-hls.sh
run llhls          validate-llhls.sh
run abr            validate-abr.sh
run recording      validate-recording.sh
run dataplane      validate-dataplane.sh
run fanout         validate-fanout.sh
run chaos          validate-chaos.sh
wait

echo
echo "== Results =="
PASS=0; FAIL=0; SKIP=0; TOTAL=0
for f in "$LOG"/*.exit; do
  TOTAL=$((TOTAL+1))
  name=$(basename "$f" .exit)
  rc=$(cat "$f")
  if [ "$rc" = "0" ]; then
    echo "  ✅ $name"
    PASS=$((PASS+1))
  else
    echo "  ❌ $name (exit=$rc) — see $LOG/$name.log"
    FAIL=$((FAIL+1))
  fi
done

echo
echo "== Summary: $PASS pass / $FAIL fail / $TOTAL total =="
echo "logs in: $LOG"
[ "$FAIL" -eq 0 ]
