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
#   SFU API    → http://localhost:3901/api/         (kubectl port-forward, single pod)
#   React UI   → http://localhost:3901/ui/          (prod-style — served from SFU pod)
#              → http://localhost:5199/ui/          (dev — Vite HMR, proxies to :3901)
#   ICE-TCP    → localhost:40001                    (kubectl port-forward, sfu-0)
#   Grafana    → http://localhost:3800
#   Prom       → http://localhost:9190
#   Redis      → localhost:6377
#
# Local edge = a kubectl port-forward to the single SFU pod. The application
# layer (ChannelRouter + dcore-backed ARN ownership + transparent WHIP/WHEP
# proxy via ForwardingRouter) runs UNCHANGED — local is a 1-of-1 cluster of
# the same code that handles N-pod routing in the cloud overlay. The
# Traefik + coturn-as-TURN edge templates are staged at k8s/cloud-edge/
# for any cloud overlay that needs them.
#
# React SPA (ui/) — two modes:
#   1. Dev: `ui-dev` local_resource runs `npm run dev` at :5199. Vite proxies
#      /api to http://localhost:3901 so the SPA talks to the SFU pod through
#      the kubectl port-forward. HMR works for .tsx/.ts edits — no Docker rebuild.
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

# NOTE: the sibling distributed-core repo is NOT rsync'd here. It used to be,
# back when package.json carried a `file:` dep and the Dockerfile copied the
# subtree out of the build context. Commit 0053314 moved that to the github:
# pin `npm ci` resolves over SSH (see the `ssh='default'` arg below), which
# left the rsync producing ~100MB that nothing read — and, because
# `distributed-core/` was absent from the `ignore` list, shipping all of it
# into the Docker build context on every build. Removed 2026-08-18.

# Behind a TLS-intercepting proxy, drop its CA at ./proxy-ca.pem (gitignored)
# and the build passes it as a BuildKit secret. The Dockerfile uses it only
# for the npm/pip steps; it never lands in the image's trust store.
_proxy_ca_secret = ['id=proxy_ca,src=proxy-ca.pem'] if os.path.exists('proxy-ca.pem') else []

docker_build_with_restart(
    'live-streaming/sfu',
    '.',
    dockerfile='Dockerfile',
    entrypoint=['node', 'src/server.js'],
    # Forward the host SSH agent into the build so `npm ci` can clone the
    # github: pin for distributed-core (see commit 0053314).
    ssh='default',
    secret=_proxy_ca_secret,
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
#   - Dev-only pods: tester, wcli.
#   - Traefik v3 (hostNetwork :80/:443) + IngressRoute for local-ivs.test.
#   - coturn hostNetwork + `use-auth-secret` HMAC mode so browsers can dial
#     turn:local-ivs.test:3478 and coturn validates SFU-minted creds.
#   - SFU patch: 3 replicas, SEED_NODES, LVS_TURN_URL + LVS_TURN_STATIC_SECRET.
#     No more MEDIASOUP_ANNOUNCED_IP_TCP=127.0.0.1, no per-pod port-forwards.
#   - managed-by=tilt label so the Tiltfile guard at line 13 recognizes
#     ownership.
#
# Apply standalone (no Tilt):
#   kubectl apply -k k8s/overlays/local/
#
# Environment matrix lives at k8s/README.md (base + local + ec2 overlays).
# ---------------------------------------------------------------------------
k8s_yaml(kustomize('k8s/overlays/local'))

# ---------------------------------------------------------------------------
# Infra port-forwards
# ---------------------------------------------------------------------------
k8s_resource('redis',    port_forwards='6377:6379',  labels=['infra'])
# coturn is in the base manifest but unused locally (no TURN for local dev —
# browser reaches mediasoup directly via the SFU port-forward). Kept in the
# graph so the deployment runs / its readiness is observable in the Tilt UI.
# It needs the `turn-shared-secret` Secret (no committed credentials):
# run hack/genturnsecret.sh once per cluster or the pod will not start.
k8s_resource('coturn', labels=['infra'])

# ---------------------------------------------------------------------------
# SFU: single pod (replicas=1 + HPA pinned in the local overlay). Port-forwards:
#   - 3901   → pod/sfu-0:3001   (HTTP API, /api/*, /ui/*, /admin/*)
#   - 40001..40006 → pod/sfu-0:40001..40006 (ICE-TCP per mediasoup worker)
#
# Mediasoup spreads transports across N workers; each worker binds its own
# TCP listener at MEDIASOUP_RTC_TCP_PORT + workerIndex. With 6 workers
# (default = os.cpus().length in WorkerPool) the bind set is 40001..40006.
# Forwarding only 40001 worked for WHIP (publisher → worker 0) but silently
# broke WHEP fan-out — second-tab consumers landed on worker 1+, the browser
# tried to reach 127.0.0.1:40002..40006 which had no listener on the host,
# ICE never converged, remote tile rendered black even though MediaStream
# had attached tracks.
#
# Cloud overlay swaps this for proper per-pod NodePort/LB exposure.
# ---------------------------------------------------------------------------
k8s_resource('sfu',
    port_forwards=['3901:3001',
                   '40001:40001', '40002:40002', '40003:40003',
                   '40004:40004', '40005:40005', '40006:40006'],
    resource_deps=['redis'],
    labels=['app'])
k8s_resource('tester', resource_deps=['sfu'], labels=['app'])
k8s_resource('wcli',   resource_deps=['sfu'], labels=['app'])

# ---------------------------------------------------------------------------
# React SPA dev-server (Vite, HMR). Vite proxies /api → http://localhost:3901
# so the SPA talks to the SFU pod through the kubectl port-forward (same path
# the prod-style /ui/ build uses, just without HMR). Independent of the
# cluster lifecycle — the dev-server can boot before the port-forward is
# ready; fetches will start succeeding once the SFU pod comes up.
# ---------------------------------------------------------------------------
local_resource(
    'ui-dev',
    serve_cmd='cd ui && npm install --no-audit --no-fund && npm run dev',
    serve_dir='.',
    links=['http://localhost:5199/ui/'],
    labels=['app'],
    allow_parallel=True,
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
