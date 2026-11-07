#!/usr/bin/env bash
# Phase UI: smoke test for the React SPA in ui/.
# Confirms Vite dev server is up, proxies /api/* to the SFU, and the source
# tree builds + typechecks. Exits 0 on green, 1 on any red.
#
# Usage:
#   ./scripts/validate-spa.sh             — full sweep (build + checks)
#   ./scripts/validate-spa.sh --skip-build — skip `npm run build` (faster)
#   ./scripts/validate-spa.sh --build-only — just `npm run build` and exit
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "$0")" && pwd)"
UI_DIR="$(cd "$SCRIPT_DIR/../ui" && pwd)"
# No default token: use $ADMIN_TOKEN, else the cluster's admin-token Secret.
ADMIN_TOKEN="${ADMIN_TOKEN:-$(kubectl -n live-streaming get secret admin-token -o jsonpath='{.data.token}' 2>/dev/null | base64 -d 2>/dev/null)}"
: "${ADMIN_TOKEN:?set ADMIN_TOKEN, or create the admin-token Secret with hack/genadmin.sh}"
VITE_BASE="${VITE_BASE:-http://localhost:5173}"

SKIP_BUILD=0
BUILD_ONLY=0
for arg in "$@"; do
  case "$arg" in
    --skip-build) SKIP_BUILD=1 ;;
    --build-only) BUILD_ONLY=1 ;;
    -h|--help)
      sed -n '2,9p' "$0"; exit 0 ;;
    *) echo "unknown flag: $arg" >&2; exit 2 ;;
  esac
done

# --- tty helpers --------------------------------------------------------------
if [ -t 1 ]; then
  G='\033[32m'; R='\033[31m'; Y='\033[33m'; B='\033[36m'; D='\033[2m'; N='\033[0m'
else
  G= R= Y= B= D= N=
fi
PASS=0
FAIL=0
TMPDIR_=$(mktemp -d -t validate-spa.XXXXXX)
cleanup() { rm -rf "$TMPDIR_" 2>/dev/null || true; }
trap cleanup EXIT

ok()   { printf "  ${G}✓${N} %s\n" "$1"; PASS=$((PASS+1)); }
bad()  { printf "  ${R}✗${N} %s\n" "$1"; FAIL=$((FAIL+1)); }
note() { printf "  ${D}%s${N}\n"  "$1"; }
check() {
  local label="$1"; shift
  if "$@" >/dev/null 2>&1; then ok "$label"; else bad "$label"; fi
}

# --- --build-only short-circuit ----------------------------------------------
if [ "$BUILD_ONLY" -eq 1 ]; then
  printf "${B}== build-only ==${N}\n"
  ( cd "$UI_DIR" && npm run build )
  exit $?
fi

# --- 1. Vite dev server -------------------------------------------------------
printf "${B}== vite dev server ==${N}\n"
HTTP=$(curl -s -o "$TMPDIR_/index.html" -w '%{http_code}' "$VITE_BASE/ui/" || echo 000)
if [ "$HTTP" = "200" ]; then ok "GET $VITE_BASE/ui/ → 200"
else bad "GET $VITE_BASE/ui/ → $HTTP (is Vite running? cd ui && npm run dev)"
fi

# /ui/src/main.tsx is served by Vite in dev (it transforms TSX on-the-fly).
HTTP=$(curl -s -o /dev/null -w '%{http_code}' "$VITE_BASE/ui/src/main.tsx" || echo 000)
if [ "$HTTP" = "200" ]; then ok "GET /ui/src/main.tsx → 200 (served by Vite)"
else bad "GET /ui/src/main.tsx → $HTTP"
fi

# --- 2. proxied API surface ---------------------------------------------------
printf "\n${B}== /api proxy through Vite ==${N}\n"
HTTP=$(curl -s -o /dev/null -w '%{http_code}' \
  -H "Authorization: Bearer $ADMIN_TOKEN" "$VITE_BASE/api/channels" || echo 000)
if [ "$HTTP" = "200" ]; then ok "GET /api/channels → 200"; else bad "GET /api/channels → $HTTP"; fi

HTTP=$(curl -s -o /dev/null -w '%{http_code}' \
  -H "Authorization: Bearer $ADMIN_TOKEN" "$VITE_BASE/api/endpoints" || echo 000)
if [ "$HTTP" = "200" ]; then ok "GET /api/endpoints → 200"; else bad "GET /api/endpoints → $HTTP"; fi

ICE_BODY="$TMPDIR_/ice.json"
HTTP=$(curl -s -o "$ICE_BODY" -w '%{http_code}' \
  -H "Authorization: Bearer $ADMIN_TOKEN" "$VITE_BASE/api/ice-servers" || echo 000)
