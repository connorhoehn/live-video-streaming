load('ext://restart_process', 'docker_build_with_restart')
allow_k8s_contexts('colima')

# Guard: if the live-streaming namespace already has SFU pods but this Tiltfile
# wasn't the one that created them (e.g., deployed via standalone kubectl or
# another Tilt session), exit early to avoid overriding images with tilt-* tags.
# To bypass and take over management: TILT_FORCE=1 tilt up
#
# This prevents the common scenario: operator deploys via kubectl, then later
# runs tilt up in another project that happens to share the colima context, and
# Tilt silently rewrites the image tags.
if os.getenv('TILT_FORCE', '0') != '1':
    result = str(local('kubectl get statefulset sfu -n live-streaming -o jsonpath="{.metadata.labels.managed-by}" 2>/dev/null || echo ""', quiet=True, echo_off=True)).strip()
    if result and result != 'tilt':
        fail('SFU statefulset exists in live-streaming namespace but is not managed by Tilt (found managed-by=' + result + '). ' +
             'If you want Tilt to take over, delete the existing deployment or set TILT_FORCE=1.')

# Pinned Tilt UI port so this project doesn't collide with other local Tilt
# projects on the default 10350. Override with `tilt up --port=NNNN`.
#
#   Tilt UI    → http://localhost:10380
#   Admin UI   → http://localhost:3901/admin/        (legacy vanilla pages)
#   React UI   → http://localhost:5199/ui/           (DEV — Vite HMR, fast iteration)
#              → http://localhost:3901/ui/           (PROD-style — served from SFU pod)
#   SFU API    → http://localhost:3901/api/
#   ICE-TCP    → localhost:40001 (direct to sfu-0, no TURN)
#   Coordinator→ http://localhost:4000
#   Grafana    → http://localhost:3800
#   Prom       → http://localhost:9190
#   Redis      → localhost:6377
#
# React SPA (ui/) — two modes:
#   1. Dev: `ui-dev` local_resource runs `npm run dev` at :5173. Vite proxies
#      /api and /admin to localhost:3901 so the SPA talks to the real SFU pod.
#      HMR works for .tsx/.ts edits — no Docker rebuild.
#   2. Prod-style: the Dockerfile's ui-build stage runs `npm run build` and
#      copies dist/ into /app/public/ui. The SFU's express server mounts it at
#      /ui/* (see src/app.js). This is what production runs and what `tilt up`
#      bakes into the SFU image.
update_settings(max_parallel_updates=4)

# ---------------------------------------------------------------------------
# Image builds — restart_process extension: on src/ or public/ change, Tilt
# syncs the file into the running pod then kills+restarts `node src/server.js`
# (~2-5s). Dockerfile / package.json changes fall back to full image rebuild.
# ---------------------------------------------------------------------------

# Sync the sibling ui-components repo (minus node_modules) into .ui-components/
# so the Docker build can resolve the file: dependency.
local('rsync -a --delete --exclude node_modules --exclude .git ../ui-components/ .ui-components/')

# Same pattern for the sibling distributed-core repo. Dockerfile (line ~46)
# expects ./distributed-core/ to exist in the build context; the runtime
# image consumes its pre-built dist/. Without this rsync the in-repo copy
# drifts behind the sibling's main branch (the entire purpose of the file:
# dep is to track that branch).
local('rsync -a --delete --exclude node_modules --exclude .git ../distributed-core/ distributed-core/')

docker_build_with_restart(
    'live-streaming/sfu',
    '.',
    dockerfile='Dockerfile',
    entrypoint=['node', 'src/server.js'],
    # Forward the host SSH agent into the build so `npm ci` can clone the
    # github: pin for distributed-core (see commit 0053314).
    ssh='default',
    # NOTE: 'ui' is intentionally NOT ignored — the Dockerfile's ui-build
    # stage needs ui/package*.json + ui/src to produce dist/. We do skip
    # ui/node_modules and ui/dist so a local `npm install` or stale build
    # output doesn't bloat the build context.
    ignore=['node_modules', '.git', '*.log', 'k8s', '.claude',
            'ui/node_modules', 'ui/dist', '.ui-components/node_modules'],
    live_update=[
        fall_back_on(['Dockerfile', 'package.json', 'package-lock.json']),
        sync('./src', '/app/src'),
        sync('./public', '/app/public'),
    ],
)

docker_build(
    'live-streaming/tester',
    '.',
    dockerfile='Dockerfile.tester',
    only=['Dockerfile.tester'],
)

docker_build(
    'live-streaming/wcli',
    '.',
    dockerfile='Dockerfile.wcli',
    only=['Dockerfile.wcli', 'wcli'],
)

