# Assessment: social-api absorption readiness

**Date:** 2026-05-07
**In response to:** `websocket-gateway/.planning/HANDOFF-distributed-core-social-api-absorption.md` (2026-05-06)
**Authors:** distributed-core (4 parallel audit agents)

---

## TL;DR

The handoff's overall model is sound — three of social-api's five concerns belong here long-term. **But the handoff is built on three outdated or incorrect claims about distributed-core's current state**, and the §5 stabilization list is correctly scoped but undersells the work in two of the six items. We have a real path to land Phase A, but it requires honest work on `ApplicationModule v1` first — not just a freeze.

---

## Corrections to the handoff's mental model

| Handoff claim | Reality | Source |
|---|---|---|
| "`ResourceClaim` runtime doesn't exist; schema only" | Has a 322-line controller (`src/controlplane/k8s/resources/ResourceClaimController.ts`) provisioning `redis \| postgres \| sqs \| kafka` as StatefulSets+Services, plus `ResourceClaimDrain.ts`. Runtime *lags* the Helm schema, but exists. The shape is "give me a backing service," not "give me an approval ticket" — so still wrong tool for approvals, but for a different reason. | CRD audit |
| "`ResourceTypeDefinition.placementStrategy` (§6 contract concern)" | That field does not exist. There's a `defaultDistributionStrategy: DistributionStrategy` enum (no extension point) on `ResourceTypeDefinition`. The actual `PlacementStrategy` interface lives in a parallel subsystem (`src/routing/types.ts:61-67`) and isn't wired into the type definition. Two parallel placement vocabularies today. | Resource-layer audit |
| "Operator dashboard renders any `ApplicationModule` uniformly today, just may have bespoke pipeline rendering" | Nothing renders `ApplicationModule.getDashboardData()` at all. Grep returns only the three definition sites; the React dashboard is 100% K8s-CR-driven via `kubeFetch` against `applications`/`workloads`/`clustermembers` GVRs. The dashboard contract is **dead code on the rendering side**. Modules render only insofar as they create CRs. | Operator audit |

These aren't blockers — but they change the shape of the work for Phases C and D.

---

## §5 stabilization list — our position

### §5.1 ApplicationModule v1 contract — **biggest gap**

The handoff treats this as "freeze v1." It's more like "design v1 against a second consumer." Concrete state today:

- **Lifecycle has a real bug.** `ApplicationModule.start():58-65` does not wrap `onStart` in try/catch; if `onStart` throws, state stays `RUNNING` even though start failed. `module:started` is also not emitted. This is fixable independently — file as P1.
- **Context smuggles `pubsub` via `configuration: Record<string, unknown>`** (`PipelineModule.ts:321-327`). Any second consumer that needs `PubSubManager` will silently fail. Fix: typed `context.pubsub?: PubSubManager`.
- **`ResourceRouter` is intentionally not on `ApplicationModuleContext`** (PipelineModule comment at `:355-357`). PipelineModule works around this by listening to `clusterManager.on('member-left', ...)`. Decide whether to expose or formalize the workaround.
- **`getRouter()` does not exist.** Phase A is blocked on this — handoff §A explicitly assumes it. Greenfield design needed: signature, auth-injection, mount-prefix, versioning, whether Express becomes a peer dependency.
- **Dashboard schema is PipelineModule-shaped.** `summary.{activeConnections, throughput}` are RPC-server vocabulary that PipelineModule already bends (`runsActive` stuffed into `activeConnections`). `charts[].data: unknown` defeats the contract — every consumer must type-narrow.
- **`createResource`/`scaleResource`/`deleteResource` are required abstract methods** that PipelineModule implements as no-ops for `scaleResource`. DocumentsApproval and a self-registered `Application` will too. These should be optional or moved to a `ResourceProducingModule` mixin.
- **Error/restart policy is "log and leave."** No supervisor, no retry, no health-driven recycle. `healthCheck()` is read-only and hardcodes `errorRate < 0.1` against `metrics.performance.errorRate` — RPC vocabulary that doesn't fit ingest.

**Effort:** M-L overall. Recommended path: prototype `IngestModule` against the current contract (handoff already named this in risk §1 — agreed) before any freeze. Each gap surfaced by the prototype gets resolved before v1 is committed.

### §5.2 CRD coverage gaps

