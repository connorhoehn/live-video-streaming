#!/usr/bin/env bash
# Resilient kubectl port-forward wrapper with auto-reconnect.
# Usage: ./port-forward-resilient.sh NAMESPACE POD LOCAL:REMOTE [LABEL]
#
# Examples:
#   ./port-forward-resilient.sh live-streaming pod/sfu-0 3901:3001 http
#   ./port-forward-resilient.sh live-streaming pod/sfu-0 40001:40001 tcp
#
# Retries infinitely on connection drops, with 2s backoff between attempts.
# Logs are prefixed with [LABEL] for easier filtering in Tilt output.

set -euo pipefail

NAMESPACE="$1"
POD="$2"
PORTS="$3"
LABEL="${4:-pf}"

echo "[$LABEL] starting resilient port-forward to $NAMESPACE/$POD $PORTS"

while true; do
  echo "[$LABEL] connecting..."
  if kubectl port-forward -n "$NAMESPACE" "$POD" "$PORTS" 2>&1 | sed "s/^/[$LABEL] /"; then
    echo "[$LABEL] exited cleanly (unexpected)"
  else
    echo "[$LABEL] connection dropped (exit $?), reconnecting in 2s..."
  fi
  sleep 2
done