# ---------------------------------------------------------------------------
# K8s manifests — single source of truth via kustomize.
#
# The `local` overlay extends `base` with:
#   - Dev-only pods: tester, wcli + local Traefik ingress (local-ivs.test).
#   - SFU patch: 3 replicas (full distributed exercise), SEED_NODES for
#     cross-pod gossip, MEDIASOUP_ANNOUNCED_IP_TCP=127.0.0.1 so browser
#     publish works via `kubectl port-forward 40001:40001`.
#   - managed-by=tilt label so the Tiltfile guard at line 13 recognizes
#     ownership.
#
# Apply standalone (no Tilt):
#   kubectl apply -k k8s/overlays/local/
#
# Environment matrix lives at k8s/README.md (base + local + dcore + ec2
# overlays).
# ---------------------------------------------------------------------------
k8s_yaml(kustomize('k8s/overlays/local'))

# ---------------------------------------------------------------------------
# Infra port-forwards
# ---------------------------------------------------------------------------
k8s_resource('redis',    port_forwards='6377:6379',  labels=['infra'])
k8s_resource('coturn',                                labels=['infra'])   # no pf — local dev uses direct ICE-TCP

# ---------------------------------------------------------------------------
# SFU: do NOT use Tilt's built-in port_forwards for the SFU StatefulSet.
# Tilt routes those via the Service, which round-robins across the 3 replicas —
# and our ICE-TCP 40001 candidate is announced as 127.0.0.1:40001 on ONE pod,
# so HTTP and TCP must target the SAME pod. We pin to pod/sfu-0 via a
# local_resource that runs `kubectl port-forward pod/sfu-0` directly.
# ---------------------------------------------------------------------------
k8s_resource('sfu',
    resource_deps=['redis'],
    labels=['app'])
k8s_resource('tester', resource_deps=['sfu'], labels=['app'])
k8s_resource('wcli',   resource_deps=['sfu'], labels=['app'])

# ---------------------------------------------------------------------------
# React SPA dev-server (Vite, HMR). Independent of the cluster — open
# http://localhost:5173/ui/ for the fast-iteration path. Vite proxies /api
# and /admin to localhost:3901, so this depends on sfu-port-forwards being
# up if you want API calls to work, but the dev-server itself can boot
# without the cluster (you'll just see fetch errors until the SFU is ready).
# ---------------------------------------------------------------------------
local_resource(
    'ui-dev',
    # SFU_PORT=3901 matches the kubectl port-forward to pod/sfu-0:3001 set up
    # by `sfu-port-forwards` below. vite.config.ts defaults to 3010 for the
    # standalone single-node dev mode (no k8s).
    serve_cmd='cd ui && SFU_PORT=3901 npm install --no-audit --no-fund && SFU_PORT=3901 npm run dev',
    serve_dir='.',
    links=['http://localhost:5199/ui/'],
    labels=['app'],
    allow_parallel=True,
)

local_resource(
    'sfu-port-forwards',
    # Per-pod resilient port-forwards. Each SFU gets its own host port pair
    # so the browser can directly target any pod:
    #
    #   sfu-0  →  http://localhost:3901/   (ICE-TCP on  :40001 — pod binds 40001)
    #   sfu-1  →  http://localhost:3911/   (ICE-TCP on  :40011 — pod binds 40011)
    #   sfu-2  →  http://localhost:3921/   (ICE-TCP on  :40021 — pod binds 40021)
    #
    # Critical: the ICE-TCP port-forwards are 1:1 (host:pod), not
    # stagger-to-40001. mediasoup's listenInfo doesn't support a separate
    # `announcedPort` — the announced port ALWAYS equals the bound port.
    # So each pod must literally bind a different internal TCP port (see
    # src/app.js — `baseTcpPort + ordinal*10`), and each port-forward
    # maps that same port 1:1 from host to pod. Without this, browser
    # ICE-checks for sfu-1/sfu-2 routed through 127.0.0.1:40001 → sfu-0
    # (the only pod actually listening there) → unrecognized ICE ufrag
    # → connection-state=failed after 15s.
    #
    # Resilient: hack/port-forward-resilient.sh restarts the tunnel on
    # disconnect with 2s backoff. `until` waits each pod ready before
    # binding its host ports.
    serve_cmd='''
      for ord in 0 1 2; do
        until kubectl -n live-streaming get pod sfu-$ord -o jsonpath='{.status.conditions[?(@.type=="Ready")].status}' 2>/dev/null | grep -q True; do
          sleep 1
        done
        http_port=$((3901 + ord * 10))
        tcp_port=$((40001 + ord * 10))
        echo "sfu-$ord Ready  →  http://localhost:$http_port/  (ICE-TCP $tcp_port:$tcp_port)"
        hack/port-forward-resilient.sh live-streaming pod/sfu-$ord $http_port:3001     http &
        hack/port-forward-resilient.sh live-streaming pod/sfu-$ord $tcp_port:$tcp_port tcp  &
      done
      wait
    ''',
    resource_deps=['sfu'],
    links=[
      'http://localhost:3901/ui/',   # sfu-0
      'http://localhost:3911/ui/',   # sfu-1
      'http://localhost:3921/ui/',   # sfu-2
    ],
    labels=['app'],
)

# ---------------------------------------------------------------------------
# Observability
# ---------------------------------------------------------------------------
k8s_resource('prometheus', port_forwards=['9190:9090'], resource_deps=['sfu'], labels=['observability'])
k8s_resource('grafana',    port_forwards=['3800:3000'], resource_deps=['prometheus'], labels=['observability'])

