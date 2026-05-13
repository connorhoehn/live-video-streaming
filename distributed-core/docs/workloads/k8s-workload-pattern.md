# K8s Workload Pattern

> **Audience**: Distributed-core contributors and spin-off teams.
> Covers the Workload CRD, how the operator reconciles it, and how to
> migrate from the deprecated SidecarAgent pattern.

---

## Overview

The **Workload CR** is the primary way to declare a service that the
distributed-core operator manages. You describe *what* you want to run;
the operator creates and maintains the Kubernetes Deployment (or
StatefulSet), Service, probes, and owner references.

```
┌─────────────────────┐        ┌──────────────────────────────┐
│   Helm chart        │  apply │  WorkloadReconciler          │
│   workload.yaml     │──────► │  buildDeployment /           │
│   (Workload CR)     │        │  buildStatefulSet            │
└─────────────────────┘        │  PodSpecBuilder              │
                                │  ProbeBuilder                │
                                └──────────────────────────────┘
                                         │ apply via ObjectApplier
                                         ▼
                               ┌──────────────────────────────┐
                               │  apps/v1.Deployment or       │
                               │  apps/v1.StatefulSet         │
                               │  + ownerReference → Workload │
                               └──────────────────────────────┘
```

---

## Workload CRD reference

Location: `src/controlplane/k8s/workload/types.ts`

### Minimal spec

```yaml
apiVersion: core.distributed.dev/v1alpha1
kind: Workload
metadata:
  name: my-service
  namespace: distributed-core
spec:
  image: "registry.example.com/my-service:latest"
  replicas: 2
  resources:
    requests:
      cpu: "100m"
      memory: "128Mi"
    limits:
      cpu: "500m"
      memory: "512Mi"
```

### Full spec

```yaml
spec:
  image: "registry/my-service:v1.2.3"
  replicas: 3

  # Override the default entrypoint
  command: ["node"]
  args: ["dist/index.js", "--mode=production"]

  # Environment variables
  env:
    - name: LOG_LEVEL
      value: info
    - name: DB_PASSWORD
      valueFrom:
        secretKeyRef:
          name: my-service-secrets
          key: db-password

  # Mount entire ConfigMaps or Secrets as env
  envFrom:
    - configMapRef:
        name: my-service-config
    - secretRef:
        name: my-service-secrets

  resources:
    requests:
      cpu: "200m"
      memory: "256Mi"
    limits:
      cpu: "1000m"
      memory: "1Gi"

  # Probe overrides — defaults are sensible for most services
  probes:
    readiness:
      httpGet:
        path: /ready
        port: 8080
    liveness:
      tcpSocket:
        port: 8080
    startup:
      httpGet:
        path: /healthz
        port: 8080
      failureThreshold: 60   # 10 min grace (default: 30 = 5 min)

  # StatefulSet mode
  stateful: true
  storage:
    volumeClaimTemplates:
      - name: data
        size: 20Gi
        storageClassName: standard
```

---

## How the operator reconciles

`WorkloadReconciler.reconcile(workload)` runs the following steps
(`src/controlplane/k8s/workload/WorkloadReconciler.ts`):

1. **Build the desired child** — calls `buildDeployment` or
   `buildStatefulSet` depending on `spec.stateful`.
2. **Apply** — delegates to `ObjectApplier.apply(obj)`. In production
   the applier calls the Kubernetes API server; in tests it is injected
   as a stub.
3. **Patch status** — updates `status.conditions` and
   `status.observedGeneration` on the Workload CR. This step is
   best-effort: a failure here never blocks a requeue.
4. **Return** — `{ requeue: false }` on success, `{ requeue: true,
   requeueAfter: 10_000 }` on transient applier errors.

### Dependency injection

```typescript
const applier: ObjectApplier = {
  async apply(obj) { /* call k8s API */ },
  async patch(obj) { /* PATCH status subresource */ },
};

const reconciler = new WorkloadReconciler(applier);
await reconciler.reconcile(workload);
```

This interface allows unit tests to run without a real cluster.

---

## Pod spec defaults

`PodSpecBuilder.buildPodSpec(name, spec)` produces a hardened pod spec:

### Security context (container)

| Field | Value |
|---|---|
| `runAsNonRoot` | `true` |
| `readOnlyRootFilesystem` | `true` |
| `allowPrivilegeEscalation` | `false` |
| `capabilities.drop` | `["ALL"]` |
| `seccompProfile.type` | `RuntimeDefault` |

### Security context (pod)

| Field | Value |
|---|---|
| `runAsNonRoot` | `true` |
| `seccompProfile.type` | `RuntimeDefault` |

