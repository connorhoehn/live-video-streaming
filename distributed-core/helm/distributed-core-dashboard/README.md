# distributed-core-dashboard

> **Preferred install path:** Use the umbrella chart `helm/distributed-core/` which
> installs CRDs, operator, and dashboard in the correct order in a single command:
> ```
> helm install dcore ./helm/distributed-core
> ```
> Install this chart individually only when you need to manage dashboard upgrades
> independently of the operator, or when using the OCI install path:
> `helm install dcore-dashboard oci://ghcr.io/distributed-core/distributed-core-dashboard --version X.Y.Z`

Helm chart for the distributed-core web dashboard.

The dashboard connects to the Kubernetes API server (via a same-origin Ingress or
in-cluster ServiceAccount token) and to the operator REST endpoint to provide a
live view of cluster topology, pipelines, metrics, chaos controls, and more.

## Values reference

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `replicaCount` | int | `1` | Number of dashboard replicas. |
| `image.repository` | string | `distributed-core-dashboard` | Container image repository. |
| `image.tag` | string | `latest` | Image tag. Pin to a specific version in production. |
| `image.pullPolicy` | string | `IfNotPresent` | Image pull policy. |
| `service.type` | string | `ClusterIP` | Kubernetes Service type. |
| `service.port` | int | `9000` | Service port. |
| `dashboard.port` | int | `9000` | Container port the dashboard listens on. |
| `dashboard.transport` | string | `in-memory` | Transport backend: `in-memory` or `grpc`. |
| `dashboard.seedNodes` | string | `""` | Comma-separated seed node addresses; leave empty for EndpointSlice discovery. |
| `dashboard.logging` | bool | `true` | Enable request logging. |
| `auth.existingSecret` | string | `""` | Name of an existing Secret with key `token-secret`. Takes precedence over `auth.tokenSecret`. |
| `auth.tokenSecret` | string | `""` | Inline token secret for dev/quick-start. Do **not** commit a real value — use `--set` at install time. |
| `resources.requests.cpu` | string | `50m` | CPU request. |
| `resources.requests.memory` | string | `64Mi` | Memory request. |
| `resources.limits.cpu` | string | `200m` | CPU limit. |
| `resources.limits.memory` | string | `256Mi` | Memory limit. |
| `runtime.operatorEndpoint` | string | `""` | Operator REST API base URL. Leave empty to use in-cluster SA token path. |
| `runtime.authMode` | string | `sa-token` | Auth mode: `sa-token` (mounted ServiceAccount token) or `static` (env-var token). |
| `runtime.features.chaos` | bool | `true` | Enable Chaos tab. |
| `runtime.features.scaling` | bool | `true` | Enable Scaling tab. |
| `runtime.features.runbooks` | bool | `true` | Enable Runbooks tab. |
| `runtime.features.metrics` | bool | `true` | Enable Metrics tab. |
| `runtime.features.alerts` | bool | `true` | Enable Alerts tab. |
| `runtime.ui.refreshIntervalMs` | int | `5000` | Dashboard auto-refresh interval in milliseconds. |
| `runtime.ui.maxLogLines` | int | `500` | Maximum log lines to retain in the UI log buffer. |
| `networkPolicy.enabled` | bool | `true` | Create a NetworkPolicy restricting ingress/egress. |
| `networkPolicy.ingressControllerNamespace` | string | `ingress-nginx` | Namespace of the nginx ingress controller; leave empty to allow all sources. |
| `networkPolicy.operatorPort` | int | `8080` | Port the operator exposes (must match `distributed-core-operator` chart `metrics.port`). |
| `podSecurityContext.runAsNonRoot` | bool | `true` | Require non-root user. |
| `podSecurityContext.runAsUser` | int | `1000` | UID to run as. |
| `podSecurityContext.fsGroup` | int | `1000` | FS group for volume ownership. |
| `podSecurityContext.seccompProfile.type` | string | `RuntimeDefault` | Seccomp profile. |
| `securityContext.allowPrivilegeEscalation` | bool | `false` | Block privilege escalation. |
| `securityContext.readOnlyRootFilesystem` | bool | `true` | Read-only root filesystem. |
| `securityContext.capabilities.drop` | list | `[ALL]` | Linux capabilities to drop. |
| `prometheus.enabled` | bool | `false` | Install kube-prometheus-stack as a subchart. Leave `false` when Prometheus is already in the cluster. |
| `serviceMonitor.enabled` | bool | `false` | Create a Prometheus ServiceMonitor for the dashboard `/metrics` endpoint. |
| `serviceMonitor.interval` | string | `30s` | Scrape interval. |
| `serviceMonitor.path` | string | `/metrics` | Metrics path. |
| `ingress.enabled` | bool | `false` | Create an Ingress resource. |
| `ingress.className` | string | `nginx` | IngressClass name. |
| `ingress.host` | string | `dashboard.example.com` | Hostname for the dashboard. |
| `ingress.tls` | list | `[]` | TLS configuration blocks (see `values.yaml` comments). |
| `ingress.annotations` | object | `{}` | Extra annotations merged into the Ingress (cert-manager, oauth2-proxy, etc.). |
| `ingress.apiserverTlsVerify` | string | `off` | Set to `on` if the cluster API server uses a publicly-trusted CA. |
| `nodeSelector` | object | `{}` | Node selector constraints. |
| `tolerations` | list | `[]` | Tolerations for pod scheduling. |
| `affinity` | object | `{}` | Affinity / anti-affinity rules. |

## Auth options

**Option A — external Secret (recommended for production):**

```bash
kubectl create secret generic dcore-dashboard-auth \
  --from-literal=token-secret=<your-secret>

helm install dcore-dashboard ./helm/distributed-core-dashboard \
  --set auth.existingSecret=dcore-dashboard-auth
```

**Option B — inline literal (dev / quick-start only):**

```bash
helm install dcore-dashboard ./helm/distributed-core-dashboard \
  --set auth.tokenSecret=change-me
```

## Quick install

```bash
# Install operator first (the dashboard talks to it)
helm install dcore-operator ./helm/distributed-core-operator

# Install dashboard (port-forward for local access)
helm install dcore-dashboard ./helm/distributed-core-dashboard \
  --set auth.tokenSecret=change-me

kubectl port-forward svc/dcore-dashboard 9000:9000
# Open http://localhost:9000
```

## Production install with Ingress + TLS

```bash
helm install dcore-dashboard ./helm/distributed-core-dashboard \
  --set auth.existingSecret=dcore-dashboard-auth \
  --set ingress.enabled=true \
  --set ingress.host=dashboard.example.com \
  --set "ingress.tls[0].secretName=dashboard-tls" \
  --set "ingress.tls[0].hosts[0]=dashboard.example.com"
```