# ---------------------------------------------------------------------------
# One-off / manual triggers
# ---------------------------------------------------------------------------
local_resource(
    'install-cert-manager',
    cmd='kubectl apply -f https://github.com/cert-manager/cert-manager/releases/download/v1.14.5/cert-manager.yaml',
    auto_init=False,
    trigger_mode=TRIGGER_MODE_MANUAL,
    labels=['infra'],
)

local_resource(
    'doctor',
    cmd='./hack/doctor.sh',
    auto_init=False,
    trigger_mode=TRIGGER_MODE_MANUAL,
    labels=['validate'],
)

local_resource('validate-fanout',    cmd='./scripts/validate-fanout.sh',    resource_deps=['sfu'],           auto_init=False, trigger_mode=TRIGGER_MODE_MANUAL, labels=['validate'])
local_resource('validate-abr',       cmd='./scripts/validate-abr.sh',       resource_deps=['sfu', 'wcli'],   auto_init=False, trigger_mode=TRIGGER_MODE_MANUAL, labels=['validate'])
# Split-brain canary — requires ≥3-pod cluster + iptables CAP_NET_ADMIN in
# the sfu container. Heavy (~30-60s); not part of auto-run.
local_resource('validate-partition', cmd='./scripts/validate-partition.sh', resource_deps=['sfu', 'wcli'],   auto_init=False, trigger_mode=TRIGGER_MODE_MANUAL, labels=['validate'])
local_resource('validate-recording', cmd='./scripts/validate-recording.sh', resource_deps=['sfu', 'tester'], auto_init=False, trigger_mode=TRIGGER_MODE_MANUAL, labels=['validate'])
# Soak harness — wraps validate-full-lifecycle.sh in an infinite loop. Defaults
# to break-on-fail; override env vars (MAX_CYCLES, STOP_ON_FAIL) when triggering
# from the Tilt UI. See scripts/soak-fullstack.sh header for full flag list.
local_resource('soak-fullstack',         cmd='./scripts/soak-fullstack.sh',         resource_deps=['sfu', 'wcli'], auto_init=False, trigger_mode=TRIGGER_MODE_MANUAL, labels=['validate'])
# Metrics parity — assert /api/metrics surface matches the expected manifest;
# detects mode (legacy/dcore) automatically. Cheap (~3s).
local_resource('validate-metrics-parity', cmd='./scripts/validate-metrics-parity.sh', resource_deps=['sfu'],        auto_init=False, trigger_mode=TRIGGER_MODE_MANUAL, labels=['validate'])
# Mode-parity capture — manual two-step: capture under legacy, flip overlay,
# capture under dcore, then diff. Help via `./scripts/validate-mode-parity.sh help`.
local_resource('validate-mode-parity',    cmd='./scripts/validate-mode-parity.sh help', resource_deps=['sfu'],     auto_init=False, trigger_mode=TRIGGER_MODE_MANUAL, labels=['validate'])
# dcore-flip readiness — runs I1+I2+I3 validators (cross-pod-watch x2,
# channel-pinning, pod-kill) + metrics parity. Run AFTER applying the dcore
# overlay; asserts the cluster is ready to be production-default.
local_resource('validate-dcore-flip',     cmd='./scripts/validate-dcore-flip.sh',     resource_deps=['sfu', 'wcli'], auto_init=False, trigger_mode=TRIGGER_MODE_MANUAL, labels=['validate'])
# Defect 2c regression guard — gossip convergence + cross-pod fan-out
# in dcore mode. Cheap (~60s); run after every distributed-core bump.
local_resource('validate-dcore-gossip',   cmd='./scripts/validate-dcore-gossip.sh',   resource_deps=['sfu', 'wcli'], auto_init=False, trigger_mode=TRIGGER_MODE_MANUAL, labels=['validate'])
# Mode-flip safety (I7) — manual: take pre-flip snapshot, prompt operator to
# flip overlay, take post-flip snapshot, diff for safety invariants.
local_resource('validate-mode-flip-safety', cmd='./scripts/validate-mode-flip-safety.sh', resource_deps=['sfu', 'wcli'], auto_init=False, trigger_mode=TRIGGER_MODE_MANUAL, labels=['validate'])
# Smart overlay apply — preserves current Tilt-built image tag so
# kustomize-applied overlays don't ImagePullBackOff on `:latest`.
# Use: trigger this resource, then edit Args in the Tilt UI to point at
# the overlay you want — k8s/overlays/{dcore,local,ec2}/.
local_resource('apply-overlay-dcore',     cmd='./scripts/apply-overlay.sh k8s/overlays/dcore/',     resource_deps=['sfu'], auto_init=False, trigger_mode=TRIGGER_MODE_MANUAL, labels=['apply'])
local_resource('apply-overlay-local',     cmd='./scripts/apply-overlay.sh k8s/overlays/local/',     resource_deps=['sfu'], auto_init=False, trigger_mode=TRIGGER_MODE_MANUAL, labels=['apply'])
