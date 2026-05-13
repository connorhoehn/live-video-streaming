# Pattern: PodDisruptionBudget for distributed-core clusters

A `PodDisruptionBudget` (PDB) tells Kubernetes the minimum number of pods
that must remain available during voluntary disruptions (node drain, rolling
upgrade, cluster auto-scaler). Without a PDB, Kubernetes may evict more pods
than the Raft quorum can tolerate.

---

## Raft quorum math

For a cluster of **N** nodes:

| N | Quorum | Max simultaneous failures |
|---|--------|--------------------------|
| 1 | 1      | 0 (no fault tolerance) |
| 3 | 2      | 1 |
| 5 | 3      | 2 |
| 7 | 4      | 3 |

**Rule of thumb:** `minAvailable = N - 1` (or equivalently `maxUnavailable = 1`)
keeps quorum as long as you never lose more than one pod at a time.

This is conservative — a 5-node cluster could tolerate losing 2 pods and
still hold quorum. Setting `minAvailable = quorum` (e.g. 3 for a 5-node
cluster) gives more upgrade headroom while still guaranteeing consensus.

---

## Recommended PDB — 3-node cluster

```yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: my-service-pdb
  namespace: distributed-core
spec:
  minAvailable: 2          # N=3, quorum=2, max voluntary disruption=1
  selector:
    matchLabels:
      app.kubernetes.io/name: my-service
```

---

## Recommended PDB — 5-node cluster

```yaml
apiVersion: policy/v1
kind: PodDisruptionBudget
metadata:
  name: my-service-pdb
  namespace: distributed-core
spec:
  minAvailable: 3          # N=5, quorum=3 — allows 2 simultaneous drains
  selector:
    matchLabels:
      app.kubernetes.io/name: my-service
```

A tighter option (`minAvailable: 4`) prevents any two-pod drain but
slows rolling upgrades. Use this for workloads where consensus latency
is more critical than upgrade speed.

---

## Using maxUnavailable instead

```yaml
spec:
  maxUnavailable: 1        # equivalent to minAvailable: N-1 for any N
  selector:
    matchLabels:
      app.kubernetes.io/name: my-service
```

`maxUnavailable: 1` is cluster-size-agnostic — you can scale from 3 to 5
nodes without updating the PDB. Use this when you prefer a self-adjusting
budget.

---

## Workload CR convenience field

If you use the `Workload` CR with the `availability` field, the
WorkloadReconciler creates and manages the PDB automatically:

```yaml
apiVersion: core.distributed.dev/v1alpha1
kind: Workload
metadata:
  name: my-service
  namespace: distributed-core
spec:
  replicas: 3
  availability:
    minAvailable: 2       # reconciler creates/updates PDB on each reconcile
```

The reconciler owns the PDB (sets an `ownerReference`), so it is
garbage-collected when the Workload is deleted.

---

## Important caveats

1. **PDBs block `kubectl drain` but not pod crashes.** A PDB only protects
   against *voluntary* disruptions. Hardware failures or OOM kills are
   involuntary and bypass the budget.

2. **Pair with anti-affinity.** A PDB prevents evicting too many pods at
   once, but without anti-affinity all pods may be on the same node —
   a single node failure still loses quorum. See `docs/patterns/` for
   the anti-affinity pattern.

3. **PDB + HPA interaction.** If the HPA scales down while a drain is in
   progress, the PDB may block the drain until scale-down completes.
   Set the HPA `minReplicas` to `N` so it never scales below quorum.

4. **Single-node development.** Do not apply a PDB for `replicas: 1`
   deployments — `minAvailable: 1` blocks all node drains and makes
   `kubectl drain` hang indefinitely.

---

## Verification

```bash
# Check the PDB is healthy:
kubectl get pdb -n distributed-core

# NAME              MIN AVAILABLE  MAX UNAVAILABLE  ALLOWED DISRUPTIONS  AGE
# my-service-pdb    2              N/A              1                    5m

# Simulate a drain (dry run):
kubectl drain <node> --ignore-daemonsets --delete-emptydir-data --dry-run
# Should show evictions without touching the protected pods.
```

---

## See also

- `docs/patterns/k8s-prestop-drain.md` — graceful shutdown before eviction.
- `docs/multi-az-deployment.md` — topology spread + zone-aware placement.
- `examples/live-video/` — 3-node cluster example with anti-affinity.
