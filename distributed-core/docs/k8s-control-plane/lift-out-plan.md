# Operator lift-out plan

Concrete checklist for extracting `src/controlplane/` to the `dcore-control-plane`
spin-off repo.  Coordinate with `docs/k8s-control-plane/release-plan.md` for
the versioning and tag-release steps.

## Dependency boundary check

Before moving any file, verify no `distributed-core` core package imports
`src/controlplane/**` from inside the library itself:

```sh
# Must return zero lines — any hit means a circular dep that blocks lift-out
grep -r "from.*controlplane" src/ \
  --include="*.ts" \
  --exclude-dir=controlplane
```

The allowed direction is: `src/controlplane/**` → `src/**` (one-way).

## CRD types package

The generated types (`src/generated/crds/index.ts`) are consumed by the
operator controllers.  Before lift-out:

1. Copy `src/generated/crds/index.ts` to the spin-off repo as
   `packages/crds/src/index.ts`.
2. Publish it as `@dcore/crds` (scoped package, optional; alternatively
   inline it in `dcore-control-plane`).
3. Remove `src/generated/crds/` from this repo once the spin-off is
   published.

## Files to move

| Source path | Destination (spin-off) |
|---|---|
| `src/controlplane/k8s/operator/` | `src/operator/` |
| `src/controlplane/k8s/webhooks/` | `src/webhooks/` |
| `src/controlplane/k8s/crds/` | `src/crds/` (if still present) |
| `helm/distributed-core-crds/` | `helm/distributed-core-crds/` |
| `helm/distributed-core-operator/` | `helm/distributed-core-operator/` |
| `helm/distributed-core-dashboard/` | `helm/distributed-core-dashboard/` |
| `helm/distributed-core/` | `helm/distributed-core/` |
| `deploy/rbac/` | `deploy/rbac/` |
| `docs/k8s-control-plane/` | `docs/` |
| `docs/observability/` (K8s-specific docs only) | `docs/observability/` |
| `src/generated/crds/` | `packages/crds/src/` |

Core library files (`src/cluster/`, `src/gossip/`, `src/pipeline/`,
`src/kvstore/`, `src/transport/`, `src/metrics/`) **stay** in this repo.

## Preserving git history

Use `git filter-repo` to carry commit history for moved files:

```sh
# In the spin-off repo (empty or scaffolded)
git remote add upstream ../distributed-core
git fetch upstream

# Extract only the paths being moved (example for operator)
git filter-repo \
  --path src/controlplane/k8s/operator/ \
  --path helm/ \
  --path deploy/rbac/ \
  --source ../distributed-core \
  --target .
```

> **Note**: `git filter-repo` rewrites commit hashes — coordinate with
> anyone who has outstanding branches in `distributed-core`.

## Release pipeline steps

See `docs/k8s-control-plane/release-plan.md` for the full runbook.
Key CI additions needed in the spin-off repo:

1. `npm ci && npx tsc --noEmit` — TypeScript compile check
2. `helm lint` for all four charts
3. `helm-kind-smoke` job (mirror the existing `.github/workflows/ci.yml` job)
4. OCI push to `ghcr.io/connorhoehn/charts` on tag push

## Acceptance criteria

- [ ] `grep -r "from.*controlplane" src/ --exclude-dir=controlplane` returns 0 lines
- [ ] `npx tsc --noEmit` passes in distributed-core without `src/controlplane/`
- [ ] Spin-off repo CI (lint + smoke) is green on first push
- [ ] `distributed-core` consumers updated to import from spin-off package
- [ ] `docs/k8s-control-plane/release-plan.md` prerequisite checklist fully ticked

## Blocked until

- hub#1672 — spin-off repo created (prerequisite)
- hub#1673 — downstream consumers updated to new import path
- hub#1735 — orchestrator namespace ADR settled (avoids mid-lift-out namespace churn)
