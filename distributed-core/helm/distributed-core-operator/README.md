# distributed-core-operator

Helm chart for the distributed-core Kubernetes operator.

Install CRDs first via the `distributed-core-crds` chart (or the umbrella `distributed-core` chart which handles ordering automatically).

## Values reference

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `replicaCount` | int | `1` | Number of operator replicas. Set to >1 only with `leaderElection.enabled=true`. |
| `image.repository` | string | `distributed-core-operator` | Container image repository. |
| `image.tag` | string | `latest` | Image tag. Pin to a specific version in production. |
| `image.pullPolicy` | string | `IfNotPresent` | Image pull policy. |
| `leaderElection.enabled` | bool | `true` | Enable leader election (required for multi-replica deployments). |
| `leaderElection.namespace` | string | `""` | Namespace for leader election leases. Defaults to release namespace. |
| `logLevel` | string | `info` | Log verbosity: `debug` \| `info` \| `warn` \| `error`. |
| `serviceAccount.create` | bool | `true` | Create a ServiceAccount for the operator. |
| `serviceAccount.name` | string | `""` | Override SA name; defaults to `distributed-core-operator`. |
| `rbac.create` | bool | `true` | Create RBAC resources (Role/ClusterRole + Binding). |
| `rbac.scope` | string | `cluster` | RBAC scope: `cluster` (ClusterRole) or `namespace` (namespaced Role). Use `namespace` on multi-tenant clusters that prohibit ClusterRole. |
| `resources.requests.cpu` | string | `100m` | CPU request. |
| `resources.requests.memory` | string | `128Mi` | Memory request. |
| `resources.limits.cpu` | string | `500m` | CPU limit. |
| `resources.limits.memory` | string | `512Mi` | Memory limit. |
| `metrics.port` | int | `8080` | Port for the operator `/metrics` scrape endpoint. |
| `health.port` | int | `8081` | Port for liveness and readiness probes. |
| `pdb.enabled` | bool | `true` | Create a PodDisruptionBudget. |
| `pdb.minAvailable` | int | `1` | Minimum available pods during disruptions. |
| `networkPolicy.enabled` | bool | `true` | Create a NetworkPolicy restricting ingress/egress. |
| `networkPolicy.prometheusNamespace` | string | `monitoring` | Namespace where Prometheus is installed; allows scrape ingress from there. Leave empty to skip. |
| `podSecurityContext.runAsNonRoot` | bool | `true` | Require non-root user. |
| `podSecurityContext.runAsUser` | int | `1000` | UID to run as. |
| `podSecurityContext.fsGroup` | int | `1000` | FS group for volume ownership. |
| `podSecurityContext.seccompProfile.type` | string | `RuntimeDefault` | Seccomp profile. |
| `securityContext.allowPrivilegeEscalation` | bool | `false` | Block privilege escalation. |
| `securityContext.readOnlyRootFilesystem` | bool | `true` | Read-only root filesystem. |
| `securityContext.capabilities.drop` | list | `[ALL]` | Linux capabilities to drop. |
| `nodeSelector` | object | `{}` | Node selector constraints. |
| `tolerations` | list | `[]` | Tolerations for pod scheduling. |
| `affinity` | object | `{}` | Affinity / anti-affinity rules. |

## Quick install

```bash
# Install CRDs first
helm install dcore-crds ./helm/distributed-core-crds

# Install operator
helm install dcore-operator ./helm/distributed-core-operator \
  --set logLevel=info
```

## Multi-tenant / restricted cluster

```bash
helm install dcore-operator ./helm/distributed-core-operator \
  --set rbac.scope=namespace \
  --set networkPolicy.enabled=false
```
