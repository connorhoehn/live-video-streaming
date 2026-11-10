# scripts/

One line per script: what it does, and what it needs to run.

"Cluster" means the local Tilt/kind cluster (or EKS) in namespace `live-streaming`
with `kubectl` access, the `sfu-*` pods and usually the `wcli` tester pod. Cluster
scripts take `ADMIN_TOKEN` from the environment or, failing that, from the
`admin-token` Secret (`hack/genadmin.sh` creates it). None of them has a built-in
default token.

## Build, test and local dev

- `lint.js` — two stages: `node --check` over every file in `src/`, then ESLint (`eslint .` with `eslint.config.js`; errors fail, warnings are printed). `--strict` makes warnings fail (`npm run lint:strict`), `--syntax-only` skips ESLint. ESLint is skipped with a notice when `eslint.config.js` is absent; if the config is present but the `eslint` package is not installed, that is an error. Run by `npm run lint` / `npm test` and CI.
- `start-all.js` — boots a 3-node SFU cluster on localhost (`npm start`). Needs Redis.
- `fuzz/whip-sdp-fuzz.js` — WHIP SDP fuzzer: `--local` mutates SDPs against the parser in-process, otherwise POSTs them at an SFU. Local mode needs nothing; remote needs a running SFU.
- `fuzz/whip-sdp-fuzz.test.js` — self-test for the fuzzer; discovered by `test/run-unit-tests.js`. Needs nothing. Corpus lives in `fuzz/whip-sdp-corpus/`; `fuzz/findings/` is local output (gitignored).
- `pre-push-hook.sh` — optional git pre-push hook that runs `npm run typecheck` in `ui/` (install with `ln -sf ../../scripts/pre-push-hook.sh .git/hooks/pre-push`). Needs `ui/node_modules`.
- `validate-logging.sh` — greps `src/` for `console.*` calls that should be Pino logging. Needs nothing.
- `validate-spa.sh` — builds and typechecks `ui/` and probes the Vite dev server's `/api` proxy. Needs `ui/node_modules`, a running Vite dev server and an SFU.
- `validate-crdt-propagation.js` — boots 5 in-process distributed-core nodes over real TCP on 127.0.0.1:4101-4105 and checks membership, metadata and entity-claim propagation; run after a distributed-core bump. Needs nothing (uses `node_modules/distributed-core`, or `DCORE_PATH`).

## Cluster validators (Tilt `validate` resources and `validate-all.sh`)

- `validate-all.sh` — runs the core validators below serially (pion, rtmp, hls, llhls, abr, recording, full-lifecycle, dcore-flip, optionally partition). Cluster.
- `validate-acceptance.sh` — "is the cluster shippable?" sweep over the channel, auth, chat, WHIP/WHEP and cross-pod validators. Cluster.
- `validate-full-lifecycle.sh` — WHIP → mesh → recording → WHEP loop entirely in-cluster. Cluster.
- `soak-fullstack.sh` — loops `validate-full-lifecycle.sh` with cycle stats (Tilt `soak-fullstack`). Cluster.
- `validate-whip-whep.sh` — ffmpeg WHIP push, cross-pod fan-out, ffmpeg WHEP pull. Cluster.
- `validate-pion.sh` — Pion WHIP publish on sfu-0, Pion WHEP subscribe on sfu-1. Cluster.
- `validate-rtmp.sh` — ffmpeg RTMP push, asserts local + piped producers. Cluster.
- `validate-hls.sh` / `validate-llhls.sh` / `validate-abr.sh` — HLS, LL-HLS partial segments, and the ABR ladder (flips `HLS_ABR_ENABLED`). Cluster.
- `validate-recording.sh` — recording end to end via a wcli WHIP publish. Cluster.
- `validate-cluster-recording.sh` — recording through the external NLB / ingress. Cluster with the ingress up.
- `validate-thumbnails.sh` — thumbnail pipeline via a wcli WHIP publish. Cluster.
- `validate-ws.sh` — stage WebSocket emits `producer.added` to a `/ws` subscriber. Cluster.
- `validate-late-joiner.sh` — stage WS replays existing producers to a late subscriber. Cluster.
- `validate-shim-reconnect.sh` — re-subscribing to `/api/channels/:arn/ws` with the same token works (web-broadcast-shim reconnect contract). Cluster.
- `validate-cross-pod-watch.sh` — publisher on sfu-0, N viewers on sfu-1, all receive RTP. Cluster.
- `validate-multi-publisher.sh` — two publishers on one channel plus a cross-pod viewer. Cluster.
- `validate-multi-channel.sh` — 10 channels × 10 publishers × 10 viewers, room-affinity placement. Cluster.
- `validate-channel-crud.sh` — channel create / get / list / delete round trip. Cluster.
- `validate-channel-pinning.sh` — a WHIP DELETE on a non-owner pod is 307'd to the owner. Cluster.
- `validate-stream-key-auth.sh` — WHIP rejects a wrong stream key, accepts the right one. Cluster.
- `validate-jwt.sh` — JWKS is published and participant tokens are RS256 with a `kid`. Cluster.
- `validate-chat.sh` — runs `validate-chat.js` (two chat WebSockets, message delivered within 2s) inside an SFU pod, or locally. Cluster, or a local SFU.
- `validate-disconnect-participant.sh` — admin DisconnectParticipant ejects a live publisher. Cluster.
- `validate-inband-metadata.sh` — HLS segments carry the ID3 timed-metadata stream. Cluster.
- `validate-cloudwatch.sh` — sets `CLOUDWATCH_NAMESPACE` on the StatefulSet and checks the exporter starts. Cluster.
- `validate-quotas.sh` — per-account concurrent stream / viewer quota enforcement. A reachable SFU (`BASE_URL`), `jq`, and `ADMIN_TOKEN` in the environment.
- `validate-metrics-parity.sh` — `/api/metrics` surface matches the expected metric manifest. Cluster.
- `validate-dcore-gossip.sh` — every pod sees every peer in `/api/nodes` and cross-pod fan-out works; run after each distributed-core bump. Cluster.
- `validate-dcore-ownership.sh` — a request for an owned channel on a non-owner pod is 307'd to the owner (ResourceRouter ownership). Cluster.

