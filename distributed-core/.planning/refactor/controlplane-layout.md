# Refactor: controlplane subfolder layout

**Status:** executed — see commit '[refactor] reorganize src/controlplane/ into N subfolders'

---

## Survey (HEAD, 2026-05-06)

`src/controlplane/` contains ~7054 LOC across two sub-trees:

```
agent/                    →  DependencyManager (deprecated bootstrap helper)
index.ts
k8s/
  alerting/               →  AlertRuleEventController
  auth/                   →  NodeKeySecretManager, SubjectAccessReviewer, TokenReviewer
  metrics/                →  CrdMetricEmitter
  operator/               →  8 framework primitives + 10 domain controllers  ← PROBLEM
  resources/              →  ResourceClaimController, ResourceClaimDrain
  scaling/                →  HpaBuilder, ScalingPolicyReconciler, types
  webhooks/               →  ConversionWebhook
  workload/               →  11 files (generators + builders + reconciler)
operator/
  cmd/operator.ts         →  bootstrap entry point
  index.ts
  leaderElection.ts
  reconcilers/            →  RunbookExecutionController (job-spawning variant), ScaleWorkloadStep
```

`k8s/operator/` is the pain-point: it mixes generic framework infrastructure
(Controller, Manager, Workqueue, EventRecorder, Finalizers, InformerFactory,
OwnerRefs, ReconcileLogger) with 10 domain-specific controllers.

---

## Buckets

| Bucket | Rationale | Files |
|---|---|---|
| `k8s/operator/` (framework) | Generic infrastructure; imported by all controllers | Controller, Manager, Workqueue, EventRecorder, Finalizers, InformerFactory, OwnerRefs, ReconcileLogger |
| `k8s/alerting/` | All alert + anomaly concern | AlertRuleEventController *(existing)*, **+AlertRuleController**, **+AnomalyRuleController** |
| `k8s/workload/` | Workload generation + lifecycle | existing generators *(unchanged)*, **+WorkloadController**, **+WorkloadStatusProjector** |
| `k8s/scaling/` | HPA + scaling policy | HpaBuilder, ScalingPolicyReconciler, types *(existing)*, **+ScalingPolicyController** |
| `k8s/policy/` *(new)* | Policy compilation + execution | **PolicyController**, **PolicyExecutionController** |
| `k8s/runbook/` *(new)* | Runbook validation + step execution | **RunbookController**, **RunbookExecutionController** |
| `k8s/application/` *(new)* | Application namespace + SA lifecycle | **ApplicationController** |

`operator/` (top-level) and `k8s/auth/`, `k8s/metrics/`, `k8s/resources/`, `k8s/webhooks/`, `agent/` are left unchanged.

---

## File → target mapping

| From | To |
|---|---|
| `k8s/operator/AlertRuleController.ts` | `k8s/alerting/AlertRuleController.ts` |
| `k8s/operator/AnomalyRuleController.ts` | `k8s/alerting/AnomalyRuleController.ts` |
| `k8s/operator/WorkloadController.ts` | `k8s/workload/WorkloadController.ts` |
| `k8s/operator/WorkloadStatusProjector.ts` | `k8s/workload/WorkloadStatusProjector.ts` |
| `k8s/operator/ScalingPolicyController.ts` | `k8s/scaling/ScalingPolicyController.ts` |
| `k8s/operator/PolicyController.ts` | `k8s/policy/PolicyController.ts` |
| `k8s/operator/PolicyExecutionController.ts` | `k8s/policy/PolicyExecutionController.ts` |
| `k8s/operator/RunbookController.ts` | `k8s/runbook/RunbookController.ts` |
| `k8s/operator/RunbookExecutionController.ts` | `k8s/runbook/RunbookExecutionController.ts` |
| `k8s/operator/ApplicationController.ts` | `k8s/application/ApplicationController.ts` |

---

## Import updates required

Each moved file's relative imports change:

| Pattern | Old | New |
|---|---|---|
| framework primitive | `'./Controller'` | `'../operator/Controller'` |
| framework primitive | `'./EventRecorder'` | `'../operator/EventRecorder'` |
| framework primitive | `'./Finalizers'` | `'../operator/Finalizers'` |
| workload types (from workload/) | `'../workload/*'` | `'./*'` |
| workload types (from alerting/, policy/, runbook/, application/) | unchanged | unchanged |
| scaling types (from scaling/) | `'../scaling/*'` | `'./*'` |
| sibling in same new folder | `'./*'` | `'./*'` (unchanged) |

**External callers** — only one file outside controlplane imports from the moved region:
- `src/operator/OperatorMetricsServer.ts` imports `ControllerMetrics` from `k8s/operator/Controller`
  — `Controller.ts` stays in `k8s/operator/`, so **no change needed**.

No test files import any of the 10 moved controllers directly.
