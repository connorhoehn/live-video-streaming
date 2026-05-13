# distributed-core-crds

Helm chart that installs the Kubernetes CustomResourceDefinitions (CRDs) for
the distributed-core platform. Install this chart **before** the operator or
dashboard charts.

## CRDs installed

| Kind | Group | API Version |
|---|---|---|
| Application | distributed-core.dev | v1alpha1 |
| Workload | distributed-core.dev | v1alpha1 |
| ClusterMember | distributed-core.dev | v1alpha1 |
| ResourceClaim | distributed-core.dev | v1alpha1 |
| AlertRule | distributed-core.dev | v1alpha1 |

## Installation

```bash
helm install dcore-crds ./helm/distributed-core-crds
```

## Why `templates/` instead of the Helm-native `crds/` directory?

Helm has two ways to ship CRDs:

| Approach | Upgrade behavior | Deletion behavior | Ownership |
|---|---|---|---|
| `crds/` directory (Helm-native) | Helm installs on first `helm install` only — **never upgrades CRDs**, even on `helm upgrade` | Not deleted on `helm uninstall` (always kept) | Helm does **not** track these in its release secret |
| `templates/` directory (this chart) | Helm upgrades CRDs on every `helm upgrade`, like any other resource | Controlled by `helm.sh/resource-policy` annotation | Helm **tracks** ownership; `helm status` reports them |

We place CRDs in `templates/` because:

1. **Schema upgrades work automatically.** When a CRD gets a new field or a
   validation change, `helm upgrade dcore-crds ./helm/distributed-core-crds`
   applies the new schema. With `crds/`, operators would need to manually
   `kubectl apply` every schema change.

2. **`helm status` shows CRDs.** Platform operators can verify which CRDs are
   installed and at what version without grepping `kubectl get crd`.

3. **`helm.sh/resource-policy: keep` gives the same deletion safety.** The
   annotation prevents `helm uninstall` from deleting the CRDs (and all CR
   instances), so we get the retention guarantee that `crds/` provides by
   default — without losing upgrade tracking.

The `helm.sh/resource-policy: keep` annotation is **hard-coded** in every CRD
template. It is not toggled by `values.yaml` — this is intentional. Accidentally
setting a values flag to `false` and deleting all production CRs would be a
catastrophic data-loss event.

## Why a separate CRD chart?

CRDs are cluster-scoped and must exist before any CR instances are created.
Bundling CRDs inside the operator chart creates a race condition on upgrades:
Helm applies templates in an unspecified order, so the operator pod may start
before its CRDs are registered.

A dedicated CRD chart installs CRDs first, then the operator chart starts the
controller that reconciles those CRDs.

## Retention on uninstall

All CRDs carry the `helm.sh/resource-policy: keep` annotation. Running
`helm uninstall dcore-crds` will NOT delete the CRDs — this prevents
accidental data loss (all CR instances would be deleted along with the CRD).

To remove CRDs and all their instances, delete them manually:

```bash
kubectl delete crd \
  applications.distributed-core.dev \
  workloads.distributed-core.dev \
  clustermembers.distributed-core.dev \
  resourceclaims.distributed-core.dev \
  alertrules.distributed-core.dev
```

## Values

| Key | Default | Description |
|---|---|---|
| `crds.keep` | `true` | Controls whether `helm.sh/resource-policy: keep` annotation is documented in this chart's values. The annotation is hard-coded in the CRD templates; this key is a documentation toggle only. |
