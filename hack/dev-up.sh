#!/usr/bin/env bash
# Thin wrapper around `tilt up`. Everything — builds, port-forwards, live
# reloads — is declared in the Tiltfile. If you find yourself reaching for
# kubectl / docker here, stop and move that logic into Tilt instead.
#
#   hack/dev-up.sh         start tilt (blocking; Ctrl-C to stop)
#   hack/dev-up.sh down    tilt down + wait
#   hack/dev-up.sh doctor  run the preflight without starting tilt

set -euo pipefail

TILT_UI_PORT="${TILT_UI_PORT:-10380}"

case "${1:-up}" in
  up)
    echo "→ tilt up --port=${TILT_UI_PORT}"
    echo "  Tilt UI   http://localhost:${TILT_UI_PORT}"
    echo "  SFU API   http://localhost:3901/api/         (kubectl port-forward, single pod)"
    echo "  React UI  http://localhost:3901/ui/          (prod-style — from SFU pod)"
    echo "            http://localhost:5199/ui/          (dev — Vite HMR, proxies to :3901)"
    echo "  ICE-TCP   localhost:40001                    (kubectl port-forward, sfu-0)"
    exec tilt up --port="${TILT_UI_PORT}"
    ;;
  down)
    exec tilt down
    ;;
  doctor)
    exec "$(dirname "$0")/doctor.sh"
    ;;
  *)
    echo "unknown command: $1 (expected: up | down | doctor)" >&2
    exit 1
    ;;
esac
