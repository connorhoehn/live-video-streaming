# Upgrade guide

This guide covers upgrading the distributed-core Helm charts across versions.
For the initial migration from the v0.1.0 single chart, see
[migration-from-0.1.md](migration-from-0.1.md).

## Golden rule: CRDs first

Helm does not upgrade CRDs in a chart `upgrade` run — this is a Helm
limitation by design. Always upgrade the CRD chart **before** upgrading the
operator or dashboard charts:

```bash
# 1. Upgrade CRDs
helm upgrade dcore-crds ./helm/distributed-core-crds

# 2. Upgrade operator (reads the new CRD schema)
helm upgrade dcore-operator ./helm/distributed-core-operator

# 3. Upgrade dashboard
helm upgrade dcore-dashboard ./helm/distributed-core-dashboard
```

If you use the umbrella chart, Helm processes sub-charts in dependency order,
but the CRD sub-chart must still be installed as a standalone release first
(umbrella upgrades do not re-run CRD installs either):

```bash
helm upgrade dcore-crds ./helm/distributed-core-crds   # standalone CRD release
helm upgrade dcore ./helm/distributed-core             # umbrella for the rest
```

### Why Helm skips CRDs on upgrade

Helm only creates CRDs on `helm install`. On `helm upgrade` it skips them
to avoid accidentally overwriting a manually patched schema. If a new chart
version adds or changes a CRD field, you must apply the change manually or
via the dedicated CRD chart upgrade above.

## Helm hook behavior during upgrades

The test hooks (`helm.sh/hook: test`) run only when you explicitly call
`helm test` — they do not fire during `helm upgrade`. Run them after each
upgrade to verify connectivity:

```bash
helm test dcore-operator
helm test dcore-dashboard
```

The `hook-delete-policy: before-hook-creation,hook-succeeded` annotation
ensures stale test pods are cleaned up automatically on the next `helm test`
run.

## Rollback caveats

### Operator rollback

Rolling back the operator is safe provided the CRDs have not changed. If the
upgrade introduced new CRD fields, the old operator binary may not understand
them. In that case:

1. Roll back the operator: `helm rollback dcore-operator`
2. Check CRD field compatibility — if the old operator logs `unknown field`
   errors, you must also remove the new CRD fields manually or roll forward.

### Dashboard rollback

The dashboard is stateless; rollback is always safe:

```bash
helm rollback dcore-dashboard
```

### CRD rollback

**Do not roll back CRDs unless you are certain no live resources use the
fields being removed.** Removing a required field from a CRD while resources
with that field exist will cause the operator's validation webhook to reject
those objects.

If you must roll back a CRD:
1. Drain all affected custom resources to a backup (e.g., `kubectl get
   workloads -A -o yaml > backup.yaml`).
2. Apply the old CRD schema: `kubectl apply -f old-crds/`.
3. Roll back the operator: `helm rollback dcore-operator`.
4. Restore resources as needed.

## Breaking-change matrix

| Chart version | Breaking change | Migration action |
|---|---|---|
| `distributed-core-crds` 0.1.0 | First release; no prior version | Initial install only |
| `distributed-core-operator` 0.1.0 | First release | Initial install only |
| `distributed-core-dashboard` 0.1.x → 0.2.0 | `dashboard.tokenSecret` removed; replaced by `auth.tokenSecret` + `auth.existingSecret`. NetworkPolicy added (default enabled). | Rename `--set dashboard.tokenSecret` to `--set auth.tokenSecret` or migrate to `auth.existingSecret`. If cluster does not enforce NetworkPolicy, add `--set networkPolicy.enabled=false`. |

## Checking installed versions

```bash
helm list -A
helm history dcore-operator
helm history dcore-dashboard
```

## Validating after upgrade

```bash
# Run helm tests
helm test dcore-operator
helm test dcore-dashboard

# Check operator is reconciling
kubectl get workloads -A
kubectl get clustermembers -A

# Tail operator logs for errors
kubectl logs -l app.kubernetes.io/name=distributed-core-operator -f
```
