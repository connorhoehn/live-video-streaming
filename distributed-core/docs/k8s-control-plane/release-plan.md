# Coordinated Release Plan: distributed-core vN.0 + dcore-control-plane v0.1

This document describes the versioning strategy and release-day runbook for
the eventual split of distributed-core into two packages:

- **`distributed-core`** — core library (cluster, pipeline, KVStore, transport, metrics)
- **`dcore-control-plane`** — K8s operator, controllers, CRDs, Helm charts

## Prerequisites (all must be true before cutting)

- [ ] `src/controlplane/` has been moved to the spin-off repo (hub#1672)
- [ ] Downstream consumers (live-video-streaming, websocket-gateway, vnl-ads)
      have been updated to import from `dcore-control-plane` (hub#1673)
- [ ] `helm/distributed-core-crds` passes `helm lint`, kubeconform, and the
      `helm-kind-smoke` CI job on main
- [ ] All controllers (WorkloadController, AlertRuleController,
      AnomalyRuleController, PolicyController, PolicyExecutionController,
      RunbookController, RunbookExecutionController, ScalingPolicyController)
      have a passing unit test suite

## Version numbers

| Package | Version | Justification |
|---|---|---|
| `distributed-core` | vN.0.0 (major bump) | Removes `src/controlplane/**` public exports — breaking change |
| `dcore-control-plane` | v0.1.0 | First public release of the spin-off |

The `distributed-core` major bump is required because any consumer that
imports directly from `distributed-core/controlplane` will break.

## Release-day runbook

### Phase 1 — Pre-release checks (day before)

```sh
# 1. Run full test suite on main
npm test

# 2. Confirm tsc clean
npx tsc --noEmit

# 3. Helm lint all charts
for chart in $(find helm -name Chart.yaml -exec dirname {} \;); do
  helm lint "$chart"
done

# 4. Check generated CRD types are in sync
npx tsx scripts/gen-crd-types.ts && git diff --exit-code src/generated/crds/

# 5. Verify CHANGELOG is up to date in both repos
```

### Phase 2 — Tag and publish distributed-core

```sh
# In distributed-core repo
git tag vN.0.0 -m "Breaking: remove controlplane exports (moved to dcore-control-plane)"
git push origin vN.0.0
# GitHub Actions tag-release-gate runs automatically
```

### Phase 3 — Publish CRDs + operator Helm charts

```sh
# In dcore-control-plane repo (after spin-off repo is set up)
# Package each chart
helm package helm/distributed-core-crds -d dist/charts/
helm package helm/distributed-core-operator -d dist/charts/
helm package helm/distributed-core-dashboard -d dist/charts/
helm package helm/distributed-core -d dist/charts/

# Push to GHCR OCI registry (requires GITHUB_TOKEN with packages:write)
helm push dist/charts/distributed-core-crds-*.tgz oci://ghcr.io/connorhoehn/charts
helm push dist/charts/distributed-core-operator-*.tgz oci://ghcr.io/connorhoehn/charts
helm push dist/charts/distributed-core-dashboard-*.tgz oci://ghcr.io/connorhoehn/charts
helm push dist/charts/distributed-core-*.tgz oci://ghcr.io/connorhoehn/charts

# Tag the spin-off repo
git tag v0.1.0 -m "Initial release of dcore-control-plane"
git push origin v0.1.0
```

### Phase 4 — Consumer updates

For each consumer repo that depended on `distributed-core/controlplane`:

```sh
# Remove old path dependency
npm uninstall distributed-core  # if it was a package dep
npm install dcore-control-plane@^0.1.0

# Or if using Helm, update the dependency in Chart.yaml:
#   - name: distributed-core-crds
#     version: "0.1.x"
#     repository: "oci://ghcr.io/connorhoehn/charts"
```

### Phase 5 — Rollback plan

If a critical bug is found post-release:

1. **Helm**: `helm rollback dcore-crds 1` reverts to the previous CRD revision.
   CRDs are not deleted on rollback (`helm.sh/resource-policy: keep`).
2. **npm**: Pin to `dcore-control-plane@0.0.x` (patch-compatible previous release).
3. **distributed-core**: Pin to the previous semver range in consumers.

## Open items

- [ ] hub#1401 — Release workflow: `helm package` + OCI push to GHCR (automates Phase 3)
- [ ] hub#1672 — Spin-off repo creation (prerequisite)
- [ ] hub#1735 — Orchestrator namespace ADR (prerequisite for namespace migration)
