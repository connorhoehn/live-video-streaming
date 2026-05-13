# K8s control-plane overnight backlog

**Generated:** 2026-05-05
**Scope:** Operator-dispatched refactor of `src/controlplane/` toward a Kubernetes-native operator + CRDs + dashboard. Eventually lifts out into a spin-off repo (`dcore-control-plane`).
**Framing:** Use real K8s as the runtime. Use K8s ideals (declarative spec/status, reconciliation, watch streams, owner refs, finalizers) as the design grammar. Do NOT reimplement apiserver/etcd/scheduler/kubelet in TypeScript. Inside distributed-core (the library), use native primitives only — no parallel infra.
**Constitution stance:** Constitution stays intact (library-only). This work is operator-dispatched, exempt from self-driven daily caps. Anything not exported from `src/index.ts` is implicitly internal and removable without deprecation cycle. CLI surfaces (`dcore agent-sidecar`, `dcore dashboard`) and `controlplane/index.ts` re-exports DO require deprecation + handoff.

---

## Domain inventory

| ID | Domain | Tag | Tasks | Owner R# |
|----|--------|-----|-------|----------|
| R1 | CRDs & resource schemas | `k8s-crds` | ~30 | foundation |
| R2 | Operator implementation | `k8s-operator` | ~32 | foundation |
| R3 | Helm charts + deployment | `k8s-helm` | ~38 | foundation |
| R4 | distributed-core nodes on K8s | `k8s-deploy-pattern` | ~30 | library-side |
| R5 | Auth + RBAC (K8s-native) | `k8s-auth` | 30 | foundation |
| R6 | Observability (Prom + Events + audit) | `k8s-obs` | ~47 | cross-cutting |
| R7 | Workload lifecycle (Pods replace ProcessMgr) | `k8s-workloads` | 32 | replacement |
| R8 | Dashboard ↔ K8s API | `k8s-dashboard` | 28 | replacement |
| R9 | Local dev + spin-off integration spec | `k8s-devx` | 30 | spin-off |
| R10 | Parallel-infra removal + lift-out | `k8s-cleanup` | ~60 | terminal |
| **Total** | | | **~357** | |

## Cross-domain dependency order

```
Foundation:  R1 (CRDs) ──► R2 (operator) ──► R3 (helm) ──► R5 (RBAC)
                  │              │              │
                  └──► R7 (workloads) ◄──┘     R6 (obs) ◄──┘
                  │                              │
                  └──► R8 (dashboard) ◄──────────┘
                                │
                  R4 (deploy patterns) — runs in parallel with R1-R8
                  R9 (devx) — coalesces around R3/R7/R8 outputs
                  R10 (cleanup) — gated on each R-task landing
```

**Recommended overnight ordering:** Phase-0 of R1 + R2 + R3 + R5 in parallel (foundational scaffolds, no cross-deps). Then per-CRD work R1→R2→R7→R8. R6 and R9 stay opportunistic. R10 fires only after replacements are green.

---

## Task format

```
- [P1|P2|P3] [k8s-<tag>] Title (≤100 chars) — description. Deps: <hub# or none>. Effort: S|M|L.
```

Tasks are claimable independently unless explicit deps. Effort: S = ≤1 day, M = 2-4 days, L = ≥1 week. Mark cross-repo work clearly with `[CROSS-REPO]`.

---

# R1 — CRDs and resource schemas (k8s-crds)

**Approach.** Lift each ad-hoc TS interface (`ResourceInstance`, `Application`, `AlertRule`, `RunbookDefinition`, `ScalingRecommendation`, `Policy`, `Anomaly`) into a CustomResourceDefinition with declarative `spec` (desired) and reconciler-owned `status` (observed). K8s gives us a free apiserver: kubectl, RBAC, audit, watch, admission come for free. Don't redefine K8s built-ins (ConfigMap, Secret, ServiceAccount, Role, Lease, Event) — alerts evaluate as core/v1.Event first; only durable rules become CRDs. Group: `core.distributed.dev`. Ship `v1alpha1` first with structural schemas + CEL validation, status subresource, scale subresource on Workload/ScalingPolicy. Conversion webhook scaffolding in v1alpha1→v1beta1→v1 path.

## Phase 1 — Foundation, codegen, group naming

- [P1] [k8s-crds] Decide and document API group `core.distributed.dev` and version policy — Lock the API group, naming conventions, deprecation cadence, and `v1alpha1 → v1beta1 → v1` promotion criteria in `docs/crds/api-group.md`. Deps: none. Effort: S.
- [P1] [k8s-crds] Create `crds/` directory layout and ownership manifest — Standard structure: `crds/<group>/<kind>_types.ts`, `crds/<group>/<kind>.yaml`, `crds/_shared/`, `crds/conversion/`. Deps: none. Effort: S.
- [P1] [k8s-crds] Pick CRD authoring stack: TS source-of-truth via `zod-to-json-schema` + emitter — Author types in TS (single source for operator + dashboard), generate OpenAPIv3 + YAML manifests. Deps: none. Effort: M.
- [P1] [k8s-crds] Implement `crd-gen` build script (TS schemas → CRD YAML + d.ts) — Walk `crds/**/*_types.ts`, emit per-kind CRD YAML with structural schema, printer cols, subresources. Deps: tooling task. Effort: M.
- [P1] [k8s-crds] Define shared metadata helpers (`ConditionsArray`, `ObservedGeneration`, `Phase` enums) — Reusable schema fragments matching K8s convention (`status.conditions[]`, `lastTransitionTime`, `reason`, `message`). Deps: codegen. Effort: S.
- [P2] [k8s-crds] Stand up conversion-webhook scaffolding (no-op identity converter) — TS HTTP handler at `/convert` returning input unchanged for v1alpha1; future versions plug in field mappers. Deps: codegen. Effort: M.
- [P2] [k8s-crds] Add CRD lint suite (kubeconform + custom rules) in CI — Validates emitted YAML against K8s 1.29+, enforces required fields. Deps: codegen. Effort: S.

## Phase 2 — Core resource hierarchy CRDs

- [P1] [k8s-crds] Define `Application` CRD (cluster-scoped) — Logical grouping: `spec.environment`, `spec.owner`, `spec.namespaceSelector`. `status.workloadCount`, `status.resourceClaimCount`, `status.conditions`. Replaces `Application` type in `resources/types.ts`. Deps: phase 1. Effort: M.
- [P1] [k8s-crds] Define `Workload` CRD (namespaced) — `spec.image`, `spec.replicas`, `spec.resources` (ResourceClaim refs), `spec.env`, `spec.ports`, `spec.applicationRef`. `status.readyReplicas`, `status.deploymentRef`, `status.serviceRef`. `scale` subresource. Deps: Application. Effort: L.
- [P1] [k8s-crds] Define `ResourceClass` CRD (cluster-scoped) — Analogous to StorageClass: `spec.provisioner`, `spec.parameters`, `spec.reclaimPolicy`, `spec.allowedSizes`. Deps: phase 1. Effort: M.
- [P1] [k8s-crds] Define `ResourceClaim` CRD (namespaced) — Replaces `ResourceInstance`: `spec.kind`, `spec.size`, `spec.config`, `spec.resourceClassName`, `spec.consumers[]`. Status: `phase`, `connectionSecretRef`, `endpoints[]`, `metrics`, `conditions`. Deps: ResourceClass. Effort: L.
- [P1] [k8s-crds] Add printer columns + shortNames for Application/Workload/ResourceClaim — `app`, `wl`, `rc` shortnames; columns: Phase, Age, Class, Size, Replicas. Deps: above CRDs. Effort: S.
- [P2] [k8s-crds] Document `connectionString` → `connectionSecretRef` migration — Connection strings move into K8s Secrets; CRD only references the Secret name. Deps: ResourceClaim. Effort: S.
- [P2] [k8s-crds] Define `ResourceClaim` validating admission (CEL) — Enforces immutable `spec.kind`, valid size enum, `consumers` only ServiceAccount refs in same Application. Deps: ResourceClaim. Effort: M.
- [P3] [k8s-crds] Decide: ClusterMember CRD vs derived from Pod/Endpoints/Lease — Recommendation: do NOT create CRD; reconcile distributed-core peer state into a Lease per node + status field on ResourceClaim of kind RaftGroup. Deps: ResourceClaim. Effort: S.

## Phase 3 — Observability, alerts, anomaly, policy CRDs

- [P1] [k8s-crds] Define `AlertRule` CRD (namespaced) — `spec.severity`, `spec.category`, `spec.source`, `spec.condition`, `spec.routing` (webhookRef → Secret, runbookRef). Status: `lastEvaluated`, `firingCount`. Deps: phase 2. Effort: M.
- [P1] [k8s-crds] Decide: `Alert` CRD vs `core/v1.Event` — Recommendation: emit transient firings as Events (auto-GC, kubectl-native); only persistent acknowledged alerts become a CRD. Deps: AlertRule. Effort: S.
- [P2] [k8s-crds] Define `Alert` CRD (namespaced, optional persistence layer) — Captures acknowledged/silenced alerts. Deps: AlertRule decision. Effort: M.
- [P2] [k8s-crds] Define `AnomalyRule` CRD (namespaced) — `spec.metricSelector`, `spec.algorithm` (zscore/ewma/iqr), `spec.window`, `spec.minZScore`. Deps: AlertRule. Effort: M.
- [P2] [k8s-crds] Define `Policy` CRD (namespaced) — Threshold rules: `spec.metric`, `spec.operator`, `spec.threshold`, `spec.duration`, `spec.action`. Deps: AlertRule. Effort: M.
- [P2] [k8s-crds] Define `PolicyExecution` CRD (namespaced) — Audit record per policy fire. Deps: Policy. Effort: S.

## Phase 4 — Runbooks and scaling CRDs

- [P1] [k8s-crds] Define `Runbook` CRD (namespaced) — Replaces `RunbookDefinition`: `spec.steps[]`, `spec.parameters`. Use OneOf in OpenAPI to constrain step shapes. Deps: phase 3. Effort: L.
- [P1] [k8s-crds] Define `RunbookExecution` CRD (namespaced) — Job-like: `spec.runbookRef`, `spec.inputs`, `spec.triggerSource`. Status: phase, currentStep, stepResults[], startedAt, completedAt. Deps: Runbook. Effort: L.
- [P2] [k8s-crds] Document runbook step type registry as OpenAPI discriminator — Each `step.type` gets typed params schema. Deps: Runbook. Effort: M.
- [P1] [k8s-crds] Define `ScalingPolicy` CRD (namespaced) — HPA-shaped, distributed-core-aware: `spec.targetRef`, `spec.minReplicas`, `spec.maxReplicas`, `spec.metrics[]`, `spec.behavior`. Deps: Workload, ResourceClaim. Effort: L.
- [P2] [k8s-crds] Add `scale` subresource to Workload + ScalingPolicy targets — Enables `kubectl scale` and standard HPA integration. Deps: ScalingPolicy. Effort: S.
- [P3] [k8s-crds] Define `ConsumerGroup` CRD (namespaced) for SQS-style consumers — `spec.queueRef`, `spec.members[]`, `spec.partitionStrategy`. Only ship if R7 confirms sqs-equivalent needs it. Deps: ResourceClaim. Effort: M.

## Phase 5 — Conversion, validation, packaging

- [P2] [k8s-crds] Wire conversion webhook into all CRDs (still identity for v1alpha1) — Pre-wire `caBundle` plumbing now. Deps: phase 1 webhook scaffold. Effort: M.
- [P2] [k8s-crds] Add field-level deprecation annotations and `// +deprecated` codegen markers — Allows future renames with warning headers. Deps: codegen. Effort: S.
- [P2] [k8s-crds] Publish CRDs as a Helm subchart `helm/distributed-core-crds/` — Separate chart so CRDs install ahead of operator. Deps: all CRDs. Effort: M.
- [P2] [k8s-crds] Generate TS types from CRD YAML for operator + dashboard import — Round-trip: TS → YAML → TS so consumers cannot drift from cluster schema. Deps: codegen. Effort: M.
- [P3] [k8s-crds] Add CRD schema fixtures + golden tests under `tests/crds/` — Per-kind sample manifests asserted to validate, plus negative cases. Deps: codegen + lint. Effort: M.
- [P3] [k8s-crds] Register CRD JSON schemas in `src/registry/` (or propose thin schema export module) — Deps: codegen. Effort: S.
- [P3] [k8s-crds] Write migration doc: MockResourceProvider state → ResourceClaim manifests — Step-by-step for porting seeded apps/resources to declarative YAML. Deps: ResourceClaim, Application. Effort: S.
- [P3] [k8s-crds] Document categories (`distributed-core`, `dcore-ops`) — Enables `kubectl get distributed-core` to list everything. Deps: all CRDs. Effort: S.

---

# R2 — The Kubernetes operator (k8s-operator)

**Approach.** TypeScript with `@kubernetes/client-node`. Justification: monorepo is fully TS — distributed-core, dashboard, controlplane share types/lint/build/test. Go fragments the skill set, doubles CI complexity, forces duplicate CRD type definitions. `@kubernetes/client-node` provides watch/informer + Lease-based leader election. Reconcile/workqueue patterns are ~300 lines of well-understood code. Single binary `dcore-operator`. A `Manager` owns: shared client pool, shared informer factory, Lease-backed leader election, /metrics + /healthz HTTP server, N `Controller` instances. Each controller has its own rate-limited workqueue + reconcile + owned-resource informers. Reconcile is idempotent and level-triggered. Operator at `src/controlplane/operator/` with no imports from `controlplane/api/` or `ProcessManager` — those are doomed parallel infra.

