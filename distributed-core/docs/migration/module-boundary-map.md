# Module boundary map — `distributed-core` → `dcore-control-plane`

**Produced by:** hub#1670  
**Date:** 2026-05-06  
**Depends on:** hub#1668 (spin-off RFC accepted)  
**Gates:** hub#1671 (skeleton), hub#1672 (move), hub#1673–1675 (delete / update / constitution)

Each file or directory is assigned one disposition:

| Code | Meaning |
|------|---------|
| **STAYS** | Remains in `distributed-core` — public library surface |
| **MOVES** | Relocated (with git history) to `dcore-control-plane` |
| **DELETED** | Removed outright; replaced by K8s-native equivalent |

R-domain codes (from `docs/migration/parallel-infra-inventory.csv`):

| Code | K8s-native replacement area |
|------|-----------------------------|
| R1 | CRD API (Application, Workload, ClusterMember, ResourceClaim, AlertRule) |
| R2 | K8s core API (operator reconcile loop, topology, cluster-info) |
| R3 | Helm managed-service subcharts (Redis, SQS-equiv, locks) |
| R5 | K8s RBAC + ServiceAccount tokens |
| R6 | Prometheus TSDB + Alertmanager |
| R7 | K8s Deployment / Pod lifecycle + controller-runtime |
| R8 | Dashboard image + K8s watch streams |
| R9 | (reserved) |
| R10 | Terminal deletion — chaos-mesh / test-only scaffolding |

---

## 1. What MOVES to `dcore-control-plane`

These artifacts are K8s-native infrastructure, not library code.
They move **with git history** (`git filter-repo`) after hub#1671 creates
the skeleton repo.

