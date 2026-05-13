# Parallel-infra removal plan

> Generated from `docs/migration/archived/parallel-infra-inventory.csv` (hub#1618).
> Update this table when deprecation or removal commits land.

## Status legend

| Status | Meaning |
|--------|---------|
| `active` | In tree, no deprecation yet |
| `deprecated` | `@deprecated` JSDoc + `warnOnceDeprecated()` added; at least one minor cycle before delete |
| `deleted` | File removed from tree |

## File inventory

| File | LOC | R-domain | K8s replacement | Deprecation date | Removal date | Status |
|------|-----|----------|-----------------|-----------------|--------------|--------|
| src/controlplane/ControlPlaneServer.ts | 454 | R2 | K8s operator main-loop (controller-runtime) | — | — | active |
| src/controlplane/ControlPlaneConfig.ts | 204 | R2+R3 | Helm values.yaml + kubeconfig mount | — | — | active |
| src/controlplane/index.ts | 55 | R10 | deleted in terminal cleanup | — | — | active |
| src/controlplane/auth/TokenManager.ts | 54 | R5 | K8s RBAC + ServiceAccount tokens | — | — | active |
| src/controlplane/api/ApiRouter.ts | 103 | R2 | K8s Aggregated API Server | — | — | active |
| src/controlplane/api/middleware/auth.ts | 25 | R5 | K8s RBAC webhook / OPA admission | — | — | active |
| src/controlplane/api/middleware/cors.ts | 25 | R2 | Nginx ingress CORS headers | — | — | active |
| src/controlplane/api/validation.ts | 70 | R2 | CEL validation + Admission Webhooks | — | — | active |
| src/controlplane/api/routes/alerting.ts | 54 | R6 | Prometheus Alertmanager API | — | — | active |
| src/controlplane/api/routes/alerts.ts | 56 | R6 | Prometheus Alertmanager API | — | — | active |
| src/controlplane/api/routes/chaos.ts | 58 | R10 | chaos-mesh / LitmusChaos CRD API | — | — | active |
| src/controlplane/api/routes/cluster.ts | 28 | R2 | K8s cluster-info API | — | — | active |
| src/controlplane/api/routes/config.ts | 67 | R3 | Helm values / K8s ConfigMap API | — | — | active |
| src/controlplane/api/routes/consumers.ts | 115 | R7 | K8s Deployment + Pod API routes | — | — | active |
| src/controlplane/api/routes/health.ts | 15 | R2 | K8s liveness/readiness probes | — | — | active |
| src/controlplane/api/routes/introspection.ts | 64 | R2 | K8s apiserver /metrics + /readyz | — | — | active |
| src/controlplane/api/routes/metrics.ts | 55 | R6 | Prometheus /metrics scrape endpoint | — | — | active |
| src/controlplane/api/routes/nodes.ts | 53 | R2 | K8s Node API (v1.Node) | — | — | active |
| src/controlplane/api/routes/operations.ts | 86 | R7 | K8s operator reconcile API | — | — | active |
| src/controlplane/api/routes/policies.ts | 74 | R1 | Policy CRD (core.distributed.dev/v1alpha1) | — | — | active |
| src/controlplane/api/routes/resources.ts | 156 | R1 | ResourceClaim + ResourceClass CRD API | — | — | active |
| src/controlplane/api/routes/runbooks.ts | 73 | R1 | Runbook + RunbookExecution CRD API | — | — | active |
| src/controlplane/api/routes/services.ts | 56 | R7 | K8s managed service operators | — | — | active |
| src/controlplane/api/routes/topology.ts | 45 | R2 | K8s Node + Zone topology labels API | — | — | active |
| src/controlplane/topology/TopologySnapshot.ts | 169 | R2 | K8s Node labels + informer-based snapshot | — | — | active |
| src/controlplane/topology/TopologyDiff.ts | 93 | R2 | K8s watch stream delta (informer callbacks) | — | — | active |
| src/controlplane/consumers/AgentProtocol.ts | 116 | R7 | K8s watch API + controller-runtime protocol | — | — | active |
| src/controlplane/consumers/ConsumerAgent.ts | 230 | R7 | K8s controller (controller-runtime) | — | — | active |
| src/controlplane/consumers/ConsumerRegistry.ts | 142 | R7 | K8s Informer + Lister | — | — | active |
| src/controlplane/consumers/commands/HealthCheckCommand.ts | 8 | R7 | K8s Pod readiness probe | — | — | active |
| src/controlplane/consumers/commands/RestartCommand.ts | 18 | R7 | K8s Pod deletion (rolling restart) | — | — | active |
| src/controlplane/consumers/commands/ScaleCommand.ts | 20 | R7 | K8s HPA / kubectl scale | — | — | active |
| src/controlplane/consumers/commands/UpdateDependencyCommand.ts | 26 | R7 | K8s image tag mutation (Deployment patch) | — | — | active |
| src/controlplane/agent/SidecarAgent.ts | 297 | R7 | K8s sidecar container + init container | — | — | active |
| src/controlplane/agent/ProcessManager.ts | 113 | R7 | K8s Pod lifecycle hooks + init containers | — | — | active |
| src/controlplane/agent/DependencyManager.ts | 75 | R7 | K8s init containers + readiness gates | — | — | active |
| src/controlplane/intelligence/PolicyEngine.ts | 160 | R1 | Policy CRD + OPA/Gatekeeper admission | — | — | active |
| src/controlplane/intelligence/AnomalyDetector.ts | 128 | R1 | AnomalyRule CRD + Prometheus anomaly rules | — | — | active |
| src/controlplane/intelligence/AutoScaler.ts | 166 | R1+R7 | ScalingPolicy CRD + K8s HPA/VPA | — | — | active |
| src/controlplane/metrics/MetricsTimeSeriesStore.ts | 163 | R6 | Prometheus / VictoriaMetrics TSDB | — | — | active |
| src/controlplane/metrics/MetricsAggregator.ts | 162 | R6 | Prometheus recording rules + Grafana | — | — | active |
| src/controlplane/metrics/AlertHistory.ts | 112 | R6 | Prometheus Alertmanager + Alert CRD | — | — | active |
| src/controlplane/operations/ChaosController.ts | 132 | R10 | chaos-mesh / LitmusChaos CRDs | — | — | active |
| src/controlplane/operations/ConfigController.ts | 77 | R3 | K8s ConfigMap + Helm release values | — | — | active |
| src/controlplane/operations/RebalanceController.ts | 96 | R2 | K8s reconcile loop (Deployment replicas) | — | — | active |
| src/controlplane/operations/ScalingController.ts | 93 | R1+R7 | ScalingPolicy CRD + K8s HPA | — | — | active |
| src/controlplane/realtime/WebSocketBroadcaster.ts | 67 | R8 | K8s watch streams + SSE proxy | — | — | active |
| src/controlplane/resources/ResourceCatalog.ts | 211 | R1 | K8s informer cache (CRDs) | — | — | active |
| src/controlplane/resources/MockResourceProvider.ts | 229 | R10 | test-only scaffold (deleted with subtree) | — | — | active |
| src/controlplane/resources/types.ts | 58 | R1 | Application + ResourceClaim + ResourceClass CRDs | — | — | active |
| src/controlplane/runbooks/RunbookEngine.ts | 191 | R1 | Runbook + RunbookExecution CRDs + K8s Job | — | — | active |
| src/controlplane/runbooks/steps/ConditionalStep.ts | 36 | R1 | RunbookExecution step type (CEL condition) | — | — | active |
| src/controlplane/runbooks/steps/RebalanceStep.ts | 27 | R1 | RunbookExecution step type (Deployment patch) | — | — | active |
| src/controlplane/runbooks/steps/ScaleStep.ts | 54 | R1 | ScaleWorkloadStep (hub#1544) — patches Workload.spec.replicas | src/controlplane/operator/reconcilers/ScaleWorkloadStep.ts | hub#1544 | done |
| src/controlplane/runbooks/steps/WaitStep.ts | 15 | R1 | RunbookExecution step type (condition poll) | — | — | active |
| src/controlplane/services/ManagedServiceOrchestrator.ts | 114 | R3+R7 | Helm charts + K8s operators | — | — | active |
| src/controlplane/services/redis/RedisServer.ts | 428 | R7 | Redis Operator / Bitnami Helm chart | — | — | active |
| src/controlplane/services/redis/RespParser.ts | 119 | R7 | ioredis / node-redis client library | — | — | active |
| src/controlplane/services/redis/RespSerializer.ts | 44 | R7 | ioredis / node-redis client library | — | — | active |
| src/controlplane/services/sqs/SqsHttpServer.ts | 353 | R7 | AWS SQS / sqs-equivalent operator (hub#76) | — | — | active |
| src/controlplane/services/locks/LockHttpServer.ts | 306 | R7 | RedisLockProvider (hub#1547) + redis-bitnami ResourceClaim | src/cluster/locks/RedisLockProvider.ts | hub#1547 | done |
| src/controlplane/ui/serveStatic.ts | 51 | R8 | Nginx ingress static serve | — | — | active |

**Total:** 62 files, ~7,290 LOC

## Internal consumers requiring migration before deletion

| Consumer file | Imports from controlplane | Migration path |
|--------------|--------------------------|----------------|
| src/cli/commands/dashboard.ts | ControlPlaneServer | Remove after R8 dashboard-pod ships; `dcore dashboard` CLI deleted |
| src/cli/commands/agent-sidecar.ts | SidecarAgent | Remove after R7 Pod spec ships; `dcore agent-sidecar` CLI deleted |

## Update process

When a file moves from `active` → `deprecated`:
1. Add `@deprecated` JSDoc to every exported symbol in the file.
2. Add `warnOnceDeprecated(symbolName, hint)` call at the start of any constructor or factory function.
3. Record the deprecation date in this table.
4. Set removal date to the next minor version after the deprecation minor.
5. Send `create_handoff` to affected consumers per the CRD trigger rule (see `CONTRIBUTING.md`).

When a file moves from `deprecated` → `deleted`:
1. Remove the file.
2. Remove all re-exports from `src/controlplane/index.ts`.
3. Update status to `deleted` here, or strike the row entirely.
4. Bump the minor version and tag.
