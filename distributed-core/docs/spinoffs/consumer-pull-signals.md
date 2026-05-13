# Consumer pull signals — K8s helper promotion register

Track each time a spin-off consumer re-implements `K8sSeedDiscovery` or
`K8sMembershipWatcher` locally.  When **N ≥ 2** independent consumers have
done this, the helper is promoted to `src/cluster/k8s/` in this library.

## Threshold

| Signal | Trigger |
|---|---|
| N = 2 distinct consumers re-implement the helper locally | Open a library-promotion task in the hub |
| Consumer explicitly requests a shared primitive | Immediate promotion regardless of N |

## Register

| Date | Consumer | Helper re-implemented | Notes |
|---|---|---|---|
| — | — | — | No signals recorded yet |

## How to record a signal

When you learn that a consumer has re-built one of these helpers, add a row
to the register table above and commit to `main`.

Fields:

- **Date** — ISO date (YYYY-MM-DD)
- **Consumer** — repo name (e.g. `live-video-streaming`, `websocket-gateway`,
  `vnl-ads`)
- **Helper re-implemented** — `K8sSeedDiscovery`, `K8sMembershipWatcher`, or
  `K8sPreStopHook`
- **Notes** — any relevant context (e.g. custom label selector, different
  namespace strategy)

## Helpers being tracked

### K8sSeedDiscovery

Lists `Ready` pods matching a label selector to build the initial peer list
for `ClusterManager`.  Consumers that embed this typically copy 30–50 lines
from the operator's `node-bootstrap` path.

### K8sMembershipWatcher

Watches the pod informer to call `cluster.addNode` / `cluster.removeNode` as
pods come and go.  Without this, node membership is static after start.

### K8sPreStopHook

HTTP endpoint (`POST /shutdown`) that calls `cluster.leave()` before the pod
terminates, allowing graceful gossip departure.  See
`docs/k8s-control-plane/sidecar-guidance.md` for the sidecar pattern.

## What promotion looks like

1. Open hub task: `[k8s-core] Promote <helper> to src/cluster/k8s/`
2. Implement as a typed, injectable class following the `Interface-first`
   convention (no concrete Kubernetes client in the interface; pass the
   k8s client in the constructor)
3. Export from `distributed-core` public surface
4. Notify consumers via the handoff mechanism so they can switch to the
   shared version