| Path | Type | Notes |
|------|------|-------|
| `helm/distributed-core-crds/` | Helm chart | CRD definitions (R1); created at hub#1690 |
| `helm/distributed-core-dashboard/` | Helm chart | Dashboard SPA deployment (R8) |
| `dashboard/` | React SPA | Vite + React app served by the dashboard image (R8) |
| `Dockerfile.dashboard` | Docker image build | Produces the dashboard container image (R8) |
| `Dockerfile.dashboard.dockerignore` | Build artifact | Companion to Dockerfile.dashboard |
| `Tiltfile` | Local dev tooling | Stays as local dev tooling; copy to spin-off |
| `docs/spinoffs/dcore-control-plane-rfc.md` | Reference doc | RFC authored at hub#1668; seed for spin-off README |
| `docs/integration/spin-off.md` (if created) | Reference doc | Integration spec (hub#1594) |

> **Note:** `Dockerfile` (the library build image) and `k8s/` (cluster bootstrap
> manifests) stay in `distributed-core` until further review. Flag for operator
> if re-assessment is needed at hub#1672 time.

---

## 2. What STAYS in `distributed-core`

All public library primitives. These do **not** move and are not deprecated.

| Path | Domain | Notes |
|------|--------|-------|
| `src/cluster/` | Cluster, Gossip, Raft | Core distributed-systems primitive |
| `src/messaging/` | Envelope, Queue, PubSub | Core primitive; Envelope is a cross-repo contract |
| `src/monitoring/` | MetricsRegistry, Prometheus | Public API; `dc_*` prefix is a cross-repo contract |
| `src/applications/pipeline/` | Pipeline, PipelineModule | Core primitive |
| `src/transport/` | UDP/TCP transport | Core primitive |
| `src/placement/` | HashPlacement, ResourceRouter | Core primitive |
| `src/replication/` | HintedHandoffQueue | Core primitive |
| `src/common/` | LifecycleAware, shared types | Cross-cutting; no deprecation |
| `src/frontdoor/` | NodeHandle, createNode | Public API facade |
| `src/config/` | Config loading | Library configuration |
| `src/coordinators/` | Coordinator patterns | Core primitive |
| `src/crdt/` | CRDT types | Core primitive |
| `src/diagnostics/` | Diagnostics | Core primitive |
| `src/gateway/` | Gateway patterns | Core primitive |
| `src/geographic/` | Geographic routing | Core primitive |
| `src/gossip/` | Gossip protocol | Core primitive |
| `src/identity/` | Identity | Core primitive |
| `src/persistence/` | Persistence layer | Core primitive |
| `src/routing/` | Routing | Core primitive |
| `src/testing/` | Test utilities | Test support |
| `src/utils/` | Shared utilities (incl. `warnOnceDeprecated`) | Internal; `warnOnceDeprecated` not public |
| `src/types.ts` | Shared types | Internal |
| `src/index.ts` | Public exports | Must not re-export `controlplane` |
| `tests/` | All unit/integration tests | Tests own the same layer as their module |
| `package.json`, `tsconfig.json` | Build config | Stays in distributed-core |
| `README.md`, `CHANGELOG.md` | Docs | Stays; update to drop controlplane references |

---

## 3. What DELETED from `distributed-core`

All `src/controlplane/**` TypeScript files — 62 files, ~7,290 LOC.
None of these has consumer pull signal outside the control-plane subtree.
Deletion is **in-place** (no move); the code is replaced by K8s-native
alternatives in the spin-off repo or upstream K8s tooling.

The deletion sequence follows the deprecate-then-delete pattern:
1. Mark `@deprecated` + `warnOnceDeprecated()` (Phase B hub tasks)
2. Delete after one minor release (Phase C hub tasks)
3. Terminal: delete entire `src/controlplane/` directory (hub#1673)

### 3a. Phase B — currently open deprecation tasks

| File | LOC | R-domain | Replacement | Hub task |
|------|-----|----------|-------------|---------|
| `src/controlplane/api/ApiRouter.ts` | 103 | R2 | K8s API server (direct) | hub#1652 |
| `src/controlplane/realtime/WebSocketBroadcaster.ts` | 67 | R8 | K8s watch streams + SSE proxy | hub#1654 |
| `src/controlplane/ControlPlaneServer.ts` | 454 | R2 | Operator + dashboard image | hub#1656 |
| `src/controlplane/auth/TokenManager.ts` | 54 | R5 | K8s RBAC + SA tokens | hub#1663 |
| `src/controlplane/ControlPlaneConfig.ts` | 204 | R2+R3 | Helm values.yaml + kubeconfig | hub#1664 (related) |
| `src/controlplane/services/ManagedServiceOrchestrator.ts` | 114 | R3+R7 | Helm managed-service subcharts | hub#1642 |

### 3b. Already deprecated (Phase B done)

| File | Hub task |
|------|---------|
| `src/controlplane/metrics/MetricsAggregator.ts` | hub#1625 ✅ |
| `src/controlplane/metrics/MetricsTimeSeriesStore.ts` | hub#1627 ✅ |

### 3c. Phase C — deletion tasks (gated on Phase B + minor release)

| File / directory | Hub task |
|------------------|---------|
| `src/controlplane/api/**` (ApiRouter + 16 routes + middleware) | hub#1653 |
| `src/controlplane/realtime/WebSocketBroadcaster.ts` | hub#1655 |
| `src/controlplane/ControlPlaneServer.ts` + `ControlPlaneConfig.ts` + CLI | hub#1658 |
| `src/controlplane/auth/TokenManager.ts` + auth middleware | hub#1666 |
| `src/controlplane/services/ManagedServiceOrchestrator.ts` + redis/sqs/locks | hub#1643 |

### 3d. Remaining src/controlplane/** (deleted as part of R10 terminal cleanup)

These files are in-scope for the terminal `src/controlplane/` directory deletion
at hub#1673. They have no individual deprecation task because they have zero
consumers outside the subtree:

| Path | LOC | R-domain |
|------|-----|----------|
| `src/controlplane/index.ts` | 55 | R10 |
| `src/controlplane/api/middleware/auth.ts` | 25 | R5 |
| `src/controlplane/api/middleware/cors.ts` | 25 | R2 |
| `src/controlplane/api/validation.ts` | 70 | R2 |
| `src/controlplane/api/routes/*.ts` (16 files) | ~850 | R1/R2/R6/R7 |
| `src/controlplane/topology/TopologySnapshot.ts` | 169 | R2 |
| `src/controlplane/topology/TopologyDiff.ts` | 93 | R2 |
| `src/controlplane/consumers/AgentProtocol.ts` | 116 | R7 |
| `src/controlplane/consumers/ConsumerAgent.ts` | 230 | R7 |
| `src/controlplane/consumers/ConsumerRegistry.ts` | 142 | R7 |
| `src/controlplane/consumers/commands/*.ts` (4 files) | ~72 | R7 |
| `src/controlplane/agent/SidecarAgent.ts` | 297 | R7 |
| `src/controlplane/agent/ProcessManager.ts` | 113 | R7 |
| `src/controlplane/agent/DependencyManager.ts` | 75 | R7 |
| `src/controlplane/intelligence/PolicyEngine.ts` | 160 | R1 |
| `src/controlplane/intelligence/AnomalyDetector.ts` | 128 | R1 |
| `src/controlplane/intelligence/AutoScaler.ts` | 166 | R1+R7 |
| `src/controlplane/metrics/AlertHistory.ts` | 112 | R6 |
| `src/controlplane/operations/ChaosController.ts` | 132 | R10 |
| `src/controlplane/operations/ConfigController.ts` | 77 | R3 |
| `src/controlplane/operations/RebalanceController.ts` | 96 | R2 |
| `src/controlplane/operations/ScalingController.ts` | 93 | R1+R7 |
| `src/controlplane/resources/ResourceCatalog.ts` | 211 | R1 |
| `src/controlplane/resources/MockResourceProvider.ts` | 229 | R10 |
| `src/controlplane/resources/types.ts` | 58 | R1 |
| `src/controlplane/runbooks/RunbookEngine.ts` | 191 | R1 |
| `src/controlplane/runbooks/steps/*.ts` (4 files) | ~132 | R1 |
| `src/controlplane/services/redis/*.ts` (3 files) | ~591 | R7 |
| `src/controlplane/services/sqs/SqsHttpServer.ts` | 353 | R7 |
| `src/controlplane/services/locks/LockHttpServer.ts` | 306 | R7 |
| `src/controlplane/ui/serveStatic.ts` | 51 | R8 |

---

## 4. Internal consumers within distributed-core

Two TypeScript files in `src/cli/` import from `src/controlplane/` directly.
Both are on a removal / rewrite track:

| File | Imports | Disposition |
|------|---------|-------------|
| `src/cli/commands/dashboard.ts` | `ControlPlaneServer` | Remove with ControlPlaneServer (hub#1658) |
| `src/cli/commands/agent-sidecar.ts` | `SidecarAgent` | Remove with SidecarAgent (part of R10) |

These are the **only** cross-tree consumers. The ESLint `no-restricted-imports`
rule (hub#1620) and the import snapshot script (hub#1621) enforce that no new
cross-tree imports are added.

---

## 5. Checklist for hub#1672 (move step)

Before running `git filter-repo`:

- [ ] hub#1669 go/no-go resolved (publish-as-package) — docs/decisions/publish-as-package.md
- [ ] hub#1671 skeleton repo created and operator-approved
- [ ] All Phase B deprecation tasks done (ApiRouter, WebSocketBroadcaster, ControlPlaneServer, TokenManager, ManagedServiceOrchestrator)
- [ ] No new cross-tree imports (run `npm run check:imports`)
- [ ] Downstream consumers (websocket-gateway, live-video-streaming) notified via handoff

---

*Updated by hub#1670. Next update at hub#1672 (move) or when Phase B completes.*