if [ "$HTTP" = "200" ]; then
  if python3 -c "import json,sys; json.load(open(sys.argv[1]))" "$ICE_BODY" >/dev/null 2>&1; then
    ok "GET /api/ice-servers → 200 + valid JSON"
  else
    bad "GET /api/ice-servers → 200 but body is not valid JSON"
  fi
else
  bad "GET /api/ice-servers → $HTTP"
fi

# --- 3. build artifact --------------------------------------------------------
printf "\n${B}== build ==${N}\n"
if [ "$SKIP_BUILD" -eq 1 ]; then
  note "--skip-build: not running 'npm run build'"
  if [ -f "$UI_DIR/dist/index.html" ]; then
    ok "ui/dist/index.html exists (from prior build)"
  else
    note "ui/dist/index.html missing — run without --skip-build to produce it"
  fi
else
  if ( cd "$UI_DIR" && npm run build >"$TMPDIR_/build.log" 2>&1 ); then
    ok "npm run build (in ui/)"
  else
    bad "npm run build failed — see $TMPDIR_/build.log"
    tail -40 "$TMPDIR_/build.log" | sed 's/^/    /'
  fi
  if [ -f "$UI_DIR/dist/index.html" ]; then ok "ui/dist/index.html exists"
  else bad "ui/dist/index.html missing after build"; fi
fi

# --- 4. typecheck -------------------------------------------------------------
printf "\n${B}== typecheck ==${N}\n"
if ( cd "$UI_DIR" && npx --no-install tsc --noEmit >"$TMPDIR_/tsc.log" 2>&1 ); then
  ok "npx tsc --noEmit (in ui/)"
else
  bad "tsc --noEmit failed — see $TMPDIR_/tsc.log"
  head -30 "$TMPDIR_/tsc.log" | sed 's/^/    /'
fi

# --- 5. routes import shape ---------------------------------------------------
printf "\n${B}== routes ==${N}\n"
ROUTE_FAIL=0
shopt -s nullglob
for f in "$UI_DIR"/src/routes/*.tsx; do
  # Each route file should import something from 'react' OR 'react-router-dom',
  # or at minimum export a component. Cheap regex check — tsc covers the rest.
  if grep -Eq "from ['\"]react(-router-dom)?['\"]|^export " "$f"; then
    :
  else
    ROUTE_FAIL=$((ROUTE_FAIL+1))
    note "  $(basename "$f"): no react import or export"
  fi
done
if [ "$ROUTE_FAIL" -eq 0 ]; then ok "all ui/src/routes/*.tsx have valid react/router imports"
else bad "$ROUTE_FAIL route file(s) missing react/router imports"; fi

# --- 6. lib/api.ts parses -----------------------------------------------------
printf "\n${B}== lib/api.ts parses ==${N}\n"
API_TS="$UI_DIR/src/lib/api.ts"
if [ ! -f "$API_TS" ]; then
  bad "ui/src/lib/api.ts missing"
else
  if ( cd "$UI_DIR" && node -e "
    const fs = require('fs');
    const ts = require('typescript');
    const src = fs.readFileSync('src/lib/api.ts', 'utf8');
    const out = ts.transpileModule(src, { compilerOptions: { module: 'ESNext', target: 'ES2022', jsx: 'react-jsx' }, reportDiagnostics: true });
    if ((out.diagnostics || []).length) {
      for (const d of out.diagnostics) console.error(ts.flattenDiagnosticMessageText(d.messageText, '\\n'));
      process.exit(1);
    }
  " >"$TMPDIR_/api-parse.log" 2>&1 ); then
    ok "ui/src/lib/api.ts transpiles cleanly"
  else
    bad "ui/src/lib/api.ts failed to transpile — see $TMPDIR_/api-parse.log"
    head -20 "$TMPDIR_/api-parse.log" | sed 's/^/    /'
  fi
fi

# --- summary ------------------------------------------------------------------
echo
if [ "$FAIL" -eq 0 ]; then
  printf "${G}PASS${N}: $PASS checks green.\n"
  exit 0
else
  printf "${R}FAIL${N}: $FAIL failed, ${G}$PASS passed${N}.\n"
  printf "${Y}→ Common fixes:${N}\n"
  printf "  • Vite not running?     cd ui && npm run dev\n"
  printf "  • /api/* 502/503?       hack/dev-up.sh (Tilt port-forward to sfu-0)\n"
  printf "  • tsc errors?           cd ui && npx tsc --noEmit\n"
  exit 1
fi
