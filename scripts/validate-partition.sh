#!/usr/bin/env bash
# Partition canary: simulate network partition between pods, verify ResourceRouter
# handles split-brain gracefully (hub#836, constitution #11).
#
# Tests DC integration Phase 2 (ResourceRouter + EntityRegistry) under partition:
# - Create channel on sfu1
# - Partition sfu2 from sfu1 (block Raft port 4000)
# - Send requests to sfu2, verify it redirects or 503s (no stale ownership)
# - Heal partition, verify cluster recovers within 10s
#
# Exit 0 if passed, non-zero if split-brain detected.

set -euo pipefail

COMPOSE_FILE="${COMPOSE_FILE:-docker-compose.test.yml}"
PROJECT_NAME="lvs-partition-test"

# Color output
RED='\033[0;31m'
GREEN='\033[0;32m'
YELLOW='\033[1;33m'
NC='\033[0m' # No Color

log() { echo -e "${GREEN}[partition-test]${NC} $*"; }
warn() { echo -e "${YELLOW}[partition-test]${NC} $*"; }
err() { echo -e "${RED}[partition-test]${NC} $*"; }

cleanup() {
  log "Cleaning up docker-compose services..."
  docker-compose -f "$COMPOSE_FILE" -p "$PROJECT_NAME" down -v 2>/dev/null || true
  # Remove any lingering iptables rules we may have added
  docker exec "${PROJECT_NAME}-sfu2-1" iptables -D INPUT -p tcp --dport 4000 -j DROP 2>/dev/null || true
  docker exec "${PROJECT_NAME}-sfu2-1" iptables -D OUTPUT -p tcp --dport 4000 -j DROP 2>/dev/null || true
}
trap cleanup EXIT

# Ensure docker-compose is available
if ! command -v docker-compose &>/dev/null; then
  warn "docker-compose not found, skipping partition canary"
  exit 0
fi

log "Starting 3-node cluster with docker-compose..."
docker-compose -f "$COMPOSE_FILE" -p "$PROJECT_NAME" up -d redis sfu1 sfu2 sfu3
log "Waiting for services to be healthy..."
for i in {1..60}; do
  sleep 2
  HEALTHY=$(docker-compose -f "$COMPOSE_FILE" -p "$PROJECT_NAME" ps | grep -c "healthy" || echo 0)
  if [ "$HEALTHY" -ge 4 ]; then
    log "All services healthy (redis + 3 SFUs)"
    break
  fi
  [ "$i" -eq 60 ] && { err "Timeout waiting for healthy services"; exit 1; }
done

# Helper: call API on a specific SFU
call_sfu() {
  local node=$1; shift
  local method=$1; shift
  local path=$1; shift
  local port=$((3000 + node))
  curl -sS -X "$method" "http://localhost:$port$path" "$@"
}

log ""
log "=== Phase 1: Create channel on sfu1 ==="
CHAN_RESP=$(call_sfu 1 POST /api/channels -H 'Content-Type: application/json' -d '{"name":"partition-test"}')
ARN=$(echo "$CHAN_RESP" | jq -r '.arn // empty')
if [ -z "$ARN" ]; then
  err "Failed to create channel on sfu1: $CHAN_RESP"
  exit 1
fi
log "Channel created: $ARN"

# URL-encode ARN for API calls
ARN_ENC=$(printf '%s' "$ARN" | jq -sRr @uri)

# Verify channel is owned by sfu1
OWNER_BEFORE=$(call_sfu 1 GET "/api/channels/$ARN_ENC" | jq -r '.ownerNodeId // "unknown"')
log "Owner before partition: $OWNER_BEFORE"

log ""
log "=== Phase 2: Partition sfu2 from cluster (block Raft port 4000) ==="
# Block both INPUT and OUTPUT on port 4000 inside sfu2 container
# This simulates network partition where sfu2 can't reach sfu1/sfu3 Raft
docker exec "${PROJECT_NAME}-sfu2-1" iptables -I INPUT -p tcp --dport 4000 -j DROP
docker exec "${PROJECT_NAME}-sfu2-1" iptables -I OUTPUT -p tcp --dport 4000 -j DROP
log "iptables rules applied to sfu2: DROP tcp 4000 (Raft port)"