## Fault injection and capacity

- `validate-pod-kill.sh` — kills the owner pod mid-stream and measures time to recovery. Cluster.
- `validate-partition.sh` — minority/majority network partition, split-brain check and recovery time. Cluster.
- `validate-rolling-restart.sh` — `rollout restart` with a live publisher; reports whether the stream survives. Cluster.
- `validate-scale-up.sh` — channel distribution before and after a scale-up. Cluster.
- `validate-crash-recovery.sh` — force-kills a recording owner pod and checks the sweeper adopts the orphaned session. Cluster.
- `validate-sustained-load.sh` — N publishers / M viewers for a fixed duration, asserts metrics on every pod. Cluster.
- `chaos-pod-kill.js` — kills a random SFU pod mid-stream and times reclaim of its channels. Cluster.
- `chaos-redis-kill.js` — kills the Redis pod mid-stream and times cluster recovery. Cluster.
- `fanout-bench.js` — multi-pod WHIP/WHEP fan-out benchmark driven through the `wcli` pod (scenarios in `scenarios/`; also run from `k8s/wcli-driver.yaml`). Cluster.
- `topology-bench.js` — drives N ARNs in parallel and reports placement distribution and placement-decision metrics; run after pubsub/gossip changes. Cluster.
- `late-join-harness.js` — checks a freshly joined pod learns existing channel ownership (EntityRegistryBootstrapper). Cluster.
- `f1-pubsub-harness.js` — cross-pod entity-claim propagation under boot-order races and rolling restarts; the gate for any redesign of distributed-core's subscriber-aware pub/sub. Cluster (5 pods).
- `phase-1b-harness.js` — cross-pod WHEP gets a 307 to the owner pod and `sfu_mesh_pipe_open_total{reason=viewer_bound}` moves. Cluster.

## Recording and storage ops

- `backfill-recording-compose.js` — re-runs composition for recordings missing `composed.mp4`; idempotent, supports `--dry-run`. Needs the recordings directory (`--dir` / `RECORDING_DIR`) and ffmpeg.
- `wave2-preflight.js` — proves the DirectTransport → `DirectConsumerToUdp` → ffmpeg recording path with synthetic media and ffprobe. Needs ffmpeg/ffprobe and the mediasoup worker build; no cluster.
- `aws/apply-recording-bucket-lifecycle.sh` — applies `aws/recording-bucket-lifecycle.json` to the recordings S3 bucket; idempotent. Needs AWS credentials.

## Cluster tooling

- `apply-overlay.sh` — `kubectl apply -k <overlay>` that keeps the currently running SFU image tag (Tilt `apply-overlay-*`). Cluster.
- `run-integration-loop.sh` — runs the websocket-gateway Playwright suite in a loop against local Tilt and hands red runs to `loop-parser/`. Cluster plus the websocket-gateway checkout.
- `loop-parser/cli.js`, `escalator.js`, `hub.js`, `taxonomy.js` (+ `escalator-blocker.tmpl`) — failure classifier and strike escalator for that loop; write to the agent-hub SQLite DB. Need Node ≥ 22.5 (`node:sqlite`); unit tests in `test/loop-parser.test.js`, `test/loop-escalator.test.js`.

## Stale — kept because something still calls them

These target the legacy-vs-distributed-core mode switch, which no longer exists
(dcore is the only mode, and `k8s/overlays/dcore/` is gone). They are still
wired as Tilt resources and from other scripts, so remove those callers first.

- `validate-dcore-flip.sh` — "ready to flip to dcore?" gate (Tilt resource; called by `validate-all.sh`).
- `validate-dcore-mode.sh` — asserts dcore mode is on (called by `validate-dcore-flip.sh` and `validate-acceptance.sh`).
- `validate-mode-parity.sh` — legacy-vs-dcore capture-and-diff (Tilt resource).
- `validate-mode-flip-safety.sh` — snapshot / flip / snapshot safety diff (Tilt resource).

## Broken — depend on the removed `POST /api/test/ingest`

Rewrite on the wcli-WHIP pattern (see `validate-hls.sh`) or delete.

- `validate-tap.sh` — RTP tap destination receives bytes. Cluster.
- `validate-eventbridge.sh` — webhook EventBridge envelope format. Cluster.
- `load-test.sh` — N concurrent ingest sessions to trigger HPA scaling. Cluster.
