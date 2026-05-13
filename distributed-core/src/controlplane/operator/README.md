# distributed-core operator

Kubernetes operator for the `distributed-core.dev` API group. Reconciles
`Application`, `Workload`, `ResourceClaim`, and `ClusterMember` CRDs into
real Kubernetes primitives.

## Lift-out plan

This package is a **temporary home**. Once the operator is feature-complete
(Manager + controllers + envtest suite), it will be extracted to a standalone
`dcore-operator` repository with its own release cycle and Docker image.

The boundary is enforced by the `src/controlplane/operator/` package boundary:
all imports into this package from the rest of `distributed-core` are
**forbidden**. The operator is allowed to import from `distributed-core` as a
library consumer, not the other way around.

Extraction trigger: hub#1672 (move surviving src/controlplane/** to spin-off repo).

## Structure

```
src/controlplane/operator/
  cmd/operator.ts     ← binary entry point (config loading, bootstraps Manager)
  Manager.ts          ← (hub#1330) owns client set, signal handlers, controller registry
  leaderElection.ts   ← (hub#1331) Lease-based leader election
  informerFactory.ts  ← (hub#1332) shared informer factory with typed cache
  workqueue.ts        ← (hub#1333) rate-limited workqueue with exponential backoff
  Controller.ts       ← (hub#1334) base class with reconcile contract
  metrics.ts          ← (hub#1335) /metrics HTTP server via prom-client
  health.ts           ← (hub#1336) /healthz and /readyz HTTP handlers
  controllers/
    ApplicationController.ts  ← (hub#1341)
    WorkloadController.ts     ← (hub#1342)
  README.md           ← this file
```

## Running locally

```bash
# in-cluster (from a pod with the right SA)
node dist/controlplane/operator/cmd/operator.js

# out-of-cluster (local dev with ~/.kube/config)
KUBECONFIG=~/.kube/config node dist/controlplane/operator/cmd/operator.js

# environment variables
OPERATOR_NAMESPACE=distributed-core   # namespace to watch (default: from SA file)
LOG_LEVEL=debug                       # debug | info | warn | error
LEADER_ELECTION=false                 # disable for local single-instance dev
METRICS_PORT=8080
HEALTH_PORT=8081
```
