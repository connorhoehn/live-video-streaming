# distributed-core-app

Helm chart skeleton for spin-off consumers of the distributed-core library.
Copy this chart into your repo and customise it for your application.

## Quick start

```bash
# Copy the chart
cp -r helm/distributed-core-app my-repo/helm/my-app

# Rename references
cd my-repo/helm/my-app
grep -rl "distributed-core-app" . | xargs sed -i '' 's/distributed-core-app/my-app/g'

# Install with seed discovery via headless Service DNS
helm install my-app . \
  --set image.repository=ghcr.io/my-org/my-app \
  --set image.tag=1.0.0 \
  --set seeds.headlessService="my-app-headless.my-namespace.svc.cluster.local"
```

## Rename checklist

1. `Chart.yaml`: update `name`, `description`, `appVersion`
2. `templates/_helpers.tpl`: replace `distributed-core-app` with your chart name
3. `values.yaml`: set `image.repository`, adjust `replicaCount`, `resources`
4. `seeds.headlessService`: set to `<release>-headless.<namespace>.svc.cluster.local`

## Seed discovery

Three patterns are supported (configure via `values.yaml`):

| Pattern | Values key | Notes |
|---|---|---|
| Pattern A — init-container DNS | `seeds.headlessService` | Recommended for dynamic clusters |
| Pattern C — static list | `seeds.staticList` | Simple; use when replicas are fixed |
| No seeds (single-node) | leave both empty | First node starts without peers |

When `seeds.headlessService` is set, an init container (`distributed-core-bootstrap`)
runs before the main container and writes resolved seed IPs to `/bootstrap/seeds`.
The main container reads them via `DCORE_SEEDS_FILE=/bootstrap/seeds`.

## Values reference

| Key | Type | Default | Description |
|-----|------|---------|-------------|
| `replicaCount` | int | `3` | Number of StatefulSet replicas. |
| `image.repository` | string | `my-app` | Container image. |
| `image.tag` | string | `1.0.0` | Image tag. |
| `image.pullPolicy` | string | `IfNotPresent` | Pull policy. |
| `gossip.port` | int | `7946` | Gossip/cluster-membership UDP port. |
| `service.type` | string | `ClusterIP` | API Service type. |
| `service.apiPort` | int | `8080` | API Service port. |
| `seeds.headlessService` | string | `""` | Headless Service FQDN for init-container DNS seed resolution. |
| `seeds.staticList` | string | `""` | Comma-separated static seed list (Pattern C). |
| `probes.liveness` | object | `httpGet /healthz:api` | Liveness probe config. |
| `probes.readiness` | object | `httpGet /readyz:api` | Readiness probe config. |
| `resources` | object | 100m/128Mi req; 500m/512Mi lim | CPU/memory resource requests and limits. |
| `pdb.enabled` | bool | `true` | Create a PodDisruptionBudget. |
| `pdb.minAvailable` | int | `2` | Minimum Pods available during disruption. |
| `networkPolicy.enabled` | bool | `true` | Create a NetworkPolicy. |
| `networkPolicy.allowIngressFromNamespaces` | list | `[default, monitoring]` | Namespaces allowed to reach the API port. |
| `affinity` | object | soft pod anti-affinity | Pod scheduling affinity rules. |
| `env` | list | `[]` | Extra env vars for the main container. |
| `extraVolumes` | list | `[]` | Extra volumes. |
| `extraVolumeMounts` | list | `[]` | Extra volume mounts for the main container. |

## Pod security

The chart defaults follow the Kubernetes `restricted` PodSecurity profile:
- `runAsNonRoot: true`, `runAsUser: 1000`
- `readOnlyRootFilesystem: true` (writable `/tmp` emptyDir provided)
- `allowPrivilegeEscalation: false`, `capabilities.drop: [ALL]`
- `seccompProfile: RuntimeDefault`

Override `podSecurityContext` or `securityContext` in values if your app
requires additional capabilities.

## See also

- `docs/patterns/init-container-bootstrap.md` — Pattern A seed discovery
- `docs/patterns/seed-discovery-pattern-c-configmap.md` — Pattern C seed discovery
- `docs/spinoffs/sqs-equivalent-workload-bootstrap-plan.md` — SQS consumer wiring
- `docs/spinoffs/videonowandlater-workload-bootstrap-plan.md` — VNL consumer wiring
