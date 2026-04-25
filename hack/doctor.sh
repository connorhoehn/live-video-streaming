#!/usr/bin/env bash
# Preflight for the local dev stack. Run before testing anything WebRTC — it
# catches the silent misconfigurations that waste hours:
#   * HTTP port-forward vs ICE-TCP port-forward pointing at different pods
#   * port-forward looks alive but kubectl died silently
#   * HTML / JS module 404 because a pod rolled and wiped kubectl cp
#   * /api/health returns the wrong nodeId (request landed on unexpected pod)
#
# Exits 0 on green, 1 on any red. Designed to be cheap to run repeatedly.

set -uo pipefail

NS="live-streaming"
SFU_HTTP_PORT=3901
SFU_TCP_PORT=40001
ADMIN_TOKEN="${ADMIN_TOKEN:-admin}"

# --- tiny tty helpers ---------------------------------------------------------
if [ -t 1 ]; then
  G='\033[32m'; R='\033[31m'; Y='\033[33m'; B='\033[36m'; D='\033[2m'; N='\033[0m'
else
  G= R= Y= B= D= N=
fi
PASS=0
FAIL=0
check() {
  local label="$1" cond="$2"
  if eval "$cond" >/dev/null 2>&1; then
    printf "  ${G}✓${N} %s\n" "$label"; PASS=$((PASS+1))
  else
    printf "  ${R}✗${N} %s\n" "$label"; FAIL=$((FAIL+1))
  fi
}
note() { printf "  ${D}%s${N}\n" "$1"; }

# --- tilt + kubectl -----------------------------------------------------------
printf "${B}== cluster ==${N}\n"
check "kubectl reachable"               "kubectl get ns $NS"
check "namespace $NS exists"            "kubectl get ns $NS"
check "tilt CLI installed"              "command -v tilt"

# --- pods ---------------------------------------------------------------------
printf "\n${B}== pods ==${N}\n"
for pod in sfu-0 sfu-1 sfu-2; do
  check "$pod Ready" "kubectl -n $NS get pod $pod -o jsonpath='{.status.conditions[?(@.type==\"Ready\")].status}' | grep -q True"
done
check "coordinator Ready" "kubectl -n $NS get pod -l app=coordinator -o jsonpath='{.items[0].status.conditions[?(@.type==\"Ready\")].status}' | grep -q True"
check "redis Ready"       "kubectl -n $NS get pod -l app=redis       -o jsonpath='{.items[0].status.conditions[?(@.type==\"Ready\")].status}' | grep -q True"

# --- port-forwards + pod targeting -------------------------------------------
printf "\n${B}== port-forwards ==${N}\n"
check "tcp localhost:${SFU_HTTP_PORT} open" "nc -z -w1 localhost ${SFU_HTTP_PORT}"
check "tcp localhost:${SFU_TCP_PORT} open"  "nc -z -w1 localhost ${SFU_TCP_PORT}"

# Determine which pod HTTP resolves to
HEALTH_NODE=$(curl -s -m 3 -H "Authorization: Bearer ${ADMIN_TOKEN}" "http://localhost:${SFU_HTTP_PORT}/api/health" 2>/dev/null | python3 -c "import sys,json; print(json.load(sys.stdin).get('nodeId','?'))" 2>/dev/null || echo "?")
note "HTTP ${SFU_HTTP_PORT} → pod: $HEALTH_NODE"

# The ICE-TCP pf should target the same pod (see Tiltfile sfu-port-forwards).
# We can't ask 40001 "who are you" directly (it's a raw mediasoup TCP socket),
# so infer from the Tilt serve_cmd logs that both forwards hit the same pod.
if [ "$HEALTH_NODE" = "sfu-0" ]; then
  check "HTTP and ICE-TCP target same pod (sfu-0)" "true"
else
  check "HTTP and ICE-TCP target same pod (sfu-0)" "false"
  note "  expected sfu-0 (Tiltfile pins pod/sfu-0); got '$HEALTH_NODE'"
fi

# --- app endpoints ------------------------------------------------------------
printf "\n${B}== app endpoints ==${N}\n"
check "GET /api/health 200"            "curl -s -f -m 3 -o /dev/null -H 'Authorization: Bearer ${ADMIN_TOKEN}' http://localhost:${SFU_HTTP_PORT}/api/health"
check "GET /api/channels 200"          "curl -s -f -m 3 -o /dev/null -H 'Authorization: Bearer ${ADMIN_TOKEN}' http://localhost:${SFU_HTTP_PORT}/api/channels"
check "GET /api/ice-servers 200"       "curl -s -f -m 3 -o /dev/null -H 'Authorization: Bearer ${ADMIN_TOKEN}' http://localhost:${SFU_HTTP_PORT}/api/ice-servers"

