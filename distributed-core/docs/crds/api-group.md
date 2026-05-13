# CRD API Group: `distributed-core.dev`

This document locks the API group name, naming conventions, version policy, and
promotion criteria for all distributed-core CustomResourceDefinitions.

## API group

```
distributed-core.dev
```

**Rationale:** mirrors the project name exactly, making the connection obvious
to anyone running `kubectl get crd`. Short vanity domains (`dcore.io`) were
considered but rejected — they add branding dependency without technical
benefit and create confusion when the project name and API group differ.

## Kinds and their canonical names

| Kind | Scope | Plural | Short name | Introduced |
|---|---|---|---|---|
| `Application` | Cluster | `applications` | `app` | v1alpha1 |
| `Workload` | Namespaced | `workloads` | `wl` | v1alpha1 |
| `ClusterMember` | Cluster | `clustermembers` | `dccm` | v1alpha1 |
| `ResourceClaim` | Namespaced | `resourceclaims` | `rc` | v1alpha1 |
| `AlertRule` | Namespaced | `alertrules` | `ar` | v1alpha1 |
| `ResourceClass` | Cluster | `resourceclasses` | `rclass` | v1alpha1 (planned) |
| `Runbook` | Namespaced | `runbooks` | `rb` | v1alpha1 (planned) |
| `ScalingPolicy` | Namespaced | `scalingpolicies` | `sp` | v1alpha1 (planned) |

## Naming conventions

### Kind naming
- PascalCase, singular noun (matches Go/K8s convention even though we use TypeScript).
- No `Distributed` prefix — the API group already scopes the ownership.
- Compound kinds: two nouns, no hyphen: `ClusterMember` not `Cluster-Member`.

### Field naming
- All spec/status fields: camelCase.
- Refs to other objects: `fooRef` (suffix `Ref`), matching K8s convention.
- Conditions: `status.conditions[]` array, each entry with `type`, `status`,
  `reason`, `message`, `lastTransitionTime`, `observedGeneration` — matching
  the standard `metav1.Condition` shape.
- Phase: `status.phase` string enum (not a condition). Used for high-level
  lifecycle state: `Pending`, `Provisioning`, `Ready`, `Failed`, `Terminating`.

### Annotation and label keys
Use the `distributed-core.dev/` prefix for all custom annotations and labels:
- `distributed-core.dev/application` — links a resource to its Application
- `distributed-core.dev/zone` — availability-zone placement hint
- `distributed-core.dev/managed-by` — controller that owns this resource

## Version policy

We follow the Kubernetes alpha → beta → stable promotion path:

| Stage | Version | Stability guarantee |
|---|---|---|
| Alpha | `v1alpha1`, `v1alpha2`, … | No guarantee; may change or be removed in any release. Use in dev/staging only. |
| Beta | `v1beta1`, `v1beta2`, … | No removal for 3 minor releases; field removal requires a deprecation notice. |
| Stable | `v1` | No removal without a major version bump; field removal requires two minor releases of deprecation. |

All new CRDs start at `v1alpha1`. The CRDs listed in the table above are
currently `v1alpha1`.

### Promotion criteria: `v1alpha1 → v1beta1`

A CRD may be promoted from `v1alpha1` to `v1beta1` when **all** of the
following are true:

- The schema has been stable (no breaking field changes) for at least
  **two minor releases** of distributed-core.
- At least **one non-development consumer** is running the CRD in a
  staging or production environment.
- The controller that reconciles the CRD has integration tests covering
  the happy path and at least one failure mode.
- A conversion webhook is in place (even a no-op one) so future schema
  evolution is possible without breaking existing objects.

### Promotion criteria: `v1beta1 → v1`

A CRD may be promoted from `v1beta1` to `v1` when **all** of the
following are true:

- The schema has been stable for at least **three minor releases**.
- A conformance test suite exists that covers the full spec/status surface.
- The group has reviewed and signed off on the schema as the long-term API.

## Deprecation cadence

When a field or version is deprecated:

1. Add a `// @deprecated since v0.X.0 — use <replacement>` comment in the
   TS type definition.
2. Add the field to the deprecation table in `CHANGELOG.md` under the
   releasing version.
3. Keep the field served for **at least two minor releases** after the
   deprecation announcement.
4. On removal: bump the stored version if the field is in `spec`, emit a
   conversion webhook migration if needed.

## Immutable fields

Fields listed here are immutable after creation (enforced via CEL `x-kubernetes-validations`):

- `Application.spec.environment`
- `ResourceClaim.spec.kind`
- `ResourceClaim.spec.resourceClassName`
- `ClusterMember.spec.address` (after first Ready transition)

## Future groups

If this project spawns sub-projects with distinct lifecycles, they may use a
sub-group: e.g., `streaming.distributed-core.dev` for streaming-specific CRDs.
This is not planned for v1alpha1 — all CRDs live in `distributed-core.dev`.
