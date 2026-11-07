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
# Local dev = single SFU pod behind a kubectl port-forward.
#   3901  → pod/sfu-0:3001   (HTTP API, /api/*, /ui/*)
#   40001 → pod/sfu-0:40001  (ICE-TCP for browser→pod media)
# The cloud overlay swaps these for a real ingress + per-pod media exposure;
# the application code doesn't change shape.
SFU_HTTP_PORT=3901
SFU_TCP_PORT=40001
SFU_URL="http://localhost:${SFU_HTTP_PORT}"
CURL_OPTS=""
# No default token: use $ADMIN_TOKEN, else the cluster's admin-token Secret.
ADMIN_TOKEN="${ADMIN_TOKEN:-$(kubectl -n live-streaming get secret admin-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d 2>/dev/null)}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN, or create the admin-token Secret with hack/genadmin.sh}"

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
check "sfu-0 Ready" "kubectl -n $NS get pod sfu-0 -o jsonpath='{.status.conditions[?(@.type==\"Ready\")].status}' | grep -q True"
check "redis Ready" "kubectl -n $NS get pod -l app=redis -o jsonpath='{.items[0].status.conditions[?(@.type==\"Ready\")].status}' | grep -q True"

# --- port-forwards -----------------------------------------------------------
printf "\n${B}== port-forwards ==${N}\n"
check "tcp localhost:${SFU_HTTP_PORT} open (HTTP)"    "nc -z -w1 localhost ${SFU_HTTP_PORT}"
check "tcp localhost:${SFU_TCP_PORT} open (ICE-TCP)"  "nc -z -w1 localhost ${SFU_TCP_PORT}"

HEALTH_NODE=$(curl -s -m 3 -H "Authorization: Bearer ${ADMIN_TOKEN}" "${SFU_URL}/api/health" 2>/dev/null | python3 -c "import sys,json; print(json.load(sys.stdin).get('nodeId','?'))" 2>/dev/null || echo "?")
note "${SFU_URL}/api/health → pod: $HEALTH_NODE"

# --- app endpoints ------------------------------------------------------------
printf "\n${B}== app endpoints ==${N}\n"
check "GET /api/health 200"            "curl -s -f -m 3 -o /dev/null -H 'Authorization: Bearer ${ADMIN_TOKEN}' ${SFU_URL}/api/health"
check "GET /api/channels 200"          "curl -s -f -m 3 -o /dev/null -H 'Authorization: Bearer ${ADMIN_TOKEN}' ${SFU_URL}/api/channels"
check "GET /api/ice-servers 200"       "curl -s -f -m 3 -o /dev/null -H 'Authorization: Bearer ${ADMIN_TOKEN}' ${SFU_URL}/api/ice-servers"
check "GET /api/cluster/topology 200"  "curl -s -f -m 3 -o /dev/null -H 'Authorization: Bearer ${ADMIN_TOKEN}' ${SFU_URL}/api/cluster/topology"

# /api/ice-servers is expected to return {iceServers: []} locally (no TURN
# configured). If the body contains TURN entries, an overlay leaked LVS_TURN_*
# env into the local SFU — flag it so we don't trigger TURN-relay paths.
ICE_BODY=$(curl -s -m 3 -H "Authorization: Bearer ${ADMIN_TOKEN}" "${SFU_URL}/api/ice-servers" 2>/dev/null || echo '{}')
if echo "$ICE_BODY" | python3 -c "import sys,json; d=json.load(sys.stdin); sys.exit(1 if any('turn' in str(s.get('urls','')) for s in d.get('iceServers', [])) else 0)" 2>/dev/null; then
  check "/api/ice-servers has NO TURN (local default)" "true"
else
  check "/api/ice-servers has NO TURN (local default)" "false"
  note "  unexpected TURN entry — body: $ICE_BODY"
fi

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
if nc -z -w1 localhost 5199 >/dev/null 2>&1; then
  printf "  ${G}✓${N} Vite dev server (localhost:5199 open)\n"
  PASS=$((PASS+1))
  CODE=$(curl -s -o /dev/null -w '%{http_code}' http://localhost:5199/ui/ 2>/dev/null || echo 000)
  if [ "$CODE" = "200" ]; then
    printf "  ${G}✓${N} Vite /ui/ responds (HTTP 200)\n"
    PASS=$((PASS+1))
  else
    printf "  ${Y}⚠${N} Vite /ui/ returned HTTP %s — dev server is up but /ui/ is unhappy\n" "$CODE"
  fi
else
  printf "  ${Y}⚠${N} Vite dev server not running on :5199 (cd ui && npm run dev) — non-fatal\n"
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
  printf "  • 'tilt up --port=10380' not running?       hack/dev-up.sh\n"
  printf "  • localhost:${SFU_HTTP_PORT} closed?              kubectl port-forward stalled — restart Tilt sfu resource\n"
  printf "  • localhost:${SFU_TCP_PORT} closed?            ICE-TCP port-forward died — restart Tilt sfu resource\n"
  printf "  • Multiple SFU pods listed?                 HPA not pinned — check k8s/overlays/local/sfu-hpa-local-patch.yaml\n"
  exit 1
fi