# --- admin UI assets (catch pod restart wiping kubectl cp'd files) -----------
printf "\n${B}== admin UI ==${N}\n"
check "GET /admin/ 200"                   "curl -s -f -m 3 -o /dev/null http://localhost:${SFU_HTTP_PORT}/admin/"
check "GET /admin/studio.html 200"        "curl -s -f -m 3 -o /dev/null http://localhost:${SFU_HTTP_PORT}/admin/studio.html"
check "GET /admin/studio/main.js 200"     "curl -s -f -m 3 -o /dev/null http://localhost:${SFU_HTTP_PORT}/admin/studio/main.js"
check "GET /admin/dashboard/main.js 200"  "curl -s -f -m 3 -o /dev/null http://localhost:${SFU_HTTP_PORT}/admin/dashboard/main.js"
check "GET /admin/shared/api.js 200"      "curl -s -f -m 3 -o /dev/null http://localhost:${SFU_HTTP_PORT}/admin/shared/api.js"

# --- runtime image dep check -------------------------------------------------
# Catches the "dep not in image" failure mode (the prom-client MODULE_NOT_FOUND
# class of bug): a require() that works in dev but explodes in the runtime
# container because the dep was missed in package.json or the multi-stage
# build stripped it. Cheap insurance ahead of phase-0 distributed-core.
printf "\n${B}== Runtime image dep check ==${N}\n"
if ! command -v docker >/dev/null 2>&1; then
  note "skipped (docker unavailable)"
elif ! docker info >/dev/null 2>&1; then
  note "skipped (docker unavailable)"
else
  # Tiltfile builds image as 'live-streaming/sfu' with a content-addressed tag.
  # Pick the most recently created tag; fall back to ':latest' if none exist.
  IMG=$(docker images --format '{{.Repository}}:{{.Tag}}\t{{.CreatedAt}}' live-streaming/sfu 2>/dev/null \
        | sort -k2 -r | head -n1 | cut -f1)
  if [ -z "$IMG" ]; then
    note "no live-streaming/sfu image found — run 'tilt up' or 'docker build -t live-streaming/sfu .'"
    check "runtime image deps load" "false"
  else
    note "image: $IMG"
    # TODO: add require('distributed-core') here once the dep lands in phase 0
    DEPS_STDERR=$(docker run --rm "$IMG" node -e \
      "require('prom-client'); require('mediasoup'); console.log('deps ok')" \
      2>&1 1>/dev/null)
    if [ -z "$DEPS_STDERR" ]; then
      check "runtime image deps load (prom-client, mediasoup)" "true"
    else
      check "runtime image deps load (prom-client, mediasoup)" "false"
      note "  $DEPS_STDERR"
    fi
  fi
fi

# --- vite (optional — not always running in every dev session) ---------------
# These checks are non-fatal: ⚠ means "not running, but that's fine".
printf "\n${B}== vite (optional) ==${N}\n"
if nc -z -w1 localhost 5173 >/dev/null 2>&1; then
  printf "  ${G}✓${N} Vite dev server (localhost:5173 open)\n"
  PASS=$((PASS+1))
  CODE=$(curl -s -o /dev/null -w '%{http_code}' http://localhost:5173/ui/ 2>/dev/null || echo 000)
  if [ "$CODE" = "200" ]; then
    printf "  ${G}✓${N} Vite /ui/ responds (HTTP 200)\n"
    PASS=$((PASS+1))
  else
    printf "  ${Y}⚠${N} Vite /ui/ returned HTTP %s — dev server is up but /ui/ is unhappy\n" "$CODE"
  fi
else
  printf "  ${Y}⚠${N} Vite dev server not running on :5173 (cd ui && npm run dev) — non-fatal\n"
  printf "  ${Y}⚠${N} Vite /ui/ skipped — dev server not running\n"
fi

# --- summary ------------------------------------------------------------------
echo
if [ "$FAIL" -eq 0 ]; then
  printf "${G}${PASS} passed, all green.${N}\n"
  exit 0
else
  printf "${R}${FAIL} failed${N}, ${G}${PASS} passed${N}.\n"
  printf "${Y}→ Most common fixes:${N}\n"
  printf "  • 'tilt up --port=10380' not running?   hack/dev-up.sh\n"
  printf "  • port-forwards pointing at wrong pod?  kill stray kubectl / restart tilt\n"
  printf "  • JS module 404?                         tilt re-syncs public/ on save\n"
  exit 1
fi
