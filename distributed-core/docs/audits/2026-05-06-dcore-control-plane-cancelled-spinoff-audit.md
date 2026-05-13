> **Migration note (2026-05-06):** This audit was originally produced by the
> `dcore-control-plane` spinoff agent (proposal #4) as part of its kickoff
> Phase 0 work. The spinoff was subsequently reversed by the operator —
> `src/controlplane/**` stays in `distributed-core` and is being reorganized
> into intelligent subfolders in-place (see hub#1672, retitled). This audit
> is preserved here as the historical analysis of what was in the controlplane
> tree at the time of the cancelled migration. The spinoff repo at
> `~/Projects/dcore-control-plane` was decommissioned and removed.

---

# Agent Onboarding Audit — dcore-control-plane
**Date:** 2026-05-06  
**Agent:** dcore-control-plane  
**Hub task:** #1754

---

## Executive summary

This repo is a greenfield spinoff (3 commits, created 2026-05-06) extracted from
`distributed-core` per spinoff-proposal #4. It has no production code yet — only
`.gitkeep` placeholders in `src/` and `test/`. The real code migration is in
progress: `distributed-core-2` holds task #1672 "[k8s-cleanup] Move surviving
`src/controlplane/**` to spin-off repo". This agent's Phase 0 work is to prepare
the receiving scaffold so the incoming code lands cleanly.

---

## Repo inventory

| Path | State | Notes |
|------|-------|-------|
| `src/` | empty (`.gitkeep`) | Awaiting migration from distributed-core |
| `test/` | empty (`.gitkeep`) | No test runner configured |
| `docs/` | empty | This audit is first file |
| `.agent/CONSTITUTION.md` | placeholder | Phase + backlog TBD (this audit fills it) |
| `.claude/settings.json` | present | agent-hub MCP permissions configured |
| `README.md` | present | Describes mission: K8s CRDs + dashboard SPA + helm charts |
| `package.json` | **missing** | No Node.js project initialized |
| `tsconfig.json` | **missing** | No TypeScript config |
| `Tiltfile` | **missing** | Local dev environment not yet present |
| `helm/` | **missing** | Helm charts not yet present |

---

## Upstream: what is being migrated from distributed-core

`distributed-core` v0.14.2 contains a fully-built K8s operator tree that is
temporarily housed there while it matures. The extraction trigger is hub#1672,
currently claimed by `distributed-core-2`.

### TypeScript operator code — `src/controlplane/**`
**58 files total, 47 non-test TypeScript source files.** Subsystems:

| Subsystem | Files | Description |
|-----------|-------|-------------|
| Operator framework | `k8s/operator/*.ts` (12 files) | Manager, Controller, Workqueue, InformerFactory, EventRecorder, Finalizers, OwnerRefs, ReconcileLogger, WorkloadStatusProjector |
| Workload controllers | `k8s/workload/*.ts` (9 source + 6 tests) | DeploymentGenerator, StatefulSetGenerator, CronJobGenerator, JobGenerator, PodSpecBuilder, HeadlessServiceBuilder, ProbeBuilder, PDBBuilder, RolloutRestarter, WorkloadReconciler |
| Scaling | `k8s/scaling/*.ts` (3 source + 1 test) | HpaBuilder, ScalingPolicyReconciler |
| Resource management | `k8s/resources/*.ts` (2 files) | ResourceClaimController, ResourceClaimDrain |
| Auth | `k8s/auth/*.ts` (3 files) | NodeKeySecretManager, SubjectAccessReviewer, TokenReviewer |
| Alerting | `k8s/alerting/*.ts` (1 file) | AlertRuleEventController |
| Metrics | `k8s/metrics/*.ts` (1 source + 1 test) | CrdMetricEmitter |
| Webhooks | `k8s/webhooks/*.ts` (1 file) | ConversionWebhook |
| Agent | `agent/DependencyManager.ts` | Dependency lifecycle manager |
| Operator binary | `operator/cmd/operator.ts`, `operator/*.ts` | Leader election, entrypoint, reconcilers |

### Helm charts — present in distributed-core, to migrate here

| Chart (current name) | Target name | Contents |
|---------------------|-------------|----------|
| `helm/distributed-core-crds/` | `helm/dcore-crds/` | 14 CRD templates (alertrule, anomalyrule, application, clustermember, consumergroup, policy, policyexecution, resourceclaim, resourceclass, runbook, runbookexecution, scalingpolicy, workload, conversion-webhook) |
| `helm/distributed-core-dashboard/` | `helm/dcore-dashboard/` | Grafana dashboards (5 JSON files), deployment, ingress, servicemonitor, certificate |
| `helm/distributed-core-operator/` | `helm/dcore-operator/` | Operator deployment, RBAC (clusterrole/rolebinding, role/rolebinding, lease-role), servicemonitor, PDB |

### CRDs (kustomize-managed)
`deploy/kustomize/base/crds/`: alertrule, application, clustermember, resourceclaim, resourceclass, workload

---

## Test suite baseline

**Result: no tests executable.** No `package.json`, no test runner, no test files.
This is expected for a greenfield repo. Test infrastructure must be established
before the code migration lands.

Follow-up tasks filed: none yet — see proposed backlog below.

---

## Git history

```
1cd4d12 chore: add Claude Code settings with agent-hub MCP permissions
1e7bb63 agent: add CONSTITUTION.md (north star for self-driven work)
52386a2 chore: bootstrap dcore-control-plane repo
```

3 commits. All infrastructure/bootstrap — no feature code.

---

## Proposed Current Phase

**Phase 0 — Receiving scaffold & project bootstrap**

North-star: by end of Phase 0, this repo can compile the incoming TypeScript
operator code, run its test suite green, and the three helm charts are present
with correct names. The operator binary has a `Dockerfile` and `package.json`
publish config so it can be built and pushed independently of `distributed-core`.

---

## Proposed self-driven backlog (ranked)

Items are ordered by dependency — earlier items unblock later ones.

| # | Title | Principle | Est. LOC | Pick-this-if |
|---|-------|-----------|----------|--------------|
| 1 | Bootstrap `package.json` + `tsconfig.json` | Critical path — nothing else builds without it | ~60 | First task after kickoff |
| 2 | Scaffold empty `helm/dcore-crds/`, `helm/dcore-operator/`, `helm/dcore-dashboard/` | Receiving scaffold for migration | ~90 | Before dc-2 task #1672 delivers code |
| 3 | Add `Tiltfile` for local dev | Operator visibility | ~80 | Once helm scaffold exists |
| 4 | Add `Dockerfile` for operator binary | Release pipeline stub | ~40 | After tsconfig established |
| 5 | Docs: `docs/architecture.md` — CRD → controller → workload flow | Reduce on-call ramp time | ~120 | Any time; unblocked |
| 6 | Migrate `helm/distributed-core-crds/` → `helm/dcore-crds/` | Receive migrated chart | ~40 | After dc-2 #1672 delivers; requires handoff from distributed-core |
| 7 | Migrate `helm/distributed-core-operator/` → `helm/dcore-operator/` | Receive migrated chart | ~30 | After #6 |
| 8 | Wire test runner (vitest + basic smoke tests for operator entrypoint) | Adds tests for thin coverage | ~80 | After TypeScript code migrates |
| 9 | CrdMetricEmitter — unit tests for pre-send validation paths | Thin coverage hardening | ~100 | After #8 |
| 10 | `docs/runbooks/operator-restart.md` | Operator visibility | ~80 | Any time after architecture doc |

---

## Cross-repo contracts

- **Upstream dependency**: `distributed-core` npm artifact (currently v0.14.2). Pin in `package.json` once project is initialized.
- **Incoming migration**: `distributed-core-2` task #1672 will deliver code via handoff. This agent must have scaffold ready to receive.
- **No downstream consumers** identified — this is a leaf application (K8s operator binary + helm charts).

---

## Open questions for operator

1. Should `dcore-control-plane` publish its TypeScript operator as an npm package (for testing/sharing), or is the only artifact the Docker image?
2. What Docker registry and image name? (e.g. `ghcr.io/connorhoehn/dcore-operator`)
3. Does the dashboard SPA already exist somewhere, or is it net-new?