These match the [Pod Security Standards restricted
profile](https://kubernetes.io/docs/concepts/security/pod-security-standards/).

---

## Probe defaults

`ProbeBuilder.buildProbes(spec?)` returns:

| Probe | Default |
|---|---|
| **Readiness** | `HTTP GET /healthz:8080`, initialDelaySeconds=5, periodSeconds=10, failureThreshold=3 |
| **Liveness** | `TCP socket :8080`, initialDelaySeconds=15, periodSeconds=20, failureThreshold=3 |
| **Startup** | `HTTP GET /healthz:8080`, failureThreshold=30 (5 min grace), periodSeconds=10 |

The startup probe's high `failureThreshold` (30 × 10s = 5 min) prevents
liveness restarts during slow-starting services (e.g. LLM inference
model loading).

Override any probe by setting `spec.probes` in the Workload CR.

---

## Deployment vs StatefulSet

| | Deployment | StatefulSet |
|---|---|---|
| `spec.stateful` | omitted / `false` | `true` |
| Pod identity | Ephemeral | Stable (`pod-0`, `pod-1`) |
| Storage | No PVCs | `volumeClaimTemplates` per replica |
| Rolling update | `maxSurge=25%, maxUnavailable=25%` | `OrderedReady` |
| Use when | Stateless API / worker | DB, queue, anything needing stable hostname |

---

## Scaling

Set `spec.replicas` in the Workload CR or patch it directly:

```bash
kubectl patch workload my-service -n distributed-core \
  --type=merge -p '{"spec":{"replicas":5}}'
```

The reconciler re-applies the Deployment/StatefulSet with the new
replica count. No rolling restart is triggered unless the pod template
changed.

For HPA, create a `HorizontalPodAutoscaler` targeting the
Deployment/StatefulSet directly — the Workload CR `spec.replicas` acts
as a floor that the reconciler re-asserts on the next reconcile cycle.
To avoid fighting the HPA, set `spec.replicas` to the HPA minimum.

---

## Init containers and sidecars

The current WorkloadSpec does not expose `initContainers` or
`sidecars` fields. To add them, patch the resulting Deployment directly
or open a distributed-core issue to extend the spec.

Planned extension path:

```yaml
spec:
  initContainers:
    - name: migrate
      image: "registry/my-service-migrations:latest"
      command: ["node", "dist/migrate.js"]
  sidecars:
    - name: log-shipper
      image: "fluent/fluent-bit:latest"
```

---

## Migrating from SidecarAgent

`SidecarAgent`, `ProcessManager`, `DependencyManager`, and
`ManagedServiceOrchestrator` are deprecated and scheduled for removal at
v0.16.x (hub#1553).

| SidecarAgent concept | Workload CR equivalent |
|---|---|
| `startScript` | Container `CMD` / Dockerfile entrypoint |
| `processCount` / `scaleTo()` | `spec.replicas` |
| `heartbeat` | Kubernetes liveness probe |
| `health-check` command | Readiness probe |
| `update-dependency` command | Rebuild container image |
| `ManagedServiceOrchestrator` Redis/SQS | Helm chart dependency or `ResourceClaim` CR |
| WebSocket control-plane registration | Automatic via Workload CR |

For a step-by-step guide see
`docs/migration/websocket-gateway-to-workload-cr.md`.

---

## Testing the reconciler

```typescript
import { WorkloadReconciler } from 'distributed-core/controlplane/k8s/workload/WorkloadReconciler';

const applied: unknown[] = [];
const patched: unknown[] = [];
const applier = {
  apply: async (obj: unknown) => { applied.push(obj); },
  patch: async (obj: unknown) => { patched.push(obj); },
};

const reconciler = new WorkloadReconciler(applier);
const result = await reconciler.reconcile(workload);

expect(result.requeue).toBe(false);
expect(applied).toHaveLength(1);
```

See `src/controlplane/k8s/workload/__tests__/` for the full test suite.

---

## Source map

| File | Purpose |
|---|---|
| `src/controlplane/k8s/workload/types.ts` | CR types + ObjectApplier interface |
| `src/controlplane/k8s/workload/WorkloadReconciler.ts` | Reconcile loop |
| `src/controlplane/k8s/workload/PodSpecBuilder.ts` | env, envFrom, resources, security context |
| `src/controlplane/k8s/workload/ProbeBuilder.ts` | Liveness / readiness / startup defaults |
| `src/controlplane/k8s/workload/DeploymentGenerator.ts` | apps/v1.Deployment |
| `src/controlplane/k8s/workload/StatefulSetGenerator.ts` | apps/v1.StatefulSet |
