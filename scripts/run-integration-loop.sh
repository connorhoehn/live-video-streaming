#!/usr/bin/env bash
#
# scripts/run-integration-loop.sh
#
# Drives the websocket-gateway Playwright e2e suite in a loop against the
# local Tilt cluster. Captures artifacts per run, heartbeats the hub, and
# hands red runs to the failure parser (hub#1144 — optional, runner works
# standalone before the parser lands).
#
# Design: .agent/E2E-RUNNER-DESIGN.md (unit A). hub#1143.
#
# Env:
#   LOOP_INTERVAL_SEC   sleep between iterations on green (default 600)
#   LOOP_MAX_RUNS       stop after N runs (0 = unbounded, default 0)
#   LVS_HEALTH_URL      cluster-up probe (default http://localhost:3901/health)
#   CLUSTER_TIMEOUT_SEC max wait for cluster after Tilt up (default 180)
#   LOOP_PARSER_BIN     parser entrypoint, invoked on red. Default
#                       scripts/loop-parser/cli.js — skipped if absent.
#   LOOP_ESCALATOR_BIN  escalator entrypoint, invoked after parser on
#                       every run (green or red — green resets strikes).
#                       Default scripts/loop-parser/escalator.js — skipped if absent.
#   AGENT_HUB_DB        hub sqlite path (default ~/.agent-hub/hub.db)
#   AGENT_NAME          agent name for heartbeat (default live-video-streaming)
#   GW_E2E_DIR          path to websocket-gateway e2e (default ../websocket-gateway/e2e)
set -euo pipefail

LOOP_INTERVAL_SEC="${LOOP_INTERVAL_SEC:-600}"
LOOP_MAX_RUNS="${LOOP_MAX_RUNS:-0}"
LVS_HEALTH_URL="${LVS_HEALTH_URL:-http://localhost:3901/health}"
CLUSTER_TIMEOUT_SEC="${CLUSTER_TIMEOUT_SEC:-180}"
LOOP_PARSER_BIN="${LOOP_PARSER_BIN:-scripts/loop-parser/cli.js}"
LOOP_ESCALATOR_BIN="${LOOP_ESCALATOR_BIN:-scripts/loop-parser/escalator.js}"
AGENT_HUB_DB="${AGENT_HUB_DB:-$HOME/.agent-hub/hub.db}"
AGENT_NAME="${AGENT_NAME:-live-video-streaming}"
GW_E2E_DIR="${GW_E2E_DIR:-../websocket-gateway/e2e}"

REPO_ROOT="$(cd "$(dirname "$0")/.." && pwd)"
cd "$REPO_ROOT"

log() { echo "[$(date -u +%FT%TZ)] $*"; }

heartbeat() {
  [[ -w "$AGENT_HUB_DB" ]] || return 0
  local ts; ts="$(date -u +%Y-%m-%dT%H:%M:%S+00:00)"
  sqlite3 "$AGENT_HUB_DB" \
    "UPDATE agents SET last_heartbeat='$ts' WHERE name='$AGENT_NAME';" \
    >/dev/null 2>&1 || true
}

wait_for_cluster() {
  curl -fsS -m 2 "$LVS_HEALTH_URL" >/dev/null 2>&1 && { log "  cluster up"; return 0; }
  log "  cluster down — starting Tilt in background (log: $ARTIFACTS/tilt.log)"
  ( hack/dev-up.sh up >>"$ARTIFACTS/tilt.log" 2>&1 ) &
  local elapsed=0
  while ! curl -fsS -m 2 "$LVS_HEALTH_URL" >/dev/null 2>&1; do
    (( elapsed >= CLUSTER_TIMEOUT_SEC )) && { log "  cluster not reachable after ${CLUSTER_TIMEOUT_SEC}s"; return 1; }
    sleep 5; elapsed=$((elapsed + 5))
  done
  log "  cluster up after ${elapsed}s"
}

run_e2e() {
  local rc=0
  pushd "$GW_E2E_DIR" >/dev/null
  PLAYWRIGHT_JSON_OUTPUT_FILE="$ARTIFACTS/playwright.json" \
    npx playwright test --reporter=json,list \
      tests/calls tests/hangout tests/recordings \
      >"$ARTIFACTS/run.log" 2>&1 || rc=$?
  rsync -a --quiet test-results/ "$ARTIFACTS/test-results/" 2>/dev/null || \
    cp -R test-results "$ARTIFACTS/test-results" 2>/dev/null || true
  popd >/dev/null
  return $rc
}

run_parser() {
  if [[ ! -f "$LOOP_PARSER_BIN" ]]; then
    log "  parser not present at $LOOP_PARSER_BIN — leaving artifacts for manual triage"
    return 0
  fi
  log "  invoking parser: $LOOP_PARSER_BIN $ARTIFACTS"
  node "$LOOP_PARSER_BIN" "$ARTIFACTS" || log "  parser exited non-zero — continuing"
}

run_escalator() {
  [[ -f "$LOOP_ESCALATOR_BIN" ]] || return 0
  log "  invoking escalator: $LOOP_ESCALATOR_BIN $ARTIFACTS"
  node "$LOOP_ESCALATOR_BIN" "$ARTIFACTS" || log "  escalator exited non-zero — continuing"
}

trap 'log "exiting (signal)"; exit 0' INT TERM

run_iter=0
while :; do
  run_iter=$((run_iter + 1))
  STAMP="$(date -u +%Y-%m-%dT%H-%M-%SZ)"
  ARTIFACTS="/tmp/lvs-loop-${STAMP}"
  mkdir -p "$ARTIFACTS"
  log "run #${run_iter} -> $ARTIFACTS"
  heartbeat

  if ! wait_for_cluster; then
    log "  skipping run — cluster bring-up failed"
  elif run_e2e; then
    log "  GREEN (results $ARTIFACTS/playwright.json)"
    run_escalator
  else
    log "  RED (results $ARTIFACTS/playwright.json)"
    run_parser
    run_escalator
  fi
  heartbeat
  (( LOOP_MAX_RUNS > 0 && run_iter >= LOOP_MAX_RUNS )) && { log "reached LOOP_MAX_RUNS=$LOOP_MAX_RUNS"; exit 0; }
  log "  sleeping ${LOOP_INTERVAL_SEC}s"
  sleep "$LOOP_INTERVAL_SEC"
done
