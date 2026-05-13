# Production Checklist

Review each item before promoting a distributed-core installation to production.
Items marked **required** will cause outages or security failures if skipped.
Items marked **recommended** are best practice; defer only with documented rationale.

---

## 1. Persistence

| Item | Priority | Notes |
|---|---|---|
| `volumeClaimTemplates` set for StatefulSet pods | **required** | Raft log and KVStore data must survive pod restarts. See `docs/patterns/k8s-deployment.md#pvc-volumeclaimtemplates` |
| Storage class is SSD-backed (`gp3`, `premium-rwo`, etc.) | **required** | Spinning-disk latency causes Raft election timeouts under write load |
| PVC size ≥ 2× working set | recommended | PVC expansion requires a pod bounce; over-provision initially |
| PVC `accessModes: [ReadWriteOnce]` | **required** | Do not use ReadWriteMany (NFS/CephFS) for consensus storage |
| `helm.sh/resource-policy: keep` on PVC annotations | recommended | Prevents accidental data deletion on `helm uninstall` |

---

## 2. Ingress and TLS

| Item | Priority | Notes |
|---|---|---|
| Dashboard Ingress has TLS termination | **required** | Dashboard proxies K8s API tokens — plain HTTP leaks credentials |
| TLS certificate is from a trusted CA (cert-manager or ACME) | **required** | Self-signed certs break browser SA-token flows |
| `ingress.enabled: true` and `ingress.host` set to a real FQDN | **required** | NodePort access is not suitable for production |
| Ingress controller has appropriate rate limiting | recommended | Dashboard is a single-page app — limit to avoid amplification |
| `apiserverTlsVerify: "on"` (if cluster CA is publicly trusted) | recommended | Default is `"off"` for compatibility; tighten when CA is known |

---

## 3. Secret externalization

| Item | Priority | Notes |
|---|---|---|
| `dashboard.tokenSecret` not set in plain values.yaml | **required** | Plain values in Git expose the secret; use `auth.existingSecret` or Vault |
| Auth secret stored in an external secret manager (Vault, AWS Secrets Manager, ESO) | recommended | Rotate without redeploying |
| `imagePullSecrets` configured if using a private registry | **required** (private) | Image pull failures are silent during rollouts |
| No credentials in ConfigMap (see runtime.json) | **required** | ConfigMaps are not encrypted at rest by default |

---

## 4. NetworkPolicy

| Item | Priority | Notes |
|---|---|---|
| `networkPolicy.enabled: true` on both operator and dashboard charts | **required** | Without NetworkPolicy, any pod in the cluster can reach cluster ports |
| `networkPolicy.prometheusNamespace` set to actual Prometheus namespace | recommended | Defaults to `"monitoring"`; adjust if different |
| `networkPolicy.ingressControllerNamespace` set to actual namespace | recommended | Defaults to `"ingress-nginx"`; adjust if different |
| Default-deny ingress policy applied to the `distributed-core` namespace | recommended | Belt-and-suspenders; see `docs/patterns/k8s-deployment.md#networkpolicy` |
| Egress allow rule permits kube-apiserver ports 443 and 6443 | **required** | Operator and dashboard both call the K8s API |

---

## 5. Resource sizing

| Item | Priority | Notes |
|---|---|---|
| Operator `resources.limits.memory` set (not empty) | **required** | Unbounded memory use causes node pressure and evictions |
| Dashboard `resources.limits.memory` set | **required** | Same |
| Operator: ≥100m CPU request, ≥128Mi memory request | recommended | Default values; increase for clusters with many CRD objects |
| Dashboard: ≥50m CPU request, ≥64Mi memory request | recommended | Lighter workload; scale up if serving many concurrent users |
| HPA or KEDA configured for the dashboard if traffic is bursty | recommended | Dashboard is stateless — horizontal scaling is safe |

---

## 6. Monitoring and alerts

| Item | Priority | Notes |
|---|---|---|
| Prometheus is installed in the cluster | **required** | Metrics are emitted; without a scraper they are invisible |
| `serviceMonitor.enabled: true` on dashboard chart | **required** | Wires Prometheus scrape to the `/metrics` endpoint |
| Operator PodMonitor or ServiceMonitor configured | **required** | Exposes `dc_*` cluster-internal metrics |
| Alert rules for `dc_raft_leader_changes_total` spikes | recommended | Indicates instability or network partitions |
| Alert rules for `dc_gossip_suspected_members` > 0 | recommended | Indicates member health degradation |
| Grafana dashboards imported from `docs/observability/` | recommended | Pre-built dashboards for cluster health and pipeline throughput |
| PagerDuty / Alertmanager routing configured | recommended | Without routing, alerts go nowhere |

---

## 7. High availability

| Item | Priority | Notes |
|---|---|---|
| `replicaCount: 3` (or more) for StatefulSet workloads | **required** | Single-node cluster has no fault tolerance |
| `topologySpreadConstraints` with `DoNotSchedule` across zones | **required** (multi-zone) | Without zone spread, a single AZ failure drops quorum |
| `pdb.enabled: true` on operator chart | **required** | Prevents operator eviction during node drain |
| `updateStrategy.rollingUpdate.maxUnavailable: 1` | **required** | Prevents quorum loss during rollouts |
| `terminationGracePeriodSeconds` ≥ 45s | **required** | Shorter grace period causes hard eviction mid-drain |
| Leader-election enabled on operator (`leaderElection.enabled: true`) | **required** (multi-replica) | Without it, multiple operator replicas reconcile simultaneously |

---

## 8. Security hardening

| Item | Priority | Notes |
|---|---|---|
| PodSecurity admission label on namespace (`restricted` profile) | **required** | Enforces runAsNonRoot, seccompProfile, drop ALL caps cluster-wide |
| `securityContext.readOnlyRootFilesystem: true` | **required** | Default in chart; do not override to `false` without justification |
| `securityContext.runAsNonRoot: true` | **required** | Default; images already run as uid=1000 |
| `securityContext.seccompProfile.type: RuntimeDefault` | **required** | Restricts syscall surface |
| Image tags pinned to a specific digest in production | recommended | `latest` is mutable — digest pins prevent supply-chain drift |
| RBAC `rbac.create: true` (default) | **required** | Operator needs RBAC to watch/update CRDs and owned resources |

---

## 9. Upgrade readiness

| Item | Priority | Notes |
|---|---|---|
| CRDs installed before operator via umbrella chart dependency order | **required** | Operator fails to start if CRDs are missing |
| `helm upgrade --atomic` used in CI | recommended | Rolls back on failure; prevents partial upgrades |
| Read `docs/install/upgrade-guide.md` before each major version bump | **required** | Breaking-change matrix and CRD migration notes |
| Backup PVCs before upgrading Raft-enabled clusters | recommended | Snapshot via `velero` or cloud-native snapshot |

---

## Quick sign-off checklist

Before go-live, run through the following in order:

```bash
# 1. Verify all pods are Running and Ready
kubectl get pods -n distributed-core

# 2. Run Helm tests
helm test <release-name> -n distributed-core

# 3. Confirm NetworkPolicy is enforcing
kubectl get networkpolicy -n distributed-core

# 4. Check PVCs are Bound
kubectl get pvc -n distributed-core

# 5. Verify metrics are being scraped
kubectl get servicemonitor -n distributed-core

# 6. Confirm PDB is in place
kubectl get pdb -n distributed-core

# 7. Test a rolling restart without quorum loss
kubectl rollout restart statefulset/<name> -n distributed-core
kubectl rollout status statefulset/<name> -n distributed-core --timeout=5m
```