## Phase 0 — Decisions and scaffold

- [P1] [k8s-operator] ADR: TypeScript + @kubernetes/client-node for operator — Record language decision, list rejected alternatives (Go controller-runtime, Rust kube-rs), spell out informer/workqueue build cost. Deps: none. Effort: S.
- [P1] [k8s-operator] Create `src/controlplane/operator/` package skeleton — New folder with package.json boundary file, tsconfig.json extends, index.ts entry, README stating lift-out plan. Deps: ADR. Effort: S.
- [P1] [k8s-operator] Add `@kubernetes/client-node` and `prom-client` peer alignment — Add deps, pin versions, document why we use the official client. Deps: skeleton. Effort: S.
- [P1] [k8s-operator] Operator binary entry `cmd/operator.ts` with config loading — Load namespace (downward API), kubeconfig (in-cluster vs `~/.kube/config`), log level, leader-election flags. Deps: skeleton. Effort: S.
- [P1] [k8s-operator] Implement `Manager` class — Owns client set, signal handlers (SIGTERM → graceful shutdown), starts informer factory, runs leader-election gate, registers controllers. Deps: entry. Effort: M.
- [P1] [k8s-operator] Implement leader election via `coordination.k8s.io/v1.Lease` — Acquire lease `dcore-operator-leader` in operator namespace, renew at 2/3 of leaseDurationSeconds. Do NOT use distributed-core LeaderElection. Deps: Manager. Effort: M.
- [P1] [k8s-operator] Shared informer factory with typed cache — Wrap `makeInformer` per (GVK, namespace), dedupe identical watches, expose `getByKey()` and event handlers. Deps: Manager. Effort: L.
- [P1] [k8s-operator] Rate-limited workqueue primitive — Per-controller queue keyed by `namespace/name`, exponential backoff on requeue, dedup pending keys. Deps: skeleton. Effort: M.
- [P1] [k8s-operator] `Controller` base class with reconcile contract — `reconcile(req): Promise<{requeue?, requeueAfter?}>`, automatic enqueue on watched-resource events. Deps: workqueue, informer factory. Effort: M.
- [P1] [k8s-operator] Operator `/metrics` HTTP server — Serve Prometheus via existing `formatPrometheus`; expose reconcile counters, queue depth, leader status, watch errors. Deps: Manager. Effort: S.
- [P1] [k8s-operator] Operator `/healthz` and `/readyz` — Liveness = process up + leader-election thread alive; readiness = informer caches synced. Deps: Manager. Effort: S.
- [P2] [k8s-operator] Structured logging with reconcile correlation IDs — JSON logs tagged with controller, namespace/name, reconcileId, latency. Deps: Controller base. Effort: S.

## Phase 1 — Test infrastructure

- [P1] [k8s-operator] envtest harness using kind or `setup-envtest` binary — Spin a real apiserver+etcd in-process for integration tests; CI-cacheable; gated behind `OPERATOR_E2E=1`. Deps: skeleton. Effort: L.
- [P1] [k8s-operator] Fake clock + deterministic reconcile test helper — `reconcileOnce(controller, key)` injecting fake clock; assert observed object state and emitted events. Deps: Controller base. Effort: M.
- [P2] [k8s-operator] CRD install helper for tests — Apply CRD YAML from R1 into envtest apiserver before suite, tear down after. Deps: envtest, R1 CRDs. Effort: S.

## Phase 2 — Per-CRD controllers (foundational)

- [P1] [k8s-operator] ApplicationController — namespace + ServiceAccount lifecycle — Reconcile Application CR: ensure namespace exists with labels, create default ServiceAccount, set owner ref; finalizer drains child Workloads before deletion. Deps: Controller base, R1 Application CRD. Effort: M.
- [P1] [k8s-operator] WorkloadController — translate spec to Deployment/StatefulSet/Service — Owns Deployment OR StatefulSet (per spec.kind) plus Service; uses owner refs for cascade delete. Deps: ApplicationController, R7 spec. Effort: L.
- [P1] [k8s-operator] WorkloadController status subresource — Project Deployment availableReplicas, conditions, latest pod errors into Workload.status. Deps: WorkloadController. Effort: M.
- [P1] [k8s-operator] ResourceClaimController — provision real primitives — Translate ResourceClaim into actual K8s objects (StatefulSet for queue, ConfigMap+Service for cache); deletes MockResourceProvider from API path. Deps: Controller base, R1 ResourceClaim CRD. Effort: L.
- [P2] [k8s-operator] ResourceClaim finalizer for graceful drain — Block deletion until consumers detach; emit Event `DrainPending` with consumer list. Deps: ResourceClaimController. Effort: M.

## Phase 3 — Per-CRD controllers (alerting and policy)

- [P2] [k8s-operator] AlertRuleController — Watches AlertRule CRs; subscribes to metrics stream; on threshold breach emits core/v1.Event with reason `AlertFiring`. Deps: Controller base, R6 metrics surface. Effort: L.
- [P2] [k8s-operator] AnomalyRuleController — Same shape as AlertRule but invokes anomaly detector; emits Event reason `AnomalyDetected`. Deps: AlertRuleController. Effort: M.
- [P2] [k8s-operator] PolicyController — Reconciles Policy CR into compiled rule cache keyed by trigger; no side effects, only readiness for PolicyExecution. Deps: Controller base, R1 Policy CRD. Effort: M.
- [P2] [k8s-operator] PolicyExecutionController — Watches PolicyExecution CRs (created by alert/anomaly events); evaluates referenced Policy. Deps: PolicyController. Effort: M.
- [P2] [k8s-operator] RunbookController — Validates and indexes Runbook CRs — Parses step DSL (reusing existing runbooks/steps/), surfaces parse errors via status.conditions. Deps: Controller base, R1 Runbook CRD. Effort: M.
- [P2] [k8s-operator] RunbookExecutionController — runs steps as K8s Jobs — Each step → a batch/v1.Job; controller watches Job completion, advances state machine. Deps: RunbookController. Effort: L.
- [P3] [k8s-operator] RunbookExecution timeout + cancellation — Honors spec.timeoutSeconds, deletes pending Jobs on cancel. Deps: RunbookExecutionController. Effort: M.

## Phase 4 — Scaling and operations

- [P2] [k8s-operator] ScalingPolicyController — manual replica updates — For ScalingPolicy{mode: manual} patches Deployment.spec.replicas on referenced Workload. Deps: WorkloadController, R1 ScalingPolicy CRD. Effort: M.
- [P2] [k8s-operator] ScalingPolicyController — HPA mode — For ScalingPolicy{mode: hpa} creates/updates autoscaling/v2.HorizontalPodAutoscaler owned by the policy. Deps: ScalingPolicy manual mode. Effort: M.
- [P3] [k8s-operator] ScalingPolicyController — custom-metrics adapter docs — Document required external.metrics.k8s.io adapter for non-CPU/memory triggers. Deps: HPA mode. Effort: S.

## Phase 5 — Cross-cutting hardening

- [P2] [k8s-operator] Event recorder utility — Wraps core/v1.Event creation with dedup window (1/min for identical reason+object). Deps: Manager. Effort: S.
- [P2] [k8s-operator] Owner-ref helper + cascade-delete tests — Helper sets metadata.ownerReferences with controller:true, blockOwnerDeletion:true; envtest verifies child cleanup. Deps: envtest. Effort: S.
- [P2] [k8s-operator] Finalizer helper + standard finalizer name registry — `dcore.io/<kind>-finalizer` constants; helper add/remove pattern. Deps: Controller base. Effort: S.
- [P2] [k8s-operator] Per-controller reconcile metrics — `dcore_reconcile_total{controller, result}`, `dcore_reconcile_duration_seconds`, `dcore_workqueue_depth{controller}`. Deps: /metrics server. Effort: S.
- [P2] [k8s-operator] RBAC manifest for operator ServiceAccount — ClusterRole granting watch/list/patch on all CRDs + create/update on Deployment/StatefulSet/Service/Job/HPA/Event/Lease. Deps: all controllers. Effort: M.
- [P3] [k8s-operator] Webhook scaffold deferred — Note in ADR — Validating/mutating webhooks deferred to post-MVP; CRD x-kubernetes-validations covers initial validation needs. Deps: ADR. Effort: S.
- [P3] [k8s-operator] Operator chart integration into Helm — Add operator-deployment.yaml, operator-rbac.yaml, operator-lease-role.yaml; Tiltfile docker_build for operator image. Deps: RBAC manifest. Effort: M.
- [P3] [k8s-operator] Lift-out plan doc — Concrete checklist for extracting `src/controlplane/operator/` to standalone repo: dep boundary check, CRD types package, release pipeline. Deps: skeleton, all controllers. Effort: S.
- [P3] [k8s-operator] Migration: delete MockResourceProvider and ProcessManager from API path — Once ResourceClaim+Workload controllers are green in envtest, remove parallel infra. Deps: ResourceClaimController, WorkloadController. Effort: M.

---

# R3 — Helm charts + deployment manifests (k8s-helm)

**Approach.** Current `helm/distributed-core-dashboard/` is a single monolithic chart with Deployment + Service that embeds operator/control-plane logic in the dashboard image. Split into four: a CRD-only chart (cluster-admin owned, lifecycle-decoupled), an operator chart (Deployment + RBAC + leader election + /metrics), a dashboard chart (UI Deployment + Service + Ingress), and an umbrella chart that pulls them together. Existing `Dockerfile.dashboard` stays; new `Dockerfile.operator` for the operator binary. CRDs installable independently with Helm hooks for upgrade safety. RBAC content from R5; we own scaffolding. Multi-arch builds (amd64 + arm64) for Tilt+Colima on Apple Silicon. kustomize alternative under `deploy/kustomize/`.

## Phase 1 — Foundation: chart split & skeletons

- [P1] [k8s-helm] Create `helm/` parent dir layout for four charts — Establish `helm/{distributed-core-crds,distributed-core-operator,distributed-core-dashboard,distributed-core}/` with placeholder Chart.yaml per chart. Deps: none. Effort: S.
- [P1] [k8s-helm] Scaffold `distributed-core-crds` chart skeleton — Chart.yaml (type=application, version 0.1.0), empty templates/, values.yaml with `crds.keep: true` toggle, NOTES.txt, README.md. Deps: parent layout. Effort: S.
- [P1] [k8s-helm] Scaffold `distributed-core-operator` chart skeleton — Chart.yaml, values.yaml with image/replicaCount/leaderElection/logLevel keys, empty templates/{deployment,serviceaccount,role,rolebinding,service,_helpers.tpl}.yaml. Deps: parent layout. Effort: M.
- [P1] [k8s-helm] Scaffold `distributed-core-dashboard` v2 chart skeleton — Replace existing chart in place: keep Chart.yaml name, bump to 0.2.0, add templates/_helpers.tpl, ingress.yaml, serviceaccount.yaml. Deps: parent layout. Effort: M.
- [P1] [k8s-helm] Scaffold `distributed-core` umbrella chart — Chart.yaml declaring three subchart dependencies with version pins and condition flags. Deps: three skeletons. Effort: M.
- [P1] [k8s-helm] Add shared `_helpers.tpl` per chart — Define chart.fullname, chart.labels, chart.selectorLabels, chart.serviceAccountName template helpers. Deps: skeletons. Effort: S.

## Phase 2 — Operator chart manifests

- [P1] [k8s-helm] Operator Deployment template — Single-replica Deployment by default, templated image+tag, env from values, securityContext (runAsNonRoot, readOnlyRootFilesystem), liveness/readiness probes against /healthz and /readyz. Deps: operator skeleton. Effort: M.
- [P1] [k8s-helm] Operator ServiceAccount template — Dedicated SA `distributed-core-operator` with automountServiceAccountToken: true. Annotations passthrough for IRSA/Workload Identity. Deps: operator skeleton. Effort: S.
- [P1] [k8s-helm] Operator ClusterRole + ClusterRoleBinding scaffolding — Empty rule list with TODO marker for R5 to populate; binding wires SA to ClusterRole. Toggle `rbac.create`. Deps: operator SA. Effort: M.
- [P2] [k8s-helm] Operator Role + RoleBinding (namespaced fallback) — Optional namespaced-only mode for restricted clusters via `rbac.scope: namespace`. Deps: ClusterRole scaffolding. Effort: M.
- [P1] [k8s-helm] Operator Service for /metrics — ClusterIP Service exposing port 8080 named `metrics`, plus port 8081 named `health`. Annotations for Prometheus scraping. Deps: operator Deployment. Effort: S.
- [P2] [k8s-helm] Operator ServiceMonitor template (optional) — `monitoring.serviceMonitor.enabled` flag; emits prometheus-operator ServiceMonitor when CRD present. Deps: operator Service. Effort: S.
- [P2] [k8s-helm] Operator leader-election Lease config — Values keys leaderElection.enabled, leaseDuration, renewDeadline; passed via env or args. Deps: operator Deployment. Effort: S.
- [P2] [k8s-helm] Operator PodDisruptionBudget template — `pdb.enabled: true` default; minAvailable: 1 so single-replica operator can drain cleanly. Deps: operator Deployment. Effort: S.

