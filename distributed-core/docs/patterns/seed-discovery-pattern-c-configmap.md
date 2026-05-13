# Seed Discovery Pattern C — ConfigMap static list

**Status: For stable replica counts only.**

Use this pattern when your cluster has a fixed, known set of replica Pods that
rarely change (e.g. a 3-node control-plane that is never auto-scaled). For
dynamic clusters that scale or restart frequently, prefer
[Pattern A (headless DNS)](init-container-bootstrap.md) or
[Pattern B (EndpointSlice watch)](k8s-deployment.md#14-endpointslice-watch-pattern-b).

## How it works

A ConfigMap holds the static seed list. Each Pod reads it at startup and passes
the list to the Cluster factory via `DCORE_SEED_NODES`. No DNS lookup is
performed; if a seed IP changes (e.g. a Pod is rescheduled), the ConfigMap must
be updated manually.

```yaml
# deploy/seeds-configmap.yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: distributed-core-seeds
  namespace: distributed-core
data:
  # Comma-separated host:port pairs; use headless-Service Pod DNS when known.
  DCORE_SEED_NODES: >-
    distributed-core-0.distributed-core-headless.distributed-core.svc.cluster.local:7946,
    distributed-core-1.distributed-core-headless.distributed-core.svc.cluster.local:7946,
    distributed-core-2.distributed-core-headless.distributed-core.svc.cluster.local:7946
```

Mount the ConfigMap as an environment variable source in the Workload spec:

```yaml
apiVersion: distributed-core.dev/v1alpha1
kind: Workload
metadata:
  name: my-cluster
spec:
  image: my-app:1.0.0
  replicas: 3
  kind: StatefulSet
  ports:
    - name: gossip
      containerPort: 7946
  env:
    - name: DCORE_SEED_NODES
      valueFrom:
        configMapKeyRef:
          name: distributed-core-seeds
          key: DCORE_SEED_NODES
```

Or in plain Kubernetes syntax (for existing Deployments/StatefulSets):

```yaml
envFrom:
  - configMapRef:
      name: distributed-core-seeds
```

## When to use Pattern C

| Condition | Recommendation |
|---|---|
| Replica count is fixed and rarely changes | Pattern C (this pattern) |
| StatefulSet with predictable Pod DNS names | Pattern C or Pattern A |
| Pods restart frequently or are auto-scaled | Pattern A (init-container DNS lookup) |
| Zero-downtime rolling updates matter | Pattern B (EndpointSlice watch) |
| Single-node dev cluster | Set `DCORE_SEED_NODES=""` — no seeds needed |

## Updating seeds without a rollout

If a seed IP changes and you need to update the ConfigMap without a full
rollout, update the ConfigMap value and send SIGHUP to running Pods (if your
application re-reads env on signal). Otherwise, a rolling restart picks up the
new value:

```bash
kubectl rollout restart statefulset/my-cluster -n distributed-core
```

## Limitations

- **Not self-healing**: if a seed Pod is rescheduled to a new IP (non-StatefulSet
  Pod), the old IP in the ConfigMap goes stale. Prefer headless Service DNS
  (`<pod>.<svc>.<ns>.svc.cluster.local`) over raw Pod IPs to avoid this.
- **Bootstrap ordering**: all seed Pods must be Running before non-seed Pods
  start, or joining Pods will see stale DNS results. Use `initContainers` with
  a simple `nslookup` health-check to enforce ordering.
- **No live membership updates**: seeds are read once at startup. A node that
  leaves and re-joins the cluster uses whatever seeds were in the ConfigMap at
  Pod creation time.

## See also

- `docs/patterns/init-container-bootstrap.md` — Pattern A: DNS-resolved seeds
  via init container (recommended for most clusters)
- `docs/patterns/k8s-deployment.md` §14 — Pattern B: EndpointSlice watch for
  fully dynamic membership
- `docs/patterns/init-container-bootstrap.md` §Pattern comparison — comparison
  table of all three patterns
