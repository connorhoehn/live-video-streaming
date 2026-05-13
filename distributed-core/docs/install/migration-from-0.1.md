# Migration from the v0.1.0 single chart

Before v0.14.x, distributed-core shipped a single Helm chart
(`distributed-core-dashboard`) that bundled the dashboard, a custom REST API
server, and optional Prometheus. That chart is now split into three charts plus
an umbrella:

| Old chart | New chart | Purpose |
|---|---|---|
| `distributed-core-dashboard` v0.1.x | `distributed-core-crds` v0.1.0 | CRD installation (install first) |
| (none) | `distributed-core-operator` v0.1.0 | K8s operator |
| `distributed-core-dashboard` v0.1.x | `distributed-core-dashboard` v0.2.0 | Dashboard UI |
| (none) | `distributed-core` v0.1.0 | Umbrella — installs all three |

## Recommended upgrade path

Install the umbrella chart instead of the individual charts unless you need
to control the install order manually:

```bash
# 1. Remove the old single chart (keeps CRDs if you had any; the old chart
#    did not install CRDs, so this is a clean removal).
helm uninstall dcore-dashboard -n <namespace>

# 2. Install CRDs first (required before operator or dashboard can start).
helm install dcore-crds ./helm/distributed-core-crds

# 3. Install the umbrella (installs operator + dashboard, skips crds because
#    they are already present via the standalone CRD chart above).
helm install dcore ./helm/distributed-core \
  --set crds.enabled=false \
  --namespace <namespace>
```

Or install everything via the umbrella in one shot on a fresh cluster:

```bash
helm install dcore ./helm/distributed-core --namespace distributed-core --create-namespace
```

## values.yaml key mapping

### Top-level service and image keys (unchanged)

These keys are in the same location in `distributed-core-dashboard` v0.2.0:

| Old key | New key | Notes |
|---|---|---|
| `replicaCount` | `replicaCount` | Unchanged |
| `image.repository` | `image.repository` | Unchanged |
| `image.tag` | `image.tag` | Unchanged |
| `image.pullPolicy` | `image.pullPolicy` | Unchanged |
| `service.type` | `service.type` | Unchanged |
| `service.port` | `service.port` | Unchanged |
| `resources.*` | `resources.*` | Unchanged |

### Dashboard-specific keys (unchanged)

| Old key | New key | Notes |
|---|---|---|
| `dashboard.port` | `dashboard.port` | Unchanged |
| `dashboard.tokenSecret` | `dashboard.tokenSecret` | Unchanged |
| `dashboard.transport` | `dashboard.transport` | Unchanged |
| `dashboard.seedNodes` | `dashboard.seedNodes` | Unchanged |
| `dashboard.logging` | `dashboard.logging` | Unchanged |

### Prometheus and ServiceMonitor (unchanged in dashboard chart)

| Old key | New key | Notes |
|---|---|---|
| `prometheus.enabled` | `prometheus.enabled` | Unchanged — still a subchart toggle |
| `serviceMonitor.enabled` | `serviceMonitor.enabled` | Unchanged |
| `serviceMonitor.interval` | `serviceMonitor.interval` | Unchanged |

### Ingress (unchanged)

| Old key | New key | Notes |
|---|---|---|
| `ingress.enabled` | `ingress.enabled` | Unchanged |
| `ingress.className` | `ingress.className` | Unchanged |
| `ingress.host` | `ingress.host` | Unchanged |
| `ingress.tls` | `ingress.tls` | Unchanged |
| `ingress.annotations` | `ingress.annotations` | Unchanged |

### When using the umbrella chart

When installing via `helm/distributed-core`, prefix dashboard keys with the
subchart name:

```yaml
# values.yaml for the umbrella chart
crds:
  enabled: true
operator:
  enabled: true
dashboard:
  enabled: true

distributed-core-dashboard:
  dashboard:
    tokenSecret: my-secret
  service:
    type: LoadBalancer
  prometheus:
    enabled: false
```

Or pass them on the command line:

```bash
helm install dcore ./helm/distributed-core \
  --set distributed-core-dashboard.dashboard.tokenSecret=my-secret \
  --set distributed-core-dashboard.service.type=LoadBalancer
```

## Removed features

The v0.1.0 chart included a built-in REST API server
(`ControlPlaneServer`) exposed at `/api/*`. This custom API layer has been
removed in favour of proxying directly to the Kubernetes API server via
impersonation (see `docs/patterns/k8s-deployment.md` §Ingress for the
same-origin proxy pattern). If your tooling called the old `/api/*` endpoints,
update it to use `kubectl` or the K8s client library directly.

## Rollback

If you need to roll back to the old single chart, the v0.1.0 chart is tagged
in git at `helm/distributed-core-dashboard-v0.1.0` (see `git tag -l | grep helm`).
The CRDs introduced in v0.14.x are additive — rolling back the dashboard does
not require deleting them.
