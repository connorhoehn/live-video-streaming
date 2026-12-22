# Working on the code

Prerequisites: Node.js 20 or newer, Redis, a C++ toolchain and Python 3 (mediasoup
builds a native worker when no prebuilt one fits your machine), and `ffmpeg` on the
path for recording and HLS. The Docker image bundles ffmpeg.

The scripts expect Redis at `redis://localhost:6377` unless you set `REDIS_URL`, and
have no default `ADMIN_TOKEN`: export one first.

## Local nodes

```bash
npm run dev:single     # one node with the dashboard on, port 3010
npm start              # three nodes on ports 3001-3003
npm run sfu1           # or sfu2, sfu3: the three nodes one at a time
npm run stop           # kills every local `node ... server.js` process, not only these
```

## Tests

```bash
npm run lint
npm test               # lint plus the unit tests; no Redis or cluster needed
npm run test:e2e       # Playwright, against a running node
npm run smoke:browser  # browser publish smoke test
```

`scripts/validate-*.sh` are black-box checks (recording, fan-out, HLS, failover)
against a local cluster; `scripts/validate-all.sh` runs the whole set.

## The full cluster on Kubernetes

Needs Docker, Colima, Tilt and kubectl. Start Kubernetes with
`colima start --kubernetes`, then run `./hack/dev-up.sh`, which wraps `tilt up`: it
builds the image, applies `k8s/`, forwards the ports below and starts the Vite dev
server. `./hack/doctor.sh` looks for the usual misconfigurations.

| URL | What |
|---|---|
| `http://localhost:10380` | Tilt UI |
| `http://localhost:3901/api/health` | API health for one pod |
| `http://localhost:3901/ui/` | Admin UI served by the SFU |
| `http://localhost:5199/ui/` | Admin UI dev server with hot reload |
| `http://localhost:3800` | Grafana |
| `http://localhost:9190` | Prometheus |

`hack/genadmin.sh` generates the admin token and installs it as the `admin-token`
Secret. The EC2 and EKS overlays are described in [k8s/README.md](../k8s/README.md).

## Admin UI

`cd ui && npm install && npm run dev`. `realtime-modules` and `ui-components` come from
the tarballs in `ui/vendor/`, so no sibling checkouts are needed. See
[ui/README.md](../ui/README.md).
