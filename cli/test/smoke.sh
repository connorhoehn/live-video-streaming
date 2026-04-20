#!/usr/bin/env bash
# Smoke test for the local-ivs CLI. Assumes a local cluster is running and that
# the `local-ivs` and `local-ivs-realtime` binaries are on PATH (e.g. via
# `npm link` or a global install of @local-ivs/cli).
#
# Usage:
#   ./cli/test/smoke.sh
#
# Override the endpoint/bearer with the standard env vars:
#   LOCAL_IVS_ENDPOINT=http://localhost:3001 LOCAL_IVS_BEARER=... ./cli/test/smoke.sh
#
# This script intentionally does NOT execute as part of the build — it is
# intended for an operator to run against a live cluster.

set -euo pipefail

NAME="smoke-$(date +%s)"

echo ">> creating channel $NAME"
ARN=$(local-ivs create-channel --name "$NAME" | jq -r '.channel.arn')
echo "   got arn: $ARN"

echo ">> get-channel"
local-ivs get-channel --arn "$ARN" | jq '.channel | {arn, name, type, latencyMode}'

echo ">> list-channels --filter-by-name $NAME"
local-ivs list-channels --filter-by-name "$NAME" | jq '.channels | length'

echo ">> delete-channel"
local-ivs delete-channel --arn "$ARN"

# Stage round-trip
echo ">> creating stage $NAME"
STAGE_ARN=$(local-ivs-realtime create-stage --name "$NAME" | jq -r '.stage.arn')
echo "   got arn: $STAGE_ARN"

echo ">> create-participant-token"
local-ivs-realtime create-participant-token \
    --stage-arn "$STAGE_ARN" \
    --capabilities PUBLISH SUBSCRIBE \
    --user-id smoke-user \
    --duration 5 | jq '.participantToken | {participantId, token: (.token // "<redacted>")}'

echo ">> delete-stage"
local-ivs-realtime delete-stage --arn "$STAGE_ARN"

echo ">> ok"