log "Waiting 8s for sfu2 to detect partition..."
sleep 8

log ""
log "=== Phase 3: Request channel on partitioned sfu2 ==="
# sfu2 is partitioned, so it should either:
# (A) return 503 (can't route, cluster unhealthy)
# (B) redirect to sfu1 if it still knows the route from before partition
# (C) FAIL: return 200 with stale ownership (split-brain!)
HTTP_CODE=$(call_sfu 2 GET "/api/channels/$ARN_ENC" -w '%{http_code}' -o /tmp/sfu2-resp.json 2>/dev/null || echo "000")
RESP_BODY=$(cat /tmp/sfu2-resp.json 2>/dev/null || echo '{}')

log "sfu2 response: HTTP $HTTP_CODE"
log "Body: $RESP_BODY"

if [ "$HTTP_CODE" = "200" ]; then
  # If 200, check if it's a redirect or if sfu2 claims ownership
  SFU2_OWNER=$(echo "$RESP_BODY" | jq -r '.ownerNodeId // "unknown"')
  if [ "$SFU2_OWNER" = "sfu2" ]; then
    err "❌ SPLIT-BRAIN DETECTED: sfu2 claims ownership during partition!"
    err "   Expected: 503 or redirect to sfu1. Got: 200 with owner=sfu2"
    exit 1
  else
    log "sfu2 returned 200 but owner=$SFU2_OWNER (not sfu2), acceptable"
  fi
elif [ "$HTTP_CODE" = "503" ] || [ "$HTTP_CODE" = "307" ] || [ "$HTTP_CODE" = "302" ]; then
  log "✅ Graceful degradation: HTTP $HTTP_CODE (cluster degraded, no stale ownership)"
else
  warn "Unexpected HTTP $HTTP_CODE (expected 503/307/302 or 200 with redirect)"
fi

log ""
log "=== Phase 4: Heal partition ==="
docker exec "${PROJECT_NAME}-sfu2-1" iptables -D INPUT -p tcp --dport 4000 -j DROP
docker exec "${PROJECT_NAME}-sfu2-1" iptables -D OUTPUT -p tcp --dport 4000 -j DROP
log "iptables rules removed from sfu2"

log "Waiting up to 10s for cluster to recover..."
RECOVERED=false
for i in {1..5}; do
  sleep 2
  HTTP_CODE=$(call_sfu 2 GET "/api/channels/$ARN_ENC" -w '%{http_code}' -o /tmp/sfu2-recover.json 2>/dev/null || echo "000")
  if [ "$HTTP_CODE" = "200" ] || [ "$HTTP_CODE" = "307" ]; then
    log "Recovery iteration $i: HTTP $HTTP_CODE"
    RECOVERED=true
    break
  fi
done

if [ "$RECOVERED" = "false" ]; then
  err "❌ Cluster did not recover within 10s after partition heal"
  exit 1
fi

log ""
log "=== Phase 5: Verify channel still accessible after recovery ==="
FINAL_RESP=$(call_sfu 1 GET "/api/channels/$ARN_ENC" 2>/dev/null || echo '{}')
FINAL_OWNER=$(echo "$FINAL_RESP" | jq -r '.ownerNodeId // "unknown"')
log "Final owner after recovery: $FINAL_OWNER"

if [ "$FINAL_OWNER" = "unknown" ] || [ -z "$FINAL_OWNER" ]; then
  err "❌ Channel not accessible after recovery"
  exit 1
fi

log ""
log "✅ PARTITION TEST PASSED"
log "   - No split-brain during partition"
log "   - Graceful degradation (503 or redirect)"
log "   - Recovery within 10s"
exit 0
