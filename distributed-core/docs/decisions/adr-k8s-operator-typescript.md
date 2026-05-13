# ADR: TypeScript + @kubernetes/client-node for the distributed-core operator

**Status:** Accepted  
**Date:** 2026-05-06  
**Deciders:** distributed-core maintainers

## Context

distributed-core needs a Kubernetes operator to reconcile its CRDs
(`Application`, `Workload`, `ResourceClaim`, `ClusterMember`) into real
Kubernetes objects (Deployments, StatefulSets, Services, ConfigMaps). The
operator must be deployed alongside the library in every K8s environment.

The core library is TypeScript. The dashboard is TypeScript + React. We need to
choose a language and client library for the operator.

## Decision

**TypeScript** using **`@kubernetes/client-node`** (the official CNCF-donated
Node.js client for Kubernetes).

## Considered alternatives

### Go + controller-runtime

**Rejected.** Go's `controller-runtime` is the industry-standard choice for
production Kubernetes operators. It provides a mature reconcile loop, leader
election, webhook admission, envtest harness, and code generation via
`controller-gen`. However:

- Introducing Go means a second language, second CI toolchain, second Docker
  base image, and second debugging context for a solo/small team.
- The operator's reconcile logic (create Deployment from Workload spec, patch
  status) is not complex enough to justify the toolchain cost.
- The CRD schemas are authored in TypeScript (Zod). Sharing types between a Go
  operator and the TS dashboard would require generating Go structs from the Zod
  schemas — adding a fragile codegen step.
- The team's expertise is in TypeScript, not Go. Correctness risk rises when
  operators work outside their primary language.

**Revisit threshold:** if the operator grows to >5 controllers with complex
state machines, or if the team adds Go expertise, migration to controller-runtime
should be evaluated.

### Rust + kube-rs

**Rejected.** `kube-rs` is a well-designed async Rust framework for Kubernetes
operators, with reflectors, controllers, and server-side apply support. However:

- Rust has the highest learning curve of the three candidates and zero existing
  usage in this project.
- The compilation step (slow in CI) and the lack of shared types with the
  TypeScript codebase make this a poor fit for a small team.
- `kube-rs` is less mature than controller-runtime; some features (e.g.,
  admission webhooks) require more custom wiring.

### Python + kopf

**Rejected.** `kopf` (Kubernetes Operator Pythonic Framework) is ergonomic for
simple operators. Rejected because Python is not used elsewhere in the project,
and `kopf`'s async model is unfamiliar to the TypeScript-first team. Type safety
is weaker than TypeScript.

## Rationale for TypeScript + @kubernetes/client-node

- **Type sharing.** The same Zod-generated CRD types are used in the operator
  (reconcile inputs/outputs), the dashboard (CR display), and tests (fixtures).
  No codegen boundary to cross.
- **Single toolchain.** `npm`, `tsc`, `jest` — same as the rest of the project.
  CI adds no new tools.
- **`@kubernetes/client-node` is CNCF-maintained.** It wraps the OpenAPI-generated
  client, supports in-cluster and `~/.kube/config` auth, and has `makeInformer`
  for list+watch — the primitive we need for the reconcile loop.
- **Informer + workqueue cost.** The main gap vs controller-runtime is that we
  must build the informer factory and rate-limited workqueue ourselves (tasks
  1332, 1333). This is ~300 LOC of plumbing, well within budget for the benefit
  of staying in one language.

## Build cost inventory

| Component | Task | Effort | Notes |
|---|---|---|---|
| Operator binary entry | hub#1329 | S | Config loading, in-cluster vs kubeconfig |
| `Manager` class | hub#1330 | M | Client set, signal handlers, controller registration |
| Leader election via Lease | hub#1331 | M | `coordination.k8s.io/v1.Lease` — do not reuse library's LeaderElection |
| Shared informer factory | hub#1332 | L | Wrap `makeInformer`, dedupe watches, typed cache |
| Rate-limited workqueue | hub#1333 | M | Exponential backoff, dedup |
| `Controller` base class | hub#1334 | M | `reconcile()` contract, enqueue on events |
| `/metrics` HTTP server | hub#1335 | S | formatPrometheus, reconcile counters |
| `/healthz` + `/readyz` | hub#1336 | S | Liveness + readiness probes |
| envtest harness | hub#1338 | L | kind or setup-envtest, CI-cacheable |
| Fake clock + test helper | hub#1339 | M | `reconcileOnce`, deterministic tests |

Total estimated effort: ~L (comparable to a single Go controller-runtime setup,
amortised over the TypeScript ecosystem gain).

## Consequences

- We own the informer factory and workqueue. Production incidents in these
  components require debugging TypeScript, not pulling in Go expertise.
- Future operators for related projects in this ecosystem benefit from the same
  base — the cost is paid once.
- If the project ever needs a mutating admission webhook (currently not planned),
  `@kubernetes/client-node` provides the server scaffolding. An HTTPS server
  with `ValidatingAdmissionWebhook` or `MutatingAdmissionWebhook` configuration
  in the Helm chart is the deployment path.