## Phase 3 — Dashboard chart manifests

- [P1] [k8s-helm] Migrate existing dashboard Deployment template — Move templates into v2 chart, refactor to use _helpers.tpl labels, drop control-plane env vars, add `DCORE_OPERATOR_ENDPOINT` env. Deps: dashboard skeleton. Effort: M.
- [P1] [k8s-helm] Dashboard Ingress template — `ingress.enabled` flag; supports ingressClassName, TLS list, host+path rules; templated annotations for cert-manager / nginx. Deps: dashboard Deployment. Effort: M.
- [P2] [k8s-helm] Dashboard ConfigMap for runtime config — Renders dashboard-side runtime JSON (operator endpoint, feature flags, auth mode) mounted at /app/config/runtime.json. Deps: dashboard Deployment. Effort: M.
- [P2] [k8s-helm] Dashboard auth Secret reference — Values auth.existingSecret vs auth.tokenSecret literal. Deps: dashboard ConfigMap. Effort: S.
- [P3] [k8s-helm] Dashboard HPA template — `autoscaling.enabled: false` default; CPU + memory targets templated. Deps: dashboard Deployment. Effort: S.

## Phase 4 — CRD chart, hooks, upgrade safety

- [P1] [k8s-helm] CRD chart templates/ population strategy — Document that CRDs live as plain manifests under templates/ (NOT crds/) so Helm tracks ownership, with `helm.sh/resource-policy: keep` annotation. Deps: CRDs from R2. Effort: S.
- [P1] [k8s-helm] Pre-install / pre-upgrade Helm hook for CRD validation — Job-based hook that runs `kubectl explain` against new CRDs before upgrading. Deps: CRD chart. Effort: M.
- [P2] [k8s-helm] CRD conversion webhook scaffolding (placeholder) — Template `conversionWebhook.enabled` flag with Service + caBundle injection annotation for cert-manager; off by default. Deps: CRD chart. Effort: M.
- [P2] [k8s-helm] Umbrella chart CRD ordering via hook-weight — Ensure CRDs install before operator via Helm dependencies and --wait semantics. Deps: umbrella + CRD chart. Effort: S.

## Phase 5 — Cross-cutting policy & security

- [P2] [k8s-helm] NetworkPolicy templates per chart — Operator: ingress from dashboard + Prometheus, egress to kube-apiserver. Dashboard: ingress from Ingress controller, egress to operator Service. Deps: operator Service, dashboard Service. Effort: M.
- [P2] [k8s-helm] PodSecurity-compliant securityContext defaults — Restricted profile: runAsNonRoot, seccompProfile RuntimeDefault, allowPrivilegeEscalation false, drop ALL caps, readOnlyRootFilesystem with emptyDir for /tmp. Deps: Deployments. Effort: S.
- [P2] [k8s-helm] Resource requests/limits sensible defaults — Operator: 100m/500m CPU, 128Mi/512Mi mem. Dashboard: 50m/200m, 64Mi/256Mi. Deps: Deployments. Effort: S.
- [P3] [k8s-helm] Operator topologySpreadConstraints + affinity — Soft anti-affinity across nodes for HA; values pass-through for nodeSelector, tolerations. Deps: operator Deployment. Effort: S.

## Phase 6 — Image strategy

- [P1] [k8s-helm] Author `Dockerfile.operator` — Multi-stage: builder (tsc) + runtime (node:20-alpine), CMD ["node","dist/cli/index.js","operator"], non-root USER node, healthcheck. Deps: operator entrypoint exists. Effort: M.
- [P1] [k8s-helm] Multi-arch buildx scripts under `scripts/docker/` — `build-operator.sh` and `build-dashboard.sh` calling `docker buildx build --platform linux/amd64,linux/arm64 --push`. Deps: Dockerfile.operator. Effort: M.
- [P2] [k8s-helm] Image label conventions (OCI annotations) — Add `org.opencontainers.image.{source,version,revision,licenses,title}` LABEL lines. Deps: Dockerfiles. Effort: S.
- [P3] [k8s-helm] SBOM + provenance attestation in build script — `docker buildx --sbom=true --provenance=mode=max`; document verification with `cosign verify-attestation`. Deps: build scripts. Effort: M.

## Phase 7 — Helm tests, CI, release

- [P2] [k8s-helm] Helm test pod for smoke check — `templates/tests/test-connection.yaml` per chart with `helm.sh/hook: test`; busybox curl against /healthz and /api/health. Deps: operator + dashboard Services. Effort: S.
- [P1] [k8s-helm] CI: `helm lint` for all four charts — GitHub Actions workflow `.github/workflows/helm-lint.yml` runs `helm lint helm/*` on PR. Deps: charts exist. Effort: S.
- [P1] [k8s-helm] CI: `helm template | kubeconform` validation — Validate rendered manifests against K8s 1.26/1.28/1.30 schemas. Deps: helm-lint workflow. Effort: M.
- [P2] [k8s-helm] CI: `helm install --dry-run` against ephemeral kind cluster — Spins up kind, installs umbrella with default values, verifies all-resources-Ready. Deps: kubeconform job. Effort: M.
- [P2] [k8s-helm] Chart version + appVersion bump tooling — `scripts/bump-chart-version.sh` updates Chart.yaml versions across the four charts. Deps: charts exist. Effort: S.
- [P2] [k8s-helm] Release workflow: `helm package` + OCI push to GHCR — `helm package` per chart, `helm push oci://ghcr.io/<org>/charts` on tag push. Deps: bump tooling. Effort: M.
- [P3] [k8s-helm] Fallback: GitHub Pages chart repo — `gh-pages` branch with `index.yaml` generated by `helm repo index`. Deps: release workflow. Effort: M.

## Phase 8 — Kustomize alternative

- [P2] [k8s-helm] `deploy/kustomize/base/` manifests — Plain YAML for CRDs, operator Deployment+RBAC+Service, dashboard Deployment+Service. Deps: helm charts complete. Effort: L.
- [P2] [k8s-helm] `deploy/kustomize/overlays/{dev,prod}/` — Dev overlay: single replica, debug log level, NodePort. Prod overlay: HA replicas, Ingress, NetworkPolicies. Deps: kustomize base. Effort: M.
- [P3] [k8s-helm] CI parity check between helm and kustomize outputs — Diff `helm template` vs `kustomize build` for equivalent value sets. Deps: kustomize base. Effort: M.

## Phase 9 — Migration, docs, Tilt coordination

- [P1] [k8s-helm] Migration guide from v0.1.0 single chart — `docs/install/migration-from-0.1.md` mapping old values.yaml keys to new umbrella structure. Deps: charts complete. Effort: M.
- [P2] [k8s-helm] `docs/install/quick-start.md` — `helm install dcore oci://ghcr.io/...` one-liner, port-forward dashboard, login. Deps: release workflow. Effort: S.
- [P2] [k8s-helm] `docs/install/production-checklist.md` — Persistence, ingress TLS, Secret externalization, NetworkPolicy review, resource sizing, monitoring/alerts wiring. Deps: charts + NetworkPolicy. Effort: M.
- [P2] [k8s-helm] `docs/install/upgrade-guide.md` — CRD-first upgrade order, Helm hook behavior, rollback caveats, breaking-change matrix. Deps: CRD hooks. Effort: M.
- [P2] [k8s-helm] `values.yaml` reference table per chart — Auto-generated via `helm-docs` from inline value comments. Deps: charts complete. Effort: S.
- [P2] [k8s-helm] Tilt hooks for new chart layout (handoff to R9) — Document required Tiltfile changes. Deps: umbrella chart. Effort: S.
- [P3] [k8s-helm] Deprecation notice in old `helm/distributed-core-dashboard/` — README banner pointing to new charts. Deps: new dashboard chart shipped. Effort: S.

---

# R4 — distributed-core nodes on Kubernetes (k8s-deploy-pattern)

**Approach.** The library already has K8s scaffolding: `k8s/{statefulset,service,configmap,namespace}.yaml`, multi-stage Dockerfile, `docs/patterns/k8s-prestop-drain.md`, and recently-added `ClusterTransportConfig.announceAddress` (commit b591127) — the linchpin for multi-Pod gossip clusters. What's missing is a single canonical pattern doc — `docs/patterns/k8s-deployment.md` — that ties packaging, identity, discovery, networking, persistence, probes, draining, rollouts together for spin-off consumers. K8s ideal: let K8s do discovery and identity, distributed-core consumes those primitives. StatefulSet ordinals supply stable node IDs; Headless Service supplies per-Pod DNS; `announceAddress` bridges listen-address (`0.0.0.0`) vs routable-address (Pod DNS). No new discovery protocol — DNS first, K8s API watch second. Library helpers (K8sSeedDiscovery, K8sMembershipWatcher) deferred until consumer pull signal per Constitution.

## Phase 1 — Canonical pattern documentation

- [P1] [k8s-deploy-pattern] Author docs/patterns/k8s-deployment.md skeleton — Create canonical pattern doc with sectioned TOC. Deps: none. Effort: M.
- [P1] [k8s-deploy-pattern] Document StatefulSet vs Deployment decision matrix — Table when each fits: StatefulSet for any node holding Raft/KVStore/sticky entity ownership; Deployment only for stateless edges. Deps: pattern-skeleton. Effort: S.
- [P1] [k8s-deploy-pattern] Document Headless Service + per-Pod DNS pattern — Explain `clusterIP: None`, `publishNotReadyAddresses: true` for early gossip. Deps: pattern-skeleton. Effort: S.
- [P1] [k8s-deploy-pattern] Document announceAddress mapping for K8s — Show that listen `address: '0.0.0.0'` + `announceAddress: <pod-dns>` is the correct pairing; cite commit b591127. Deps: pattern-skeleton. Effort: S.
- [P1] [k8s-deploy-pattern] Document NODE_ID derivation from Pod ordinal — Standardize `NODE_ID=metadata.name` via downward API. Deps: pattern-skeleton. Effort: S.
- [P1] [k8s-deploy-pattern] Seed discovery Pattern A (DNS-of-Headless-Service) — Default recommendation: at startup, resolve `tasks.<svc>` SRV/A records and feed addresses to SeedNodeRegistry. Provide TS snippet. Deps: pattern-skeleton. Effort: M.
- [P2] [k8s-deploy-pattern] Seed discovery Pattern B (K8s API EndpointSlice watch) — Advanced option: watch discovery.k8s.io/v1 EndpointSlices via service account; live membership feed. Deps: pattern-skeleton. Effort: M.
- [P3] [k8s-deploy-pattern] Seed discovery Pattern C (ConfigMap legacy) — Document the static-list approach existing manifests use today; mark as "for stable replica count only". Deps: pattern-skeleton. Effort: S.
- [P1] [k8s-deploy-pattern] Document liveness vs readiness probe semantics — Liveness = isRunning() (process up); readiness = isReady() (joined cluster, completed initial gossip sync). Deps: pattern-skeleton. Effort: M.
- [P1] [k8s-deploy-pattern] Document graceful shutdown sequence on SIGTERM — Sequence: flip readiness false → preStop sleep → cluster.leave() → flush Raft log → close transports. Deps: pattern-skeleton. Effort: M.
- [P1] [k8s-deploy-pattern] Document terminationGracePeriodSeconds budgeting — Recipe: gracePeriod = preStopSleep + drainBudget + raftTransferBudget + 5s safety. Deps: prestop-doc. Effort: S.
- [P1] [k8s-deploy-pattern] Document StatefulSet rolling update for Raft clusters — partition + OnDelete strategies; recommend maxUnavailable: 1 + OrderedReady; require leadership transfer before pod-N termination if leader. Deps: pattern-skeleton. Effort: M.
- [P2] [k8s-deploy-pattern] Document Pod anti-affinity and topology spread — topologySpreadConstraints across topology.kubernetes.io/zone; required for prod, preferred for dev. Deps: pattern-skeleton. Effort: S.
- [P1] [k8s-deploy-pattern] Document PVC volumeClaimTemplates for Raft+KVStore — Per-Pod PVC sized for Raft log + snapshot; storage class guidance. Deps: pattern-skeleton. Effort: M.
- [P2] [k8s-deploy-pattern] Document NetworkPolicy for node-to-node ports — Allow ingress on gossip+RPC+Raft ports only from same-namespace app=<svc>-labelled Pods. Deps: pattern-skeleton. Effort: M.
- [P2] [k8s-deploy-pattern] Document port allocation and naming convention — Standard names: gossip (UDP+TCP), rpc (TCP), raft (TCP), http (probes/admin), metrics. Deps: pattern-skeleton. Effort: S.
- [P2] [k8s-deploy-pattern] Document distroless / non-root hardening for the base Dockerfile — Recommend gcr.io/distroless/nodejs20-debian12 for runtime stage. Deps: none. Effort: M.
- [P3] [k8s-deploy-pattern] Document image signing + SBOM expectations — cosign signature, syft SBOM at build, supply-chain checklist for spin-offs. Deps: pattern-skeleton. Effort: S.

## Phase 2 — Reference manifests + worked example