- **Schema drift between TS and Helm is a real bug.** Three CRDs have it: `Workload` (TS supports `cron`, Helm enum doesn't, but `WorkloadReconciler.buildCronJob` exists), `Application` (`ApplicationController.ts:93` reads `spec.workloads` not in Helm), `ResourceClaim` (controller-side type uses `spec.workload + spec.type` while Helm has `consumers[] + kind + resourceClassName + connectionSecretRef`). Pick one source of truth per CRD and reconcile.
- **`Policy` is metric-threshold-only** (`metric, operator, threshold, action`). Approvals workflow shape (n-of-m, timeoutAction, approver identity, audit chain) doesn't fit. Recommend a dedicated `Approval` CRD modeled on `pipeline/types.ts:162 ApprovalNodeData`.
- **`PipelineRun` is in-memory only.** When social-api hands pipelines off, this needs CRD promotion for cross-process visibility.
- **`Ingest` warrants a new CRD pair**: `IngestSource` (adapter type, credential ref, mapping rules) + `IngestRun` (analogous to `RunbookExecution` / `PolicyExecution`). Reusing `Workload(cron)` for the runner pod is fine; the *what to ingest* declaration belongs in its own kind.
- **`RunbookExecution` and `PipelineRun` should stay separate.** Different abstractions: ops-authored imperative procedure vs user-authored content workflow. Don't collapse.

**Effort:** M for IngestSource/IngestRun + Approval CRDs. S each for the schema-drift fixes. L to promote PipelineRun.

### §5.3 ResourceClaim runtime

Largely **already done** (322 LOC controller). Real gap is the schema/controller drift — the Helm schema has richer fields (`consumers[]`, `accessMode`, `connectionSecretRef`, `endpoints`) that the controller doesn't yet implement. Effort: **M** to close the drift, not L to build from scratch.

### §5.4 Operator dashboard module-awareness

**The premise is wrong.** There is no module-aware rendering today, generalized or pipeline-specific. The dashboard pulls everything from K8s CRs. The path forward is *not* "generalize the existing rendering" — it's "decide whether `getDashboardData()` is dead code or whether to wire a real consumer." Two options:

- **(A) Delete `getDashboardData()`** as dead code. Module observability happens via CRs (already uniform). Effort: S.
- **(B) Wire the existing API** to a `/api/modules/{id}/dashboard` proxy in the dashboard CLI; React app consumes uniformly. Effort: M.

Recommend (A). The CR-driven path is already working and uniform; adding a parallel rendering surface is two-things-to-keep-in-sync.

### §5.5 Versioning + back-compat policy

No documented compatibility window today. social-api pinning `v0.14.2` is the only signal. Recommend: file an ADR for "N-2 minors supported" + a compatibility matrix in `README.md`. Effort: S (policy doc, not implementation).

### §5.6 Module distribution

`package.json` exports are library-only. No sub-packages. If `IngestModule` lands in the main package, every consumer carries Drive/S3/Confluence/Jira adapter code. Recommend: `./applications/ingest` subpath export (already used for `./applications/pipeline`); peer-dependency for adapter SDKs. Effort: S per module.

---

## §7 Open questions — distributed-core's positions

1. **Library or runtime?** Both, but the **library is the supported public surface today**. The operator (`src/controlplane/operator/`) is explicitly tagged for extraction to a `dcore-operator` repo (per its README); it imports nothing from the rest of `distributed-core`. Position: library is committed; runtime is provisional. Operator extraction unblocks this question fully.
2. **Does distributed-core want to own HTTP?** Already does for *library* primitives (`AdmissionHttpServer`, `HttpMerkleServer`, forwarding servers, transport adapters). For *modules*: ship handlers, let consumers wire them — no Express dependency in the core path. The router contract on `ApplicationModule` should be framework-agnostic (`(req, res) => void` or a plain handler list, not `Router`).
3. **CRD storage.** K8s API server. Pipeline's 60s DDB sync is wrong direction — it should read from a K8s informer. Filed as background concern; not blocking.
4. **Multi-tenancy.** Absent today. Need a first-class `tenantId` (or `scope: { tenantId, groupId }`) on `ResourceMetadata`, plus indexed `getResourcesByTenant`. Position: add it before Phase B lands so ingest doesn't bake tenant smuggling into `applicationData`.
5. **Auth.** Two layers today: K8s RBAC for control-plane (`TokenReviewer`, `SubjectAccessReviewer`), and the per-module `ApprovalAuthorizer` hook that PipelineExecutor takes in config. **`ApplicationModule` itself has zero auth hooks.** Position: add an `authorizeRequest(ctx) => boolean | Promise<boolean>` hook + a context-level `authProvider` so Cognito or a bypass flag plug in via config.

---

## Proposed action items, prioritized

**Tier 1 — concrete bugs (file regardless of absorption timeline)**

- Fix `ApplicationModule.start()` state-on-throw (state lies as RUNNING when `onStart` throws). S. P1.
- Fix `Application` CRD API-group mismatch — controller uses `core.distributed.dev`; dashboard + schemas use `distributed-core.dev` (`ApplicationController.ts:16` vs `crd-schemas.ts`). XS. P1.
- Wire `operatorCommand` into `src/cli/index.ts` dispatch (currently absent from the switch). XS. P2.

**Tier 2 — Phase A blockers (must land before pipeline HTTP relocation)**

- ApplicationModule v1 RFC: lifecycle (add `INITIALIZED` state, document re-entry), context shape (typed `pubsub`, optional `httpRouter`, optional `authProvider`), HTTP router contract (framework-agnostic), error policy ("log and leave" documented as the contract; restart policy deferred), dashboard schema (`getDashboardData()` deleted unless we commit to a renderer). M.
- Reconcile `Workload` / `Application` / `ResourceClaim` schema drift between TS and Helm (one source of truth per CRD). S each.
- Prototype `IngestModule` against current contract before freeze (validates the v1 RFC). M.

**Tier 3 — Phase B–C enablers**

- Add `placementStrategy?: PlacementStrategy` field to `ResourceTypeDefinition`; have `ResourceRegistry.createResource` consult it when `nodeId` is unset. S.
- Add per-type subscribe API on `ResourceRegistry`: `onResourceType(typeName, eventType, handler)`. S.
- Add `tenantId` to `ResourceMetadata` + `getResourcesByTenant` indexed lookup + tenant in `ResourceEvent`. M.
- New `IngestSource` + `IngestRun` CRDs (after Phase B prototype validates the shape). M.
- New `Approval` CRD modeled on `pipeline/types.ts:162 ApprovalNodeData`. M.

**Tier 4 — polish + reconciliation**

- Decide `getDashboardData()` fate (delete vs wire). S/M.
- Replace `ProductionScaleResourceManager.createResourceWithPlacement` hardcoded literal switch with the routing `PlacementStrategy` interface. M.
- Document compatibility window (N-2 minors) + matrix. S.
- Sub-package exports for `./applications/ingest`, `./applications/documents-approval`. S each.
- Wire unused `RESOURCE_SCALED` / `RESOURCE_HEALTH_CHANGED` / `CAPACITY_THRESHOLD_EXCEEDED` events or remove from public enum. S.
- Promote `PipelineRun` to a CRD when Phase A relocates pipeline HTTP. L.

---

## Recommended ordering

1. **Now:** Tier 1 bugs (XS-S each, no coordination needed).
2. **Before social-api signals "ready for Phase A":** Tier 2 (ApplicationModule v1 RFC + IngestModule prototype + schema drift fixes).
3. **In parallel with social-api building Phase A:** Tier 3 (resource-layer enablers — they don't block Phase A but they do block Phase B).
4. **Continuous:** Tier 4 polish.

---

## What we're committing to

- We will land Tier 1 bugs in the next minor.
- We will run the ApplicationModule v1 RFC + IngestModule prototype as a single coordinated pass before committing v1 — agreed with handoff §1 risk.
- We will hold off coupling new contracts in Tier 2/Tier 3 until the RFC is settled (avoid the same trap a second time).
- We will reply to social-api with this assessment + the corrections to the mental model so they can update their own planning.

We are NOT committing to:

- A timeline. Tier 2 is "before Phase A is ready for review" not "by date X".
- Express as a hard dependency. Router contract will be framework-agnostic.
- Restart/supervision policy beyond documenting current behavior. That's a separate research project.
- CRD storage abstraction. K8s API server is the answer; the DDB sync in PipelineModule is technical debt to clean up, not a contract to ship.
