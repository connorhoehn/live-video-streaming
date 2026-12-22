# live-video-streaming

A self-hosted, horizontally scalable video backend built on mediasoup. It runs a cluster of SFU nodes for live broadcasts and multi-party calls, with an HTTP and WebSocket API shaped like AWS IVS: channels, stream keys, WHIP and WHEP, HLS playback, recording, chat and timed metadata. Browser clients talk to one node, and nodes pass media to each other over mediasoup pipe transports, so a viewer on one node can watch a publisher on another.

The cluster uses Redis for shared state and the `distributed-core` library for membership, channel ownership and leader election. Nothing in the media path depends on AWS.

## What's in the repo

- `src/` - the SFU server: API routes, mediasoup managers, WHIP/WHEP, HLS, recording, RTMP and SRT ingest, cross-node mesh, metrics.
- `packages/lvs-client/` - the JavaScript client SDK for publishing and subscribing.
- `packages/lvs-react/` - React hooks built on top of `lvs-client`.
- `ui/` - the admin SPA (dashboard, studio, test client), built with React and Vite.
- `services/live-captions/` - a sidecar that turns per-speaker audio taps into live captions.
- `services/transcription-worker/` - a worker that transcribes recorded calls.
- `web-broadcast-shim/` - a deprecated browser shim that mimics the AWS IVS web broadcast SDK.
- `k8s/` - Kubernetes manifests: a kustomize base, local and EC2 overlays, Prometheus and Grafana, coturn.
- `hack/` - the local development scripts (`dev-up.sh`, `doctor.sh`, key generators).
- `scripts/` - `start-all.js`, lint, and the black-box `validate-*.sh` checks.
- `test/` - unit, integration and browser tests.
- `wcli/` - a small Go WHIP publisher used by the test scripts.
- `docs/` - operator, migration and testing guides.

## Getting started

### Prerequisites

- Node.js 20 or newer, and `npm`.
- Redis. The scripts expect it at `redis://localhost:6377` unless you set `REDIS_URL`.
- `ffmpeg` on your path for recording and HLS (the Docker image bundles it).
- A C++ toolchain and Python 3, because mediasoup compiles a native worker on install.
- Git access to GitHub over SSH, because `distributed-core` and `event-catalog` are installed from GitHub.
- For the Kubernetes workflow: Docker, Colima, Tilt and kubectl.

### Install and run

```bash
npm install
export ADMIN_TOKEN=$(openssl rand -hex 16)   # the dev scripts have no default token
npm run dev:single     # one node with the dashboard on, port 3010
npm start              # three local nodes on ports 3001-3003 (needs Redis)
npm run stop           # kill any local `node ... server.js` process
```

`npm run sfu1`, `sfu2` and `sfu3` start the three nodes individually.

### Test and lint

```bash
npm run lint
npm test                 # lint plus the unit tests (no Redis or cluster needed)
npm run test:e2e         # Playwright
npm run smoke:browser    # browser publish smoke test
```

The `scripts/validate-*.sh` files are black-box checks (recording, fan-out, HLS, failover and so on) that run against a local cluster. `scripts/validate-all.sh` runs the whole set.

### Run the full cluster on Kubernetes

`./hack/dev-up.sh` wraps `tilt up`. With Colima's Kubernetes running (`colima start --kubernetes`), Tilt builds the SFU image, applies the manifests in `k8s/`, forwards the ports below and starts the Vite dev server. `./hack/doctor.sh` checks for the usual misconfigurations, such as port-forwards pointing at the wrong pod.

| URL | What |
|---|---|
| `http://localhost:10380` | Tilt UI |
| `http://localhost:3901/api/health` | API health for one pod |
| `http://localhost:3901/ui/` | Admin UI served by the SFU |
| `http://localhost:5199/ui/` | Admin UI dev server with hot reload |
| `http://localhost:3800` | Grafana |
| `http://localhost:9190` | Prometheus |

The admin API needs `Authorization: Bearer $ADMIN_TOKEN`. `hack/genadmin.sh` generates the token and installs it as the `admin-token` Secret; the server refuses to start with a guessable one such as `admin`. See [`k8s/README.md`](k8s/README.md) for the EC2 and EKS overlays.

### Admin UI

```bash
cd ui
npm install
npm run dev
```

`realtime-modules` and `ui-components` install from the tarballs in `ui/vendor/`, so no sibling checkouts are needed. See [`ui/README.md`](ui/README.md).

## Client libraries

- [`packages/lvs-client`](packages/lvs-client/README.md) - the SDK for WHIP/WHEP signaling, participants and tracks.
- [`packages/lvs-react`](packages/lvs-react/README.md) - React provider and hooks (`useLVSHangout`, publisher and subscriber hooks) that wrap `lvs-client`.

## Related repositories

- [`connorhoehn/distributed-core`](https://github.com/connorhoehn/distributed-core) - cluster membership, ownership and leader election used by the server.
- [`connorhoehn/event-catalog`](https://github.com/connorhoehn/event-catalog) - event declarations the server depends on.
- [`connorhoehn/realtime-modules`](https://github.com/connorhoehn/realtime-modules) and [`connorhoehn/ui-components`](https://github.com/connorhoehn/ui-components) - used by the admin UI.
- [`connorhoehn/realtime-examples`](https://github.com/connorhoehn/realtime-examples) consumes this cluster, as do the social calls in [`connorhoehn/aws-agentcore`](https://github.com/connorhoehn/aws-agentcore).

## Documentation

- [`docs/ARCHITECTURE.md`](docs/ARCHITECTURE.md) - how the server is built: surfaces, publish and view paths, clustering, recording, tokens, lifecycle, known limits.
- [`docs/CONFIGURATION.md`](docs/CONFIGURATION.md) - every environment variable, with defaults and the dangerous ones flagged.
- [`docs/BACKLOG.md`](docs/BACKLOG.md) - known problems and planned work.
- [`docs/adopting-lvs.md`](docs/adopting-lvs.md) - operator guide: configuration, auth, recording, autoscaling, capacity.
- [`docs/runbooks/INDEX.md`](docs/runbooks/INDEX.md) - alert-to-runbook map and the runbooks themselves.
- [`docs/migration/web-broadcast-shim-to-lvs-client.md`](docs/migration/web-broadcast-shim-to-lvs-client.md) - moving from the shim to `lvs-client`.
- [`docs/testing/partition-canary.md`](docs/testing/partition-canary.md) - the network partition test.
- [`k8s/README.md`](k8s/README.md) and [`k8s/cloud-edge/README.md`](k8s/cloud-edge/README.md) - deployment layout and the edge layer.
- [`services/live-captions/README.md`](services/live-captions/README.md) and [`services/transcription-worker/README.md`](services/transcription-worker/README.md) - the caption and transcription services.
- [`web-broadcast-shim/README.md`](web-broadcast-shim/README.md) and [`test/browser-smokes/README.md`](test/browser-smokes/README.md).
- [`CHANGELOG.md`](CHANGELOG.md) - release notes.

## License

MIT, as declared in `package.json`.