- [P1] [k8s-deploy-pattern] Audit existing k8s/statefulset.yaml against pattern doc — Check for: announceAddress wiring, readinessProbe pointing at /readyz, preStop hook, terminationGracePeriodSeconds, volumeClaimTemplates. Deps: pattern-skeleton. Effort: S.
- [P1] [k8s-deploy-pattern] Add announceAddress env wiring example to reference manifest — Show `ANNOUNCE_ADDRESS: $(POD_NAME).distributed-core-svc.$(NAMESPACE).svc.cluster.local` via downward API + envFrom composition. Deps: announceAddress-doc. Effort: S.
- [P1] [k8s-deploy-pattern] Add readinessProbe + livenessProbe stanzas to reference statefulset — Wire /readyz and /healthz; document initialDelaySeconds tuning. Deps: probe-doc. Effort: S.
- [P1] [k8s-deploy-pattern] Add preStop hook + terminationGracePeriodSeconds to reference statefulset — Use exec hook calling node dist/preStop.js or HTTP POST /admin/drain; gracePeriod=45s default. Deps: shutdown-doc. Effort: S.
- [P1] [k8s-deploy-pattern] Worked example: live-video-streaming StatefulSet manifest — Build under examples/k8s/live-video-streaming/ (manifests only): namespace, headless svc, statefulset(3), configmap, networkpolicy, PDB. Deps: all Phase-1 docs. Effort: L.
- [P2] [k8s-deploy-pattern] Worked example: PodDisruptionBudget for distributed-core clusters — minAvailable: N-1 for 3-node, maxUnavailable: 1 rule of thumb tied to Raft quorum math. Deps: lvs-example. Effort: S.
- [P2] [k8s-deploy-pattern] Worked example: ServiceMonitor + MetricsRegistry scrape — Show Prometheus Operator ServiceMonitor pointing at the metrics named port. Deps: lvs-example. Effort: S.
- [P3] [k8s-deploy-pattern] Worked example: Helm chart skeleton for spin-off consumers — Parameterize replicas, image, ports, probes, anti-affinity; place under helm/distributed-core-app/ as a starting template. Deps: lvs-example. Effort: L.
- [P3] [k8s-deploy-pattern] Worked example: kustomize overlays (dev / staging / prod) — Base + overlays demonstrating replica-count, resource-request, storageClass differentiation. Deps: lvs-example. Effort: M.

## Phase 3 — Library-side helpers (deferred until pull signal)

- [P3] [k8s-deploy-pattern] Propose K8sSeedDiscovery helper (DEFERRED — pull signal required) — Spec only: `new K8sSeedDiscovery({ serviceName, namespace, mode: 'dns'|'srv' })`. File as design spec; do NOT export until two consumers pull. Deps: pattern-A-doc. Effort: M.
- [P3] [k8s-deploy-pattern] Propose K8sMembershipWatcher helper (DEFERRED — pull signal required) — Spec only: EndpointSlice informer producing live add/remove events. Deps: pattern-B-doc. Effort: L.
- [P3] [k8s-deploy-pattern] Propose announceAddress auto-detection helper (DEFERRED) — Spec: optional `announceAddress: 'auto'` mode resolving Pod DNS from HOSTNAME + POD_NAMESPACE + SERVICE_NAME env. Deps: announceAddress-doc. Effort: S.
- [P3] [k8s-deploy-pattern] Propose K8s preStop HTTP endpoint helper (DEFERRED) — Spec: opt-in `Cluster.installK8sPreStopRoute(httpAdapter)` mounting /admin/drain. Deps: shutdown-doc. Effort: S.

## Cross-cutting / governance

- [P1] [k8s-deploy-pattern] Cross-link k8s-deployment.md from README + DEPLOYMENT.md + ROADMAP.md — Single discoverable entry point for spin-off teams. Deps: pattern-skeleton. Effort: S.
- [P2] [k8s-deploy-pattern] Add "K8s integration" checklist to spin-off intake template — Intake checks: announceAddress wired, probes wired, drain wired, anti-affinity set, PVC sized. Deps: pattern-skeleton. Effort: S.
- [P3] [k8s-deploy-pattern] Track consumer pull signals for K8s helpers — Lightweight register in docs/spinoffs/ recording each time a spin-off rebuilds K8sSeedDiscovery / K8sMembershipWatcher locally; library promotion triggers at N=2. Deps: helper-specs. Effort: S.
- [P2] [k8s-deploy-pattern] Document handoff to control-plane operator (future) — Note that once the control-plane spin-off becomes a K8s operator with CRDs, the manual StatefulSet + ConfigMap pattern is supplanted by a `DistributedCoreCluster` CRD. Deps: pattern-skeleton. Effort: S.

---

# R5 — Auth + identity, K8s-native RBAC (k8s-auth)

**Approach.** Current `TokenManager` (HMAC bearer from `.dcore-token`) duplicates K8s. Migration target: operator and dashboard authenticate via kube-apiserver using ServiceAccount tokens, OIDC kubeconfigs, TokenReview, SubjectAccessReview. Authorization is RBAC (Role/ClusterRole + bindings). Webhook TLS via cert-manager. Audit via kube-apiserver audit log. Secrets encrypted at rest via KMS. **KeyManager and RotatingKeyManager stay** — they sign internal node-to-node RPC for gossip, Raft, cluster membership. They are NOT orchestration auth and must be clearly scoped in docs. Bootstrap of node signing keys becomes a Secret mounted by the operator.

## Phase 1 — K8s RBAC manifests + cert-manager (foundation)

