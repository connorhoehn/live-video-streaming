#!/usr/bin/env bash
# Run validators serially (parallel storm overwhelms shared tester+kubectl-exec).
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
  echo
  echo "== $name =="
  "$DIR/$script" >"$LOG/$name.log" 2>&1
  local rc=$?
  echo $rc >"$LOG/$name.exit"
  if [ $rc -eq 0 ]; then echo "  ✅ PASS ($name)"; else echo "  ❌ FAIL ($name) exit=$rc — $LOG/$name.log"; fi
}

run fanout         validate-fanout.sh
run pion           validate-pion.sh
run dataplane      validate-dataplane.sh
run rtmp           validate-rtmp.sh
run hls            validate-hls.sh
run llhls          validate-llhls.sh
run abr            validate-abr.sh
run recording      validate-recording.sh
run full-lifecycle validate-full-lifecycle.sh
run chaos          validate-chaos.sh

# Optional: partition canary (requires kubectl + 3-pod cluster)
if command -v kubectl &>/dev/null && kubectl get pod -n live-streaming sfu-0 sfu-1 sfu-2 &>/dev/null; then
  run partition      validate-partition.sh
else
  echo "SKIP   partition (kubectl or 3-pod cluster not available)"
fi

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
