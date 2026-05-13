# RFC: `dcore-control-plane` spin-off repo

**Status:** Draft — pending operator approval  
**Date:** 2026-05-06  
**Author:** distributed-core agent (closes hub#1668)  
**Depends on:** hub#1669 (publish-as-package decision), hub#1670 (module boundary mapping)

---

## 1. Background

`src/controlplane/**` is an internal sub-system (scheduler-like, apiserver-like,
service mesh) built in parallel with core distributed-systems primitives. It is
**not** part of the public library surface (`src/index.ts` does not re-export it).
The k8s-cleanup track (hub tasks R1–R10) replaces every concern in this subtree
with native Kubernetes primitives and plans to delete the whole directory.

However, not all of `src/controlplane/**` is pure dead weight: the **operator**
(reconciliation loop for distributed-core CRDs), the **CRD manifests** (schemas
for Application, Workload, ClusterMember, ResourceClaim, AlertRule), and the
**dashboard** (React SPA + nginx image) are all genuinely K8s-native artifacts
that belong in a purpose-built repo — not in a library.

This RFC proposes extracting those three components into a new repo named
`dcore-control-plane` while keeping all distributed-systems primitives in
`distributed-core`.

---

## 2. Proposed name and package coordinate

| Field | Value |
|-------|-------|
| Repo name | `dcore-control-plane` |
| npm name (if published) | `@dcore/control-plane` |
| Depends on | `distributed-core@>=0.14.0` (via npm artifact — see hub#1669) |
| Consumers | cluster operators running K8s; NOT a general-purpose library |

---

## 3. Boundary — what moves vs. what stays

### 3a. Moves to `dcore-control-plane`

| Component | Current path | K8s replacement |
|-----------|-------------|-----------------|
| CRD YAML manifests | `helm/distributed-core-crds/` (R1, not yet created) | Helm chart: `dcore-crds` |
| Kubernetes operator | `src/controlplane/operations/*Controller.ts` (to be rewritten) | Helm chart: `dcore-operator` |
| Dashboard SPA + Dockerfile | `dashboard/`, `Dockerfile.dashboard` | Helm chart: `dcore-dashboard` |
| Helm charts | `helm/distributed-core-dashboard/` | All three split charts |
| Tiltfile + dev-up.sh | `Tiltfile`, `scripts/dev-up.sh` | Stays as local-dev tooling |
| Spin-off integration spec | `docs/integration/spin-off.md` (hub#1594) | Reference doc |

### 3b. Stays in `distributed-core` (no change to public library surface)

| Component | Path | Reason |
|-----------|------|--------|
| Cluster, Gossip, Raft | `src/cluster/` | Core distributed-systems primitive |
| Messaging, Envelope, Queue | `src/messaging/` | Core primitive |
| MetricsRegistry | `src/monitoring/metrics/` | Core primitive, public API |
| Pipeline, PipelineModule | `src/pipeline/` | Core primitive |
| Transport, UDPTransport | `src/transport/` | Core primitive |
| HashPlacement, ResourceRouter | `src/placement/` | Core primitive |
| HintedHandoffQueue | `src/replication/` | Core primitive |
| All unit/integration tests | `tests/` | Tests own the same layer as their module |

### 3c. Deleted outright (not worth extracting)

These modules duplicate what K8s provides natively and have no consumer pull signal
for a standalone library use case:

| Module | Path | Replaced by |
|--------|------|-------------|
| MetricsAggregator | `src/controlplane/metrics/MetricsAggregator.ts` | Prometheus recording rules |
| MetricsTimeSeriesStore | `src/controlplane/metrics/MetricsTimeSeriesStore.ts` | Prometheus TSDB |
| ApiRouter + 16 route files | `src/controlplane/api/` | K8s API server direct |
| WebSocketBroadcaster | `src/controlplane/realtime/` | K8s watch streams |
| ControlPlaneServer | `src/controlplane/ControlPlaneServer.ts` | Operator + dashboard image |
| TokenManager + auth middleware | `src/controlplane/auth/` | K8s RBAC + SA tokens |
| SidecarAgent | `src/controlplane/agent/SidecarAgent.ts` | kubelet |
| ProcessManager, DependencyManager | `src/controlplane/agent/` | K8s Pod lifecycle |
| ManagedServiceOrchestrator | `src/controlplane/services/` | Helm subcharts |
| ConsumerAgent, ConsumerRegistry | `src/controlplane/consumers/` | K8s operator pattern |
| TopologyDiff, TopologySnapshot | `src/controlplane/topology/` | ClusterMember CRD + informers |
| AlertPipeline | `src/controlplane/alerting/` | Prometheus AlertRule CRD |
| Intelligence, Runbooks | `src/controlplane/intelligence/`, `runbooks/` | Out of scope |

---

## 4. Dependency chain

```
distributed-core (library, npm artifact)
    ↑ depends on
dcore-control-plane (operator + dashboard, consumes library at runtime)
    ↑ Helm-installed into
K8s cluster
    ↑ managed by
cluster operator (human or CI)
```

The spin-off repo must **not** be a build-time dependency of `distributed-core`.
`distributed-core` is a pure library; it has no runtime dependency on the spin-off.

---

## 5. Pre-requisites before repo creation

These must be resolved first:

1. **hub#1669 — Publish-as-package decision.** The spin-off must consume
   `distributed-core` via an npm artifact, not a filesystem path.  
   Status: open (blocked on this RFC).

2. **R1 CRDs chart.** At least the schema for Application, Workload, ClusterMember
   must be frozen before the spin-off doc (hub#1594) and the operator scaffold can
   be written.  
   Status: `helm/distributed-core-crds/` not yet created.

3. **hub#1670 — Module boundary mapping.** A per-file ledger confirming exactly
   which files survive and move vs. which are deleted.  
   Status: gates on this RFC.

---

## 6. Migration timeline (rough ordering)

| Step | Hub task | Status |
|------|----------|--------|
| Deprecate MetricsAggregator | hub#1625 | ✅ done (commit ea77697) |
| Deprecate MetricsTimeSeriesStore | hub#1627 | ✅ done (commit f3a3f8a) |
| Deprecate remaining Phase A–D modules | hub#1628–1666 | 🔲 in progress |
| Publish-as-package decision | hub#1669 | 🔲 blocked on this RFC |
| Module boundary mapping | hub#1670 | 🔲 blocked on this RFC |
| Create dcore-control-plane repo skeleton | hub#1671 | 🔲 needs propose_spinoff approval |
| Move surviving code with git history | hub#1672 | 🔲 after skeleton |
| Delete src/controlplane/ | hub#1673 | 🔲 terminal (R10) |
| Update src/index.ts | hub#1674 | 🔲 after R10 |
| Constitution update | hub#1675 | 🔲 last |

---

## 7. Interface contracts that survive the split

The spin-off **reads** the following from `distributed-core` at runtime:

| Contract | Source | Stability |
|----------|--------|-----------|
| `MetricsRegistry.formatPrometheus()` | `src/monitoring/metrics/MetricsRegistry.ts` | Stable (public API) |
| `dc_*` metric name prefix | `src/monitoring/metrics/` | Stable per constitution |
| `Envelope<T>` shape | `src/messaging/envelope/` | Stable (cross-repo contract) |

The spin-off **does not** call into Cluster, Raft, or transport internals — those
are consumer concerns, not operator concerns.

---

## 8. Operator decision points

Before creating the repo (hub#1671), the operator must confirm:

1. **Name approved?** `dcore-control-plane` is the proposed name. Alternatives:
   `distributed-core-operator`, `dcore-platform`.

2. **publish-as-package gate** (hub#1669): Can `distributed-core` be published to
   npm (even as a private registry or GitHub Packages) before the spin-off is
   created? If not, a temporary `file:../distributed-core` path pin is acceptable
   for the scaffold phase, with a hard upgrade deadline before any real deployment.

3. **Dashboard in spin-off?** The dashboard and operator share a repo today. They
   could be separate (operator-only spin-off, dashboard stays in distributed-core
   until R8 is complete). This RFC bundles them for simplicity; if the operator
   prefers a later split, flag it.