- [P1] [k8s-auth] Add ServiceAccount manifests for operator, dashboard, dcorectl — Create `deploy/rbac/serviceaccounts.yaml` with three SAs in `dcore-system` namespace. Deps: none. Effort: S.
- [P1] [k8s-auth] Author operator ClusterRole least-privilege manifest — Grant get/list/watch/update/patch/delete on dcore CRDs, create on events, get/list/watch/create/update on coordination.k8s.io/leases, get on secrets for node-key bootstrap only. Deps: SA. Effort: M.
- [P1] [k8s-auth] Author operator ClusterRoleBinding — Bind dcore-operator SA to the operator ClusterRole. Deps: ClusterRole. Effort: S.
- [P1] [k8s-auth] Author dashboard read-only ClusterRole — Default dashboard SA gets get/list/watch on dcore CRDs and events; no mutation. Deps: SA. Effort: S.
- [P1] [k8s-auth] Add dashboard impersonation ClusterRole — Separate role granting impersonate on users/groups/serviceaccounts so dashboard can impersonate the logged-in human. Deps: dashboard ClusterRole. Effort: M.
- [P1] [k8s-auth] Document dashboard impersonation flow — Section in `docs/security/k8s-auth.md`: dashboard receives user's OIDC token, validates via TokenReview, then issues kube-apiserver calls with Impersonate-User/Impersonate-Group headers. Deps: impersonation role. Effort: M.
- [P1] [k8s-auth] Add dcorectl CLI Role/RoleBinding samples — Sample `deploy/rbac/dcorectl-samples/` with three personas: cluster-admin, namespace-operator, read-only. Deps: SA. Effort: S.
- [P1] [k8s-auth] cert-manager Issuer + Certificate for operator webhook — `deploy/cert-manager/operator-webhook-cert.yaml` defines self-signed Issuer + Certificate whose secretName is mounted into operator pod. Deps: none. Effort: M.
- [P1] [k8s-auth] cert-manager Certificate for dashboard ingress — Using a cluster Issuer (Let's Encrypt or internal CA). Wire annotation onto the Ingress. Deps: none. Effort: S.
- [P1] [k8s-auth] Wire CA bundle injection on webhook configurations — Use `cert-manager.io/inject-ca-from` annotation on MutatingWebhookConfiguration/ValidatingWebhookConfiguration/CRD. Deps: cert-manager Issuer. Effort: S.

## Phase 2 — Server-side token validation + audit + secrets

- [P1] [k8s-auth] Replace bearer middleware with TokenReview-based auth — In any dashboard backend layer that survives, validate the incoming token by POSTing to authentication.k8s.io/v1/TokenReview. Deps: impersonation flow. Effort: M.
- [P1] [k8s-auth] Add SubjectAccessReview for dashboard authorization — For any non-impersonated server-rendered action, POST authorization.k8s.io/v1/SubjectAccessReview to confirm the user can perform the verb. Deps: TokenReview auth. Effort: M.
- [P2] [k8s-auth] Prefer pure-SPA + direct kube-apiserver pattern — Document the cleaner alternative where the dashboard is static assets and the browser calls kube-apiserver via kubectl proxy or a thin oauth2-proxy. Deps: impersonation flow. Effort: M.
- [P1] [k8s-auth] Audit policy ConfigMap for dcore resources — `deploy/audit/dcore-audit-policy.yaml` logs RequestResponse for all writes to dcore CRDs, Metadata for reads. Deps: none. Effort: M.
- [P2] [k8s-auth] Document KMS envelope encryption for dcore Secrets — Section explaining EncryptionConfiguration with a KMS provider (AWS KMS, GCP KMS, Vault) for production. Deps: none. Effort: S.
- [P2] [k8s-auth] NetworkPolicy: only operator + dashboard can reach apiserver from pod CIDR — Sample `deploy/netpol/dcore-egress.yaml` restricting egress to apiserver. Deps: none. Effort: S.

## Phase 3 — Library-internal signing (KeyManager) + node bootstrap

- [P1] [k8s-auth] Add operator-managed Secret for node signing keys — Operator creates one Secret per dcore node containing the initial KeyManager Ed25519 keypair, mounted at /var/run/dcore/keys/. Deps: ClusterRoleBinding. Effort: L.
- [P1] [k8s-auth] RBAC scope for operator Secret writes — Tighten ClusterRole so the operator can only create/update Secrets matching label `dcore.io/key=true` in its target namespace. Deps: ClusterRole, node-key Secret. Effort: M.
- [P2] [k8s-auth] KeyManager scope clarification in code + docs — Add module-level JSDoc to src/identity/KeyManager.ts and RotatingKeyManager.ts stating: "Library-internal node-to-node RPC signing only. NOT for orchestration-plane authn/authz." Deps: none. Effort: S.
- [P2] [k8s-auth] Document node-key rotation flow under K8s — Operator triggers RotatingKeyManager.rotate(), writes new key to Secret, nodes hot-reload. Deps: node-key Secret, KeyManager scope clarification. Effort: M.

## Phase 4 — Deprecate TokenManager + remove .dcore-token

- [P1] [k8s-auth] Emit deprecation warning when TokenManager is used — In src/controlplane/auth/TokenManager.ts constructor and loadOrCreate, log a one-time warning. Deps: none. Effort: S.
- [P1] [k8s-auth] Mark TokenManager @deprecated and remove from public exports — Drop the `export { TokenManager }` line from src/controlplane/index.ts; keep file for one minor release. Deps: deprecation warn. Effort: S.
- [P1] [k8s-auth] Remove bearer middleware from ControlPlaneServer — Delete the tokenManager.validate(token) gate around line 271 of ControlPlaneServer.ts. Behind an env flag for one release; default off. Deps: TokenReview auth or pure-SPA. Effort: M.
- [P1] [k8s-auth] Remove .dcore-token defaults from ControlPlaneConfig — Drop tokenFile, tokenSecret, readOnlyTokens from src/controlplane/ControlPlaneConfig.ts. Deps: bearer-middleware removal. Effort: S.
- [P1] [k8s-auth] Delete TokenManager + tests — Remove src/controlplane/auth/TokenManager.ts, the auth/ dir, and any test/unit/controlplane/auth/* tests one minor after public-export removal. Deps: prior removals. Effort: S.
- [P1] [k8s-auth] Migration guide: .dcore-token → SA token — `docs/migration/auth-v0.x-to-k8s-rbac.md` with kubectl one-liners to create a ServiceAccount Secret, extract the token, and replace `Authorization: Bearer $(cat .dcore-token)` in client scripts. Deps: TokenManager export removed. Effort: M.
- [P2] [k8s-auth] CHANGELOG + README breaking-change entry — Top-level CHANGELOG.md and README.md quickstart updated; old token instructions deleted. Deps: migration guide. Effort: S.

## Phase 5 — Tests + canonical doc

- [P1] [k8s-auth] e2e test: operator uses its SA token against a kind cluster — New `test/e2e/k8s-rbac/operator-rbac.test.ts` boots kind, applies manifests, asserts operator can list its CRDs and cannot list secrets outside `dcore.io/key=true`. Deps: ClusterRole, ClusterRoleBinding. Effort: L.
- [P1] [k8s-auth] e2e test: dashboard impersonation enforces user RBAC — Same harness; binds a "viewer" user with read-only ClusterRole, asserts dashboard backend's impersonated `create` returns 403. Deps: impersonation, TokenReview, SAR. Effort: L.
- [P1] [k8s-auth] Author canonical `docs/security/k8s-auth.md` — Single source of truth covering: SA model, RBAC matrix per component, impersonation, TokenReview/SAR, cert-manager TLS, audit policy, KMS encryption, KeyManager scope, bootstrap Secret flow. Deps: most prior. Effort: L.

---

# R6 — Observability: Prometheus + Events + audit (k8s-obs)

**Approach.** Migrate the control plane from custom in-memory observability infra (`MetricsAggregator`, `MetricsTimeSeriesStore`, `AlertHistory`, `AlertPipeline`, `WebhookSender`, `/api/metrics/*`) to a standard Kubernetes-native stack: kube-prometheus-stack (Prometheus operator + Alertmanager + Grafana) with ServiceMonitor/PodMonitor/PrometheusRule CRs, K8s core/v1.Event for user-visible signals, K8s API-server audit policy for audit trails, OpenTelemetry for tracing (deferred until consumer pull). Library primitives (`MetricsRegistry`, `formatPrometheus`, `PrometheusHttpExporter`) stay — already canonical per `docs/observability/prometheus.md`. CRD-state metrics emitted by operator from informers, kube-state-metrics-style. Alert routing delegated to Alertmanager; thresholds become PrometheusRule PromQL expressions.

## Phase 1 — Foundation: /metrics + Prometheus operator install

- [P1] [k8s-obs] Audit existing /metrics surfaces across operator/nodes/dashboard — Inventory who exposes /metrics, on which port, with which prefix; produce gap list. Output: `docs/observability/metrics-inventory.md`. Deps: none. Effort: S.
- [P1] [k8s-obs] Confirm `formatPrometheus` is the only renderer in operator + dashboard backend — Grep for MetricsExporter, custom JSON metric routes, ad-hoc text formatters; replace with canonical path. Deps: metrics-inventory. Effort: S.
- [P1] [k8s-obs] Add /metrics endpoint to operator binary using controller-runtime metrics server — Mount MetricsRegistry snapshot alongside controller-runtime built-ins (reconcile_total, workqueue_depth). Deps: none. Effort: M.
- [P1] [k8s-obs] Add /metrics endpoint to dashboard backend — Mount via formatPrometheus(registry.getSnapshot()) in existing HTTP server; expose on dedicated port (e.g. 9100). Deps: none. Effort: S.
- [P1] [k8s-obs] Confirm distributed-core node /metrics works under K8s pod networking — Smoke-test PrometheusHttpExporter bind on 0.0.0.0:9100 inside a pod; document required containerPort. Deps: none. Effort: S.
- [P1] [k8s-obs] Add Helm chart dependency on kube-prometheus-stack (or BYO doc) — In Chart.yaml declare optional dep with `condition: prometheus.enabled`. Deps: none. Effort: M.
- [P1] [k8s-obs] Author ServiceMonitor CR for the operator — Selector matches operator Service labels; scrape :8080/metrics; 30s interval; honor labels. Deps: operator /metrics. Effort: S.
- [P1] [k8s-obs] Author ServiceMonitor CR for dashboard backend — Same shape as operator monitor; targets dashboard Service. Deps: dashboard /metrics. Effort: S.
- [P1] [k8s-obs] Author PodMonitor CR for headless distributed-core node StatefulSet — Pod-level scrape (no Service) for stable pod-name labels; relabel to extract node_id. Deps: node /metrics confirmation. Effort: M.
- [P1] [k8s-obs] Document scrape label conventions — `app.kubernetes.io/name`, `dc_component`, `dc_node_id` injected via relabeling so PromQL queries are stable across releases. Deps: ServiceMonitor + PodMonitor authored. Effort: S.

## Phase 2 — Custom CRD-state metrics

- [P1] [k8s-obs] Design CRD-state metric schema — Spec dc_workload_status{name,namespace,phase}, dc_resourceclaim_phase, dc_alertrule_active, dc_runbook_execution_total, dc_node_membership_state. ADR in `docs/observability/crd-metrics.md`. Deps: none. Effort: M.
- [P1] [k8s-obs] Implement informer-driven CRD metric emitter in operator — Reconciler hook updates gauges on Add/Update/Delete; one gauge family per CRD kind. Deps: CRD-state schema. Effort: L.
- [P2] [k8s-obs] Add reconcile-loop metrics: dc_reconcile_duration_seconds histogram, dc_reconcile_errors_total — Per-controller labels; complements controller-runtime built-ins. Deps: operator /metrics. Effort: M.
- [P2] [k8s-obs] Add cluster-internals metrics surface confirmation — Verify gossip, Raft, KVStore counters (dc_gossip_*, dc_raft_*, dc_kvstore_*) appear in node /metrics output; backfill any missing. Deps: PodMonitor live. Effort: M.
- [P2] [k8s-obs] Recording rules: per-node SLI rates and error budgets — PrometheusRule with dc:reconcile_error_rate:ratio_5m, dc:gossip_drop_rate:ratio_5m, etc. Deps: CRD metrics live. Effort: M.

## Phase 3 — Grafana dashboards as ConfigMaps

- [P2] [k8s-obs] Establish Grafana sidecar dashboard convention — ConfigMap labelled `grafana_dashboard: "1"`; document folder routing via `grafana_folder`. Deps: kube-prometheus-stack installed. Effort: S.
- [P2] [k8s-obs] Author cluster-overview Grafana dashboard JSON — Membership, reconcile health, error budgets, top-N noisy CRs. `deploy/grafana/dashboards/cluster-overview.json`. Deps: recording rules. Effort: M.
- [P2] [k8s-obs] Author distributed-core internals dashboard (gossip, Raft, KVStore) — Panels for gossip fanout, suspicion timing, Raft leader churn, KVStore tombstone GC lag. Deps: cluster-internals metrics. Effort: M.
- [P2] [k8s-obs] Author per-CRD dashboards (Workload, ResourceClaim, AlertRule, Runbook) — One dashboard per CRD with phase distribution, transition latency, error breakdown. Deps: CRD metrics live. Effort: M.
- [P3] [k8s-obs] Author spin-off-specific dashboards (queue, gateway, RBAC) — Reuse existing QueueMetrics, gateway backpressure metrics; one dashboard per subsystem opt-in via Helm flag. Deps: per-CRD dashboards. Effort: M.
- [P2] [k8s-obs] Helm-template dashboards into ConfigMaps — `tpl` over each JSON, drop into chart templates/grafana-dashboard-*.yaml; gate behind grafana.enabled. Deps: dashboard JSONs authored. Effort: M.

## Phase 4 — PrometheusRule alerts + K8s Events migration

- [P1] [k8s-obs] Translate existing AlertRule threshold logic to PromQL — Inventory current alerting rules; rewrite as PrometheusRule.spec.groups[].rules[]. Deps: recording rules. Effort: L.
- [P1] [k8s-obs] Configure Alertmanager routing tree — Severity-based routes, namespace-based receivers, default null receiver; Helm values for tenant overrides. Deps: PrometheusRule authored. Effort: M.
- [P1] [k8s-obs] Add controller-runtime EventRecorder to all reconcilers — Emit core/v1.Event on reconcile error, threshold breach, scaling action, runbook execution start/finish. Deps: none. Effort: L.
- [P1] [k8s-obs] AlertRule controller emits Events when conditions fire — Alertmanager webhook hits operator endpoint that posts Event onto referenced CR; Alertmanager owns notification fan-out. Deps: EventRecorder, Alertmanager routes. Effort: M.
- [P2] [k8s-obs] Document Event reasons taxonomy — ReconcileFailed, ThresholdBreached, RunbookExecuted, NodeJoined, LeaderElected; append to `docs/observability/k8s.md`. Deps: EventRecorder. Effort: S.

## Phase 5 — Remove parallel custom infra

- [P2] [k8s-obs] Delete src/controlplane/metrics/MetricsAggregator.ts — Remove imports; verify no callers via tsc. Deps: ServiceMonitor + recording rules live. Effort: S.
- [P2] [k8s-obs] Delete src/controlplane/metrics/MetricsTimeSeriesStore.ts — Prometheus owns time series now. Deps: MetricsAggregator removed. Effort: S.
- [P2] [k8s-obs] Delete src/controlplane/metrics/AlertHistory.ts and AlertPipeline.ts — K8s Events + Alertmanager replace this. Migration note in CHANGELOG. Deps: Events emitting in prod-shape. Effort: M.
- [P2] [k8s-obs] Delete src/controlplane/alerting/WebhookSender.ts — Alertmanager handles webhooks. Deps: AlertPipeline removed. Effort: S.
- [P2] [k8s-obs] Remove /api/metrics/* JSON routes from src/controlplane/api/routes/metrics.ts and alerts.ts — UI consumes Prometheus + K8s Events via dashboard backend proxy instead. Deps: dashboards live. Effort: M.
- [P2] [k8s-obs] Update dashboard UI to query Prometheus HTTP API for metrics, K8s API for Events — Replace fetch-from-/api/metrics calls with parameterized PromQL via dashboard backend proxy + Events watch via informer. Deps: API routes removed. Effort: L.

## Phase 6 — Audit log via K8s audit policy

- [P2] [k8s-obs] Author recommended K8s audit policy ConfigMap — Capture all dc.io resource verbs at RequestResponse level, Metadata for everything else. Deps: none. Effort: M.
- [P2] [k8s-obs] Document audit log shipping recipe — Vector/Fluent Bit pulls kube-apiserver audit log; route by objectRef.apiGroup=dc.io to dedicated bucket. Deps: audit policy authored. Effort: S.
- [P2] [k8s-obs] Remove any custom audit table/array in control plane — Confirm src/controlplane/ has no in-process audit log; if any exists, delete with reference to K8s audit. Deps: audit policy documented. Effort: S.

## Phase 7 — Structured logs + log-stack delegation

- [P2] [k8s-obs] Standardize operator + node logs as JSON to stdout — Single dc_log schema (ts, level, component, node_id, trace_id, msg, attrs); document field set. Deps: none. Effort: M.
- [P2] [k8s-obs] Drop any custom log file rotation/management code — Pods log to stdout; cluster log stack handles aggregation. Deps: structured-log schema. Effort: S.
- [P3] [k8s-obs] Provide Loki LogQL example queries in docs — Per-CRD failure timelines, reconcile error correlations with Events. Deps: structured logs shipped. Effort: S.

## Phase 8 — SLO + burn-rate

- [P2] [k8s-obs] Define operator + node SLOs — Reconcile success rate ≥99.5% / 30d; node /metrics scrape availability ≥99.9% / 30d. Deps: recording rules. Effort: M.
- [P3] [k8s-obs] Generate SLO recording + burn-rate alert rules via sloth or Pyrra — Document `sloth generate` workflow; commit produced PrometheusRule. Deps: SLO definitions. Effort: M.

## Phase 9 — Tracing (deferred until consumer pull)

- [P3] [k8s-obs] ADR: defer OpenTelemetry adoption until first consumer asks — Per Constitution, document trigger criteria. File: `docs/observability/tracing-adr.md`. Deps: none. Effort: S.
- [P3] [k8s-obs] Confirm Envelope already carries trace context fields — Spec says "trace ids, tenant tags"; verify field is exposed and round-trips. Deps: none. Effort: S.
- [P3] [k8s-obs] Wire OpenTelemetry SDK into operator and node bootstrap — No-op when unset; OTLP/gRPC export to Tempo/Jaeger when set. Deps: tracing ADR signed off. Effort: L.
- [P3] [k8s-obs] Propagate trace context across Envelope hops — On send, inject traceparent from current span; on receive, extract and start child span. Deps: OTel SDK wired. Effort: M.
- [P3] [k8s-obs] Add Jaeger/Tempo install recipe — Helm reference + sample Grafana datasource ConfigMap. Deps: trace propagation working. Effort: M.

## Phase 10 — Documentation

- [P1] [k8s-obs] Write `docs/observability/k8s.md` install guide — kube-prometheus-stack install, ServiceMonitor wiring, dashboard inventory, Event reasons, audit policy, log conventions, SLO/tracing pointers. Deps: phases 1-4 done. Effort: L.
- [P2] [k8s-obs] Add `docs/observability/migration-from-custom.md` — Map each removed symbol (MetricsAggregator, AlertHistory, /api/metrics) to its K8s replacement; copy/paste PromQL + kubectl recipes. Deps: phase 5 done. Effort: M.

---

# R7 — Workload lifecycle: Pods replace ProcessManager (k8s-workloads)

**Approach.** Replace in-process workload infra with K8s-native primitives. `SidecarAgent` is a long-lived WebSocket client per consumer that handles control.scale/restart/health-check via `ProcessManager.scaleTo()` (which forks/kills children). `ScaleStep` calls `agent.sendCommand('control.scale', ...)`. `ManagedServiceOrchestrator` spawns in-process Redis/SQS/Lock mocks. None survives. In real K8s, kubelet owns process lifecycle, Deployment/StatefulSet/Job/CronJob controllers own replica counts, HPA owns autoscaling. The Workload CRD (R1/R2) is the user-facing object; WorkloadController translates it to a single owned child (Deployment for stateless, StatefulSet for stateful) plus optional HPA, PDB, Service. ScalingPolicy CRD reconciles to HPA. Sidecar containers reserved for genuine in-pod coordination; most of SidecarAgent's logic disappears entirely.

- [P1] [k8s-workloads] Inventory all SidecarAgent / ProcessManager / ManagedServiceOrchestrator callers — Grep src/, tests/, examples/ for every reference; produce a migration matrix. Deps: none. Effort: S.
- [P1] [k8s-workloads] Define WorkloadController-to-K8s object mapping table — Document mapping: Workload.spec.kind=service → Deployment; statefulService → StatefulSet; cron → CronJob; oneShot → Job. Deps: R1 Workload CRD. Effort: S.
- [P1] [k8s-workloads] Scaffold src/controlplane/k8s/workload/WorkloadReconciler.ts — Skeleton reconciler that watches Workload CR events, computes desired child object, calls applier. Deps: R2. Effort: M.
- [P1] [k8s-workloads] Implement PodSpecBuilder for Workload.spec → corev1.PodSpec — Pure function: container image, command/args, env from envFrom (ConfigMap/Secret refs), resources requests/limits, terminationGracePeriodSeconds. Deps: scaffold. Effort: M.
- [P1] [k8s-workloads] Add probe builder (liveness / readiness / startup) — Workload.spec.probes → HTTPGet/Exec/TCPSocket probe protos. Defaults: readiness HTTP /healthz, liveness TCP, startup gates slow-boot. Deps: PodSpecBuilder. Effort: M.
- [P1] [k8s-workloads] Add Pod security context defaults — runAsNonRoot=true, readOnlyRootFilesystem=true, allowPrivilegeEscalation=false, capabilities.drop=[ALL], seccompProfile=RuntimeDefault. Deps: PodSpecBuilder. Effort: S.
- [P1] [k8s-workloads] Build Deployment generator for stateless Workloads — Generates apps/v1.Deployment with replicas, selector, pod template, RollingUpdate strategy. Owner-references to Workload. Deps: PodSpecBuilder. Effort: M.
- [P1] [k8s-workloads] Build StatefulSet generator for stateful Workloads — Generates apps/v1.StatefulSet with serviceName, volumeClaimTemplates from Workload.spec.storage, podManagementPolicy. Deps: PodSpecBuilder. Effort: M.
- [P2] [k8s-workloads] Build Job + CronJob generators — kind=oneShot → batch/v1.Job; kind=cron → batch/v1.CronJob with schedule, concurrencyPolicy. Deps: PodSpecBuilder. Effort: M.
- [P2] [k8s-workloads] Affinity / anti-affinity from Workload.spec.placement — placement.zoneSpread=true → topologySpreadConstraints; placement.antiAffinity=hard|soft → required vs preferred podAntiAffinity. Deps: PodSpecBuilder. Effort: M.
- [P2] [k8s-workloads] Headless Service auto-creation for StatefulSets — When kind=statefulService, controller also creates/owns a v1.Service with clusterIP=None. Deps: StatefulSet generator. Effort: S.
- [P2] [k8s-workloads] PodDisruptionBudget generation from Workload.spec.availability — availability.minAvailable or maxUnavailable → policy/v1.PodDisruptionBudget owned by Workload. Deps: WorkloadReconciler. Effort: S.
- [P1] [k8s-workloads] ScalingPolicy CRD → HorizontalPodAutoscaler reconciler — Watch ScalingPolicy CR; emit autoscaling/v2.HorizontalPodAutoscaler targeting referenced Workload's Deployment/StatefulSet. Deps: ScalingPolicy CRD. Effort: M.
- [P2] [k8s-workloads] Static-replica path when no ScalingPolicy exists — If no ScalingPolicy references a Workload, controller writes Workload.spec.replicas directly to child Deployment.spec.replicas. Deps: HPA reconciler. Effort: S.
- [P2] [k8s-workloads] Restart-via-rollout: replace SidecarAgent.handleRestart — kubectl rollout restart-equivalent: bump kubectl.kubernetes.io/restartedAt annotation. Deps: Deployment generator. Effort: S.
- [P1] [k8s-workloads] Mark SidecarAgent, ProcessManager, ManagedServiceOrchestrator as @deprecated — Add JSDoc @deprecated with migration pointer to Workload CR, schedule removal target version. Deps: WorkloadController scaffolding. Effort: S.
- [P1] [k8s-workloads] Remove SCALE handler from SidecarAgent — Delete handleScale and CONTROL_METHODS.SCALE dispatch; agent returns METHOD_NOT_FOUND if invoked. Deps: ScalingPolicy reconciler shipped. Effort: S.
- [P1] [k8s-workloads] Remove RESTART handler from SidecarAgent — Delete handleRestart; restarts now flow through rollout-annotation API. Deps: rollout-restart support. Effort: S.
- [P1] [k8s-workloads] Remove HEALTH_CHECK handler from SidecarAgent — Kubelet probes are the source of truth. Deps: probe builder shipped. Effort: S.
- [P2] [k8s-workloads] Rewrite ScaleStep runbook to call WorkloadController instead of agent — Replace `agent.sendCommand('control.scale', …)` with a patch on Workload.spec.replicas. Deps: Workload patch API. Effort: M.
- [P2] [k8s-workloads] Helm sub-chart for bitnami/redis as ResourceClaim backend — Replace in-process RedisServer with a Helm-installed Redis (dev) or managed Redis (prod). Deps: ResourceClaim CRD. Effort: M.
- [P2] [k8s-workloads] Replace in-process SQS mock with elasticmq Deployment in dev — Tilt/Helm-managed elasticmq Pod; ResourceClaim resolves to its Service DNS. Deps: ResourceClaim CRD. Effort: M.
- [P2] [k8s-workloads] Replace LockHttpServer with Redis/etcd-based lock backend — Drop in-process LockHttpServer; lock provider becomes the same Redis ResourceClaim or a dedicated etcd ResourceClaim. Deps: Redis ResourceClaim. Effort: M.
- [P2] [k8s-workloads] Dashboard Services page reads ResourceClaim status, not ManagedServiceOrchestrator — Repoint src/controlplane/api/routes/services.ts from in-process orchestrator to K8s informer cache for ResourceClaim. Deps: ResourceClaim controller. Effort: M.
- [P2] [k8s-workloads] Init-container pattern for distributed-core node bootstrap — Extract the small slice of SidecarAgent that does cluster-join handshake into a tiny init container image. Deps: PodSpecBuilder supports initContainers. Effort: M.
- [P3] [k8s-workloads] Sidecar container guidance: when to use vs separate Pod — Decision matrix in docs: shared volume, lifecycle coupling, network-namespace sharing → sidecar. Deps: none. Effort: S.
- [P3] [k8s-workloads] Spin-off Pod-spec template reference (live-video-streaming, websocket-gateway, etc.) — One canonical Workload YAML per spinoff with image placeholder, probes, resources, anti-affinity. Deps: WorkloadController shipped. Effort: M.
- [P3] [k8s-workloads] Forward-looking note: SPIFFE/SPIRE + service mesh as opt-in — Document mTLS-everywhere path via SPIRE workload identity and Linkerd/Istio injection. Deps: none. Effort: S.
- [P1] [k8s-workloads] Delete SidecarAgent, ProcessManager, DependencyManager once zero callers — Final removal commit: drop src/controlplane/agent/, the agent-sidecar CLI command, /ws/agent WebSocket route. Deps: all SidecarAgent handler removals + ScaleStep rewrite. Effort: M.
- [P1] [k8s-workloads] Delete ManagedServiceOrchestrator and in-process service mocks — Remove src/controlplane/services/ManagedServiceOrchestrator.ts, redis/, sqs/, locks/ subtrees. Deps: ResourceClaim backends shipped, dashboard repointed. Effort: M.
- [P1] [k8s-workloads] Author `docs/workloads/k8s-workload-pattern.md` — End-to-end doc: Workload CRD usage, mapping to K8s objects, scaling, restarts, sidecars, init containers, security defaults, migration from SidecarAgent. Deps: most generators shipped. Effort: M.
- [P2] [k8s-workloads] Golden-file tests for generated K8s manifests — Snapshot tests: feed Workload CR fixtures through generators, diff produced YAML against checked-in golden files. Deps: generators. Effort: M.

---

# R8 — Dashboard ↔ K8s API (k8s-dashboard)

**Approach.** Choice: A) Pure SPA + K8s API direct (with C as dev fallback). The dashboard becomes a static SPA served from a ConfigMap-mounted nginx and talks to the K8s API directly via fetch against `/apis/...` endpoints. Watches use chunked fetch streams with `?watch=true&allowWatchBookmarks=true`. Auth uses an in-cluster ServiceAccount token (impersonation header for user identity) or OIDC redirect. A thin Ingress with CORS annotations exposes both `/` (SPA) and `/apis/` (K8s apiserver) on the same origin to sidestep CSP/CORS. Option C (kubectl proxy) is the local-dev fallback. No BFF, no custom WS, no parallel apiserver. TanStack Query manages cache; openapi-typescript generates types from CRD schemas. Deletes ControlPlaneServer, ApiRouter, WebSocketBroadcaster, TokenManager, dashboard/src/lib/api.ts.

## Phase 0 — Foundation: kube client, hooks, auth, types

- [P1] [k8s-dashboard] ADR: dashboard talks to K8s API directly, no BFF — Author `docs/dashboard/architecture.md` deciding option A; document same-origin Ingress strategy, CORS, CSP, explicit non-goals. Deps: none. Effort: S.
- [P1] [k8s-dashboard] Add TanStack Query + kubernetes-client dependencies — Add @tanstack/react-query, @tanstack/react-query-devtools, openapi-typescript to dashboard/package.json; wrap App.tsx in QueryClientProvider. Deps: none. Effort: S.
- [P1] [k8s-dashboard] Implement lib/kube/client.ts typed kube fetch — Build kubeFetch(gvr, verb, opts) covering list/get/create/update/patch/delete with proper Content-Type for JSON-Patch, merge-patch, strategic-merge-patch. Deps: TanStack add. Effort: M.
- [P1] [k8s-dashboard] Implement useKubeList<T> hook — Wraps kubeFetch list call, returns {items, resourceVersion, loading, error} keyed by gvr+namespace+labelSelector; integrates with React Query cache. Deps: kube client. Effort: M.
- [P1] [k8s-dashboard] Implement useKubeWatch<T> hook with chunked fetch streams — Opens ?watch=true&resourceVersion=…&allowWatchBookmarks=true, parses NDJSON event stream (ADDED/MODIFIED/DELETED/BOOKMARK), reconnects with bookmark RV. Deps: useKubeList. Effort: L.
- [P1] [k8s-dashboard] Implement useKubeListWatch<T> composite hook — Single hook that lists then watches, exposing live-updating array; primary hook every page will call. Deps: useKubeList, useKubeWatch. Effort: M.
- [P1] [k8s-dashboard] Replace useAuth token model with K8s ServiceAccount/OIDC — Drop dcore-token storage key, support three modes: injected SA token, OIDC redirect→exchange, manual kubeconfig token paste. Deps: none. Effort: M.
- [P1] [k8s-dashboard] Add impersonation header support in kube client — When user identity differs from SA, inject Impersonate-User and Impersonate-Group; surface 403s clearly. Deps: kube client, useAuth rewrite. Effort: S.
- [P1] [k8s-dashboard] Generate TS types from CRD OpenAPI schemas — Add `npm run gen:types` invoking openapi-typescript against the K8s aggregated /openapi/v3 endpoint or per-CRD schemas; output to dashboard/src/lib/kube/generated.ts. Deps: ADR. Effort: M.
- [P1] [k8s-dashboard] Same-origin Ingress for SPA + apiserver — Define a sample Ingress (or HTTPRoute) that serves / from the dashboard nginx and proxies /api/, /apis/, /openapi/ to the apiserver under one host. Deps: ADR. Effort: M.
- [P2] [k8s-dashboard] Document `kubectl proxy` local-dev mode — Add dashboard/README.md section: `kubectl proxy --port=8001` then `VITE_KUBE_API=http://localhost:8001`. Deps: ADR. Effort: S.

## Phase 1 — Per-page migration

- [P1] [k8s-dashboard] Migrate Overview page to list+watch — Compose useKubeListWatch for Application, ClusterMember, Workload CRs; render the same KPI tiles. Deps: useKubeListWatch, R1 CRDs. Effort: M.
- [P1] [k8s-dashboard] Migrate Nodes page to k8s Node + ClusterMember — List+watch core v1.Node and the ClusterMember CR side-by-side; surface conditions, taints, distributed-core role labels. Deps: useKubeListWatch. Effort: M.
- [P1] [k8s-dashboard] Migrate Topology page to ClusterMember CR — Replace /api/topology polling with list+watch on ClusterMember; keep existing canvas renderer untouched. Deps: useKubeListWatch, R4 contract. Effort: M.
- [P1] [k8s-dashboard] Migrate Applications page to Application CR — Full CRUD via list+watch + create/patch/delete buttons hitting kube client. Deps: useKubeListWatch. Effort: M.
- [P2] [k8s-dashboard] Migrate Resources page to ResourceClaim CR — list+watch ResourceClaim, render status.phase + conditions; remove /api/resources polling. Deps: useKubeListWatch. Effort: M.
- [P2] [k8s-dashboard] Migrate Provision wizard to POST ResourceClaim — Wizard final step calls kubeFetch('resourceclaims', 'create', body); server-side admission/validation handles errors. Deps: kube client, Resources page. Effort: M.
- [P2] [k8s-dashboard] Migrate Services page to ResourceClaim+Service join — list+watch ResourceClaim + core v1.Service; replace ManagedServiceOrchestrator view; show endpoint readiness from EndpointSlice. Deps: useKubeListWatch. Effort: M.
- [P2] [k8s-dashboard] Migrate Consumers page to ConsumerGroup or Workload CR — If R1 defines ConsumerGroup CR, list+watch it; otherwise project from Workload CR labels. Deps: R1 CRD decision. Effort: M.
- [P2] [k8s-dashboard] Migrate Policies page to Policy CR — list+watch Policy CR, allow YAML-edit-and-apply via application/strategic-merge-patch+json. Deps: useKubeListWatch. Effort: M.
- [P2] [k8s-dashboard] Migrate Scaling page to ScalingPolicy + HPA — list+watch ScalingPolicy CR alongside autoscaling/v2.HorizontalPodAutoscaler; show current vs desired replicas. Deps: useKubeListWatch. Effort: M.
- [P2] [k8s-dashboard] Migrate Runbooks page to Runbook + RunbookExecution — list+watch both; "Execute" button POSTs new RunbookExecution CR; tail status via watch. Deps: useKubeListWatch. Effort: M.
- [P2] [k8s-dashboard] Migrate Alerts page to Events + Alertmanager — list+watch core v1.Event filtered source=distributed-core-operator, plus optional fetch from Alertmanager /api/v2/alerts. Deps: useKubeListWatch, R6. Effort: M.
- [P2] [k8s-dashboard] Migrate Metrics page to Prometheus API or Grafana iframe — Default: embed Grafana via signed iframe URL; advanced: PromQL queries via direct Prometheus API. Deps: R6. Effort: M.
- [P3] [k8s-dashboard] Decide Chaos page fate (migrate to ChaosExperiment CR or remove) — Coordinate with R10; if kept, list+watch ChaosExperiment CR; if dropped, remove route + nav entry. Deps: R10 decision. Effort: S.

## Phase 2 — Cleanup, testing, docs

- [P1] [k8s-dashboard] Delete useWebSocket/WebSocketProvider and /ws integration — Remove dashboard/src/hooks/useWebSocket.tsx and the provider in App.tsx; verify no page imports it. Deps: all per-page migrations. Effort: S.
- [P1] [k8s-dashboard] Delete usePolling and legacy lib/api.ts — Remove the polling hook and the bearer-token fetch wrapper once all pages are off them. Deps: all per-page migrations. Effort: S.
- [P2] [k8s-dashboard] Playwright tests against kind cluster — Replace test/ui/test-server.js mock backend with a kind-based fixture: setup-kind.sh boots cluster, applies CRDs + sample CRs, port-forwards apiserver. Deps: WS/api removal, R1 CRDs. Effort: L.
- [P3] [k8s-dashboard] Document RBAC requirements for dashboard SA — `docs/dashboard/rbac.md` lists the minimal ClusterRole (get/list/watch on each CRD + Pods/Nodes/Events/Services); ship sample manifest. Deps: per-page migrations done. Effort: S.

---

# R9 — Local dev + spin-off integration (k8s-devx)

**Approach.** Current Tiltfile is bare: builds the dashboard via vite, runs tsc, builds one docker image, helm-installs a single chart against Colima k8s. After R3 splits the chart, Tilt must orchestrate three installs, hot-reload an operator binary, and watch CRD YAML for schema changes. websocket-gateway already has a sophisticated Tiltfile with shared-services auto-detect (via `$AGENT_HUB_ROOT/.shared-services.json`), live_update sync, and standalone/shared dual mode — that pattern should anchor the spin-off integration spec. live-video-streaming has plain k8s manifests (no helm yet) plus its own `distributed-core/` directory pin. Phased: (1) evolve Tiltfile to drive the post-R3 chart layout with hot reload; (2) author `docs/integration/spin-off.md` defining the contract a sibling repo must meet; (3) reference migrations for each consumer flagged as cross-repo handoff; (4) CI parity via kind. Per Constitution, every CRD addition triggers a handoff to all consumer agents.

## Phase 1 — Tiltfile evolution + local bootstrap

- [P1] [k8s-devx] Split Tiltfile into per-chart `k8s_yaml(helm(...))` blocks for crds/operator/dashboard — Replace single `helm()` call with three calls matching R3's chart split; chain `resource_deps` so CRDs install before operator before dashboard. Deps: R3-chart-split. Effort: S.
- [P1] [k8s-devx] Add `docker_build` for operator image with `live_update` sync of dist/controlplane/operator — Mirror websocket-gateway's pattern (sync src + restart pid 1). Deps: operator-binary-exists. Effort: M.
- [P1] [k8s-devx] Add `local_resource('crd-apply', cmd='kubectl apply -f helm/distributed-core-crds/templates/')` watching CRD YAML — Schema changes apply server-side without re-running helm. Deps: none. Effort: S.
- [P1] [k8s-devx] Wire dashboard vite dev server as `local_resource` with `serve_cmd='npx vite'` and port 5173 — Replace prod build path during dev for sub-second HMR. Deps: none. Effort: S.
- [P1] [k8s-devx] Define canonical port-forward map in Tiltfile (dashboard 9000, operator-metrics 8081, prom 9090, grafana 3000) — Single source of truth; document in `docs/dev/local-setup.md`. Deps: none. Effort: S.
- [P1] [k8s-devx] Author `scripts/dev-up.sh` one-command bootstrap (Colima start + cert-manager + kube-prometheus-stack + tilt up) — Idempotent; detects existing colima context. Deps: none. Effort: M.
- [P2] [k8s-devx] Add `scripts/dev-up.sh --backend=kind` alternative for Linux/CI — kind cluster create with config mapping the same ports. Deps: dev-up.sh. Effort: M.
- [P2] [k8s-devx] Add Tilt `config.define_string_list('enable')` flags to opt out of dashboard or prom stack — Faster inner loop when working on operator only. Deps: split-tiltfile. Effort: S.

## Phase 2 — Spin-off integration spec

- [P1] [k8s-devx] Author `docs/integration/spin-off.md` defining the Workload contract a consumer repo must satisfy — Sections: required Helm chart shape, image labels, /metrics endpoint, liveness/readiness probes, Application+Workload CR templates, optional ResourceClaim + AlertRule CRs. Deps: CRD-API-frozen. Effort: L.
- [P1] [k8s-devx] Define image label convention (`core.distributed.dev/workload`, `.../api-version`, `.../owner`) in spec — Operator reads labels to wire metrics scraping + ownership. Deps: spin-off-spec. Effort: S.
- [P1] [k8s-devx] Define mandatory /metrics endpoint shape — Must serve MetricsRegistry.formatPrometheus() output; spec documents required gauge/counter names. Deps: spin-off-spec, metrics-registry-stable. Effort: S.
- [P1] [k8s-devx] Author worked-example skeleton chart at examples/spin-off-skeleton/ (chart + Dockerfile + Tiltfile) — Concrete copy-pasteable starting point referenced from spec doc. Deps: spin-off-spec. Effort: M.
- [P1] [k8s-devx] Document Tiltfile extension recipe so a sibling repo joins the same Tilt session — Pattern: consumer Tiltfile reads `$AGENT_HUB_ROOT/.shared-services.json` (already in use by websocket-gateway). Deps: shared-services-pattern-documented. Effort: M.
- [P2] [k8s-devx] Document `live_update` mount of distributed-core source into spin-off Pods for cross-repo hot reload — Recipe: bind-mount ../distributed-core/dist into consumer container at /app/node_modules/@distributed-core/core/dist. Deps: spin-off-spec. Effort: M.

## Phase 3 — Reference spin-off migrations (all cross-repo)

- [P1] [k8s-devx] [CROSS-REPO] websocket-gateway migration plan: existing chart → Workload CR consumer — Plan document only (work happens in websocket-gateway repo). Maps current social-api-*.yaml + helm/ to Application + Workload CRs. Deps: spin-off-spec. Effort: M.
- [P1] [k8s-devx] [CROSS-REPO] live-video-streaming migration plan: kustomize manifests → Helm + Workload CRs — More invasive: lvs has no helm chart yet, just k8s/base + overlays. Deps: spin-off-spec. Effort: L.
- [P2] [k8s-devx] [CROSS-REPO] sqs-equivalent: bootstrap-as-Workload from day one (skeleton-only PR plan) — Plan a starter chart copying examples/spin-off-skeleton/. References docs/spinoffs/sqs-equivalent-v0.1-design.md. Deps: skeleton-chart, spin-off-spec. Effort: S.
- [P2] [k8s-devx] [CROSS-REPO] videonowandlater: bootstrap-as-Workload from day one (skeleton-only PR plan) — Same shape as sqs-equivalent task; flag that consumer repo doesn't exist yet. Deps: skeleton-chart. Effort: S.

## Phase 4 — Cross-repo handoff process

- [P1] [k8s-devx] Codify "every CRD release in core.distributed.dev triggers handoff" rule in CONTRIBUTING.md — Per Constitution; lists current consumer repos, owners, handoff doc path convention. Deps: none. Effort: S.
- [P1] [k8s-devx] Author handoff template `docs/handoff/_template-crd-release.md` — Sections: new/changed CRDs, breaking schema diffs, migration steps for consumers, reference to updated spin-off spec. Deps: handoff-rule-codified. Effort: S.
- [P2] [k8s-devx] Add release script that scans helm/distributed-core-crds/templates for diffs vs last tag and stub-generates handoff doc — Reduces friction so handoffs happen by default. Deps: handoff-template. Effort: M.

## Phase 5 — CI for local-dev parity

- [P1] [k8s-devx] GitHub Actions workflow `.github/workflows/k8s-smoke.yml` spinning up kind + helm install + smoke test — Runs on every PR; installs all three charts; asserts operator pod ready and one sample Application CR reconciles. Deps: split-tiltfile, dev-up.sh. Effort: M.
- [P1] [k8s-devx] Pre-merge `helm lint` for all three charts — Fast; fails on missing required values. Deps: charts-split. Effort: S.
- [P1] [k8s-devx] Pre-merge `helm template | kubeconform` validation against k8s 1.29/1.30/1.31 — Catches schema drift; uses kubeconform. Deps: charts-split. Effort: S.
- [P2] [k8s-devx] Pre-merge `kubectl apply --dry-run=server` against ephemeral kind for full server-side admission check — Catches issues helm template misses. Deps: kind-smoke-workflow. Effort: M.
- [P2] [k8s-devx] CI matrix job: install skeleton chart from examples/spin-off-skeleton/ to verify the spec stays implementable — Regression guard: if we change CRD shape and forget to update the skeleton, CI fails. Deps: skeleton-chart, kind-smoke. Effort: S.

## Phase 6 — Dev docs

- [P1] [k8s-devx] Author `docs/dev/local-setup.md` (Colima + Tilt one-shot) — Covers prereqs, scripts/dev-up.sh flow, port-forward map, troubleshooting. Deps: dev-up.sh. Effort: M.
- [P1] [k8s-devx] Author `docs/dev/spin-off-quickstart.md` — Five-minute path: copy examples/spin-off-skeleton/, edit three values, tilt up, see Workload reconcile in dashboard. Deps: skeleton-chart, spin-off-spec. Effort: M.
- [P2] [k8s-devx] Author `docs/dev/troubleshooting.md` covering common Colima/Tilt failure modes — Image not found, CRD not established, operator CrashLoopBackOff with metrics endpoint not bound. Deps: local-setup.md. Effort: S.
- [P3] [k8s-devx] Add `docs/dev/kind-vs-colima.md` decision matrix — When to choose each (kind = CI/Linux, Colima = local mac dev). Deps: dev-up.sh-kind. Effort: S.

## Cross-cutting / governance

- [P2] [k8s-devx] Add `make dev-doctor` script that prints versions of colima/tilt/helm/kubectl + active context + checks chart values render — Single command for "is my dev env sane?". Deps: dev-up.sh. Effort: S.
- [P3] [k8s-devx] Track dev-loop time-to-first-reconcile as a metric — Goal: under 90s from `tilt up` to first Application CR Ready=True; regress alert if it grows. Deps: kind-smoke-workflow. Effort: M.

---

# R10 — Parallel-infra removal + lift-out (k8s-cleanup)

**Approach.** Own removal of the parallel control-plane infrastructure under `src/controlplane/` (64 TS files). **None of these symbols are re-exported from `src/index.ts`** — per Constitution principle 1, they are implicitly internal and removable without a public-API deprecation cycle. The visible surface that *does* require deprecation is the two CLI commands (`agent-sidecar`, `dashboard`) plus `controlplane/index.ts` itself (which a downstream `dcore-control-plane` repo will import during transition). Five phases. Each removed file gets: pre-removal import scan, JSDoc @deprecated + console.warn in prior minor, coverage check confirming K8s replacement is tested, snapshot test asserting zero remaining imports, then the delete. Phase E lifts what survives into a spin-off repo.

## Phase 0 — Inventory and safety net

- [P1] [k8s-cleanup] Produce parallel-infra inventory CSV with file:line + replacement — Enumerate every file in src/controlplane/** with LOC, exported symbols, R-task replacement, consumer list. Deps: none. Effort: M.
- [P1] [k8s-cleanup] Author docs/migration/parallel-infra-removal.md table — One row per removed file: path, replacement, owning R-task, deprecation date, removal date. Deps: inventory CSV. Effort: S.
- [P1] [k8s-cleanup] Add ESLint rule `no-restricted-imports` for src/controlplane/** — Forbid new imports of controlplane internals from outside src/controlplane/ and src/cli/; prevents fresh coupling during migration. Deps: none. Effort: S.
- [P1] [k8s-cleanup] Add CI snapshot test: forbid imports of deprecated paths — Per-file allowlist; fails CI if a removed path reappears. Deps: ESLint rule. Effort: S.
- [P2] [k8s-cleanup] Coverage gate: replacement must hit 80% before delete — Script that maps removed file → replacement file and blocks removal PR if replacement coverage drops. Deps: inventory CSV. Effort: M.
- [P1] [k8s-cleanup] Constitution amendment proposal: control-plane carve-out clause — Document that src/controlplane/** is on a removal track and not subject to the standard additive-only rule once spin-off lands. Deps: none. Effort: S.
- [P1] [k8s-cleanup] Add @deprecated JSDoc + runtime warn helper `warnOnceDeprecated()` — Single utility used by every deprecated symbol; logs with stack-trace once per process. Deps: none. Effort: S.

## Phase A — Internal-only metrics + intelligence

- [P1] [k8s-cleanup] Deprecate MetricsAggregator (rollups) — Mark src/controlplane/metrics/MetricsAggregator.ts @deprecated. Deps: R6 PrometheusExporter shipped. Effort: S.
- [P1] [k8s-cleanup] Delete MetricsAggregator after one minor — Remove file + controlplane/index.ts re-export; CI snapshot guards. Deps: previous + one minor cycle. Effort: S.
- [P1] [k8s-cleanup] Deprecate MetricsTimeSeriesStore — Mark @deprecated; data lives in Prometheus TSDB. Deps: R6 Prometheus subchart in Helm. Effort: S.
- [P1] [k8s-cleanup] Delete MetricsTimeSeriesStore — Remove file, types from controlplane/index.ts. Deps: prior + R6 verified. Effort: S.
- [P2] [k8s-cleanup] Deprecate AlertHistory in-memory log — Superseded by K8s Events + Alertmanager (R6). Deps: R6 Alertmanager wiring. Effort: S.
- [P2] [k8s-cleanup] Delete AlertHistory + Alert* exported types — Remove and update controlplane/index.ts. Deps: prior. Effort: S.
- [P2] [k8s-cleanup] Deprecate AlertPipeline + WebhookSender — Replaced by Alertmanager routes + receivers. Deps: R6 Alertmanager config templates. Effort: S.
- [P2] [k8s-cleanup] Delete AlertPipeline + WebhookSender — Remove files, exports, and tests. Deps: prior. Effort: S.
- [P2] [k8s-cleanup] Deprecate PolicyEngine threshold rules — Replaced by PrometheusRule CR (R6). Deps: R6 PrometheusRule examples. Effort: S.
- [P2] [k8s-cleanup] Decision spike: keep or kill AnomalyDetector — May do something Prometheus recording rules can't. Produce 1-page decision doc; default = kill. Deps: R6 recording-rule catalog. Effort: M.
- [P2] [k8s-cleanup] Delete PolicyEngine + AnomalyDetector + AutoScaler — Remove src/controlplane/intelligence/** after spike resolves. Deps: spike + HPA story from R7. Effort: M.
- [P3] [k8s-cleanup] Remove src/controlplane/intelligence/ directory and all index.ts exports — Final folder cleanup once last file deleted. Deps: prior. Effort: S.

## Phase B — Orchestration internals (Sidecar, ProcessManager, ManagedServices)

- [P1] [k8s-cleanup] Deprecate SidecarAgent (WS-connected agent) — Mark @deprecated; replacement is kubelet via R7. Deps: R7 WorkloadController + Pod spec. Effort: M.
- [P1] [k8s-cleanup] Handoff doc: agent-sidecar → kubelet migration — Step-by-step for downstream consumers of `dcore agent-sidecar`. Deps: prior. Effort: S.
- [P1] [k8s-cleanup] Delete SidecarAgent + CLI command after one minor — Remove src/controlplane/agent/SidecarAgent.ts and src/cli/commands/agent-sidecar.ts. Deps: prior + minor cycle. Effort: M.
- [P1] [k8s-cleanup] Deprecate ProcessManager (fork/kill) — Replaced by K8s Pod lifecycle. Deps: R7 Pod templates verified. Effort: S.
- [P1] [k8s-cleanup] Delete ProcessManager + DependencyManager — Both fall together with SidecarAgent. Deps: prior + SidecarAgent removed. Effort: S.
- [P1] [k8s-cleanup] Deprecate ManagedServiceOrchestrator — Superseded by real backends + Helm subcharts (R3+R7). Deps: R3 Helm subcharts for Redis/SQS-equiv/lock service. Effort: M.
- [P1] [k8s-cleanup] Delete ManagedServiceOrchestrator — Remove file + services/redis/**, services/sqs/**, services/locks/**. Deps: prior. Effort: M.
- [P2] [k8s-cleanup] Deprecate ScaleStep + ScalingController — Replaced by K8s API patch on Deployment.spec.replicas + ScalingPolicy CR (R7). Deps: R7 ScalingPolicy CRD. Effort: S.
- [P2] [k8s-cleanup] Delete ScaleStep, ScalingController, RebalanceController, ChaosController, ConfigController — Whole src/controlplane/operations/** folder. Deps: R7 controllers handle each domain. Effort: M.
- [P2] [k8s-cleanup] Deprecate RunbookEngine + step library — Replaced by RunbookController creating K8s Jobs (R2+R7). Deps: R2 RunbookController + Job templates. Effort: M.
- [P2] [k8s-cleanup] Delete RunbookEngine, ScaleStep, RebalanceStep, WaitStep, ConditionalStep — Remove src/controlplane/runbooks/**. Deps: prior. Effort: S.
- [P2] [k8s-cleanup] Deprecate ConsumerRegistry, ConsumerAgent, AgentProtocol — Replaced by ConsumerGroup CR if still needed (R1+R2). Deps: R1 decision on ConsumerGroup CRD. Effort: S.
- [P2] [k8s-cleanup] Delete src/controlplane/consumers/** directory — Includes commands subfolder. Deps: prior. Effort: S.
- [P2] [k8s-cleanup] Deprecate MockResourceProvider + ResourceCatalog — Replaced by ResourceClaim CR (R1+R2+R7). Deps: R1 ResourceClaim CRD. Effort: S.
- [P2] [k8s-cleanup] Delete src/controlplane/resources/** — Remove MockResourceProvider, ResourceCatalog, types.ts. Deps: prior. Effort: S.

## Phase C — Dashboard backend (HTTP/WS server, router, static)

- [P1] [k8s-cleanup] Deprecate ApiRouter regex router — src/controlplane/api/ApiRouter.ts (103 LOC) plus all api/routes/** (16 route files) and middleware replaced by direct K8s API calls + per-CRD endpoints (R8). Deps: R8 dashboard talking to K8s API. Effort: M.
- [P1] [k8s-cleanup] Delete src/controlplane/api/** — Removes ApiRouter, validation, middleware/{cors,auth}, all 16 routes/*.ts. Deps: prior + R8 dashboard cutover verified. Effort: M.
- [P1] [k8s-cleanup] Deprecate WebSocketBroadcaster — Replaced by K8s watch streams (R8). Deps: R8 watch-stream client in dashboard. Effort: S.
- [P1] [k8s-cleanup] Delete WebSocketBroadcaster — Remove file + index.ts export. Deps: prior. Effort: S.
- [P1] [k8s-cleanup] Deprecate ControlPlaneServer (raw http.Server, 454 LOC) — Mark @deprecated; replacement is operator + dashboard image, optional BFF reuses HTTPAdapter (R8). Deps: R8 dashboard image shipped. Effort: M.
- [P1] [k8s-cleanup] Handoff doc: `dcore dashboard` CLI → dashboard pod migration — Document Helm install path; this CLI command is the second of two external surfaces removed. Deps: prior. Effort: S.
- [P1] [k8s-cleanup] Delete ControlPlaneServer + ControlPlaneConfig + dashboard CLI — Remove ControlPlaneServer.ts, ControlPlaneConfig.ts, src/cli/commands/dashboard.ts after one minor. Deps: prior + minor cycle. Effort: M.
- [P2] [k8s-cleanup] Deprecate serveStatic — src/controlplane/ui/serveStatic.ts replaced by dashboard image with nginx (R3). Deps: R3 dashboard image. Effort: S.
- [P2] [k8s-cleanup] Delete src/controlplane/ui/** — Remove serveStatic and any bundled assets. Deps: prior. Effort: S.
- [P2] [k8s-cleanup] Deprecate TopologySnapshot + TopologyDiff — Replaced by K8s API queries + ClusterMember CR (R8). Deps: R8 ClusterMember CRD. Effort: S.
- [P2] [k8s-cleanup] Delete src/controlplane/topology/** — Remove TopologySnapshot, TopologyDiff. Deps: prior. Effort: S.

## Phase D — Auth (TokenManager + .dcore-token)

- [P1] [k8s-cleanup] Deprecate TokenManager bearer-token auth — Replaced by K8s RBAC + ServiceAccount tokens (R5). Deps: R5 RBAC manifests + ServiceAccount wiring. Effort: S.
- [P1] [k8s-cleanup] Deprecate `.dcore-token` file management — File-based token replaced by K8s Secret. Deps: R5 Secret templates. Effort: S.
- [P1] [k8s-cleanup] Migration shim: read SA token if `.dcore-token` absent — Bridge release that prefers /var/run/secrets/kubernetes.io/serviceaccount/token. Deps: R5. Effort: S.
- [P1] [k8s-cleanup] Delete TokenManager + auth middleware — Remove src/controlplane/auth/TokenManager.ts + api/middleware/auth.ts. Deps: Phase C delete + minor cycle. Effort: S.
- [P2] [k8s-cleanup] Remove `.dcore-token` codepaths from CLI bootstrap — Strip remaining file-token reads from any CLI path. Deps: prior. Effort: S.

## Phase E — Spin-off repo (`dcore-control-plane`)

- [P1] [k8s-cleanup] RFC: spin-off repo name + scope (`dcore-control-plane`) — Document boundary: operator + CRDs + dashboard go; transport/gossip/cluster stay in distributed-core. Deps: Phases A–D mostly landed. Effort: M.
- [P1] [k8s-cleanup] Revisit hub#16 publish-as-package — Spin-off repo must consume distributed-core via npm artifact. Reopen prior decision; produce go/no-go. Deps: prior. Effort: M.
- [P1] [k8s-cleanup] Module boundary mapping — Per-file ledger: stays / moves / deleted. Cross-reference R1–R9 ownership. Deps: spin-off RFC accepted. Effort: M.
- [P1] [k8s-cleanup] Create dcore-control-plane repo skeleton (scaffold only) — Empty repo with package.json depending on published distributed-core@^X. Deps: publish-as-package decision. Effort: M.
- [P1] [k8s-cleanup] Move surviving src/controlplane/** to spin-off repo — Whatever survived Phases A–D gets relocated with git history preserved (`git filter-repo`). Deps: skeleton repo. Effort: L.
- [P1] [k8s-cleanup] Delete src/controlplane/ directory from distributed-core — Final removal; empty parent folder gone. Deps: move complete + downstream consumers updated. Effort: S.
- [P1] [k8s-cleanup] Update distributed-core src/index.ts (no controlplane re-exports) — Confirm nothing leaks. Add CI assertion that src/controlplane does not exist. Deps: prior. Effort: S.
- [P1] [k8s-cleanup] Constitution update for distributed-core — Remove control-plane references; restate library scope. Deps: prior. Effort: S.
- [P2] [k8s-cleanup] Coordinated release plan: distributed-core vN.0 + dcore-control-plane v0.1 — Versioning and release-day runbook across both repos. Deps: prior. Effort: M.
- [P2] [k8s-cleanup] Update CHANGELOG with full removal table — Final summary: every removed path with replacement and migration date. Deps: prior. Effort: S.
- [P3] [k8s-cleanup] Archive removal artifacts (CSV, snapshots, ESLint rule) — Move tooling that was migration-only into tools/archived/ or delete. Deps: prior. Effort: S.

---

## Ingestion notes for agent-hub

Each task is one line, parseable: `- [P{1-3}] [<tag>] <title> — <description>. Deps: <hub# or none>. Effort: S|M|L.`

Suggested ingest approach:
1. Parse this file with a script (one-line-per-task makes it grep-friendly).
2. For each task, create a hub task with `agent_name=distributed-core`, priority from `[P1|P2|P3]`, tag list including the bracketed tag.
3. Set `Deps:` field by matching dependency strings to hub IDs (manual pass for cross-R deps).
4. Mark `[CROSS-REPO]` tasks with consumer-repo handoffs to the relevant agent (websocket-gateway, live-video-streaming, etc.) per Constitution principle 7.

## Constitutional alignment check

- ✅ **Additive over breaking** — every deletion goes through `@deprecated` + one-minor cycle for exported symbols (CLI commands, controlplane/index.ts re-exports). Internal symbols (anything not in src/index.ts) are removed directly per the "implicitly internal" rule.
- ✅ **Build on pull signal** — operator-dispatched work; spin-off projects (websocket-gateway, live-video-streaming, sqs-equivalent, videonowandlater) are explicit consumers. R4 library helpers are explicitly deferred until N=2 consumer pull.
- ✅ **Tests for every exported symbol** — R10 includes a coverage gate; R2 includes envtest; R8 includes Playwright on kind.
- ✅ **One logical change per commit** — each task is sized for atomic commit.
- ✅ **Versioned releases** — coordinated release plan in Phase E.
- ✅ **Public API changes require handoffs** — R9 phase 4 codifies the rule + template; R10 includes explicit handoff docs for the two CLI commands.
- ✅ **Constitution stays intact** — no proposed amendment to mission/scope/principles. The control-plane carve-out clause (R10 phase 0) is operator-pre-approved, additive only.
