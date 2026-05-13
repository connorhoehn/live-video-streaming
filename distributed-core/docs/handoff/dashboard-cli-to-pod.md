# Migration guide: `dcore dashboard` CLI → dashboard pod (Helm)

**Status:** Active migration  
**Produced by:** hub#1657  
**CLI deprecated at:** hub#1656 (ControlPlaneServer marked `@deprecated`, commit 7b246f4)  
**CLI deletion target:** hub#1658 (after one minor release post-deprecation)

---

## Background

The `dcore dashboard` CLI command starts `ControlPlaneServer` — a raw
`http.Server` + WebSocket server that bundles routing, auth, metrics aggregation,
and static file serving into a single TypeScript process. This was the original
way to run the dashboard during development before the K8s-native stack existed.

The K8s-native replacement is the **dashboard Helm chart**
(`helm/distributed-core-dashboard/`), which deploys a purpose-built nginx
container serving the React SPA, proxied through an Ingress to the K8s API
server. It does not need `ControlPlaneServer` at all.

---

## What `dcore dashboard` used to do

| Concern | Old approach (CLI) | New approach (Helm) |
|---------|--------------------|---------------------|
| Serve dashboard SPA | `serveStatic()` in ControlPlaneServer | nginx container image |
| Proxy K8s API calls | N/A (used own `/api/*` routes) | Ingress `rewrite-target` to K8s apiserver |
| Auth | Bearer token in `.dcore-token` file | K8s RBAC + ServiceAccount + impersonation headers |
| Metrics endpoint | `/metrics` in ControlPlaneServer | ServiceMonitor + Prometheus scrape |
| Topology / cluster data | Internal TypeScript aggregation | K8s watch streams via `useKubeListWatch` hooks |
| Start command | `dcore dashboard` | `helm install dcore-dashboard ./helm/distributed-core-dashboard` |

---

## Migration steps

### 1. Ensure Tilt / local cluster is running

```bash
# Colima + k3s (existing dev setup)
tilt up
```

The Tiltfile builds and deploys the dashboard image automatically. No manual
`dcore dashboard` invocation is needed.

### 2. Install the dashboard chart (if not using Tilt)

```bash
helm upgrade --install dcore-dashboard ./helm/distributed-core-dashboard \
  --namespace distributed-core \
  --set image.tag=latest
```

### 3. Access the dashboard

With Tilt running, the Ingress is available at:

```
http://localhost:8080/
```

(Port forwarded via Tilt's `k8s_resource` port mapping.)

Without Tilt:

```bash
kubectl port-forward svc/dcore-dashboard 8080:80 -n distributed-core
```

### 4. Configure K8s RBAC (replacing `.dcore-token`)

Create a ServiceAccount + ClusterRoleBinding that grants the dashboard read
access to `distributed-core.dev` CRDs:

```yaml
apiVersion: v1
kind: ServiceAccount
metadata:
  name: dcore-dashboard
  namespace: distributed-core
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: dcore-dashboard-viewer
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: dcore-dashboard-viewer   # defined in helm/distributed-core-dashboard/
subjects:
  - kind: ServiceAccount
    name: dcore-dashboard
    namespace: distributed-core
```

The Helm chart creates these automatically. No `.dcore-token` file is required.

### 5. Remove any `dcore dashboard` invocations

Search your scripts for the old CLI usage:

```bash
grep -r "dcore dashboard\|dcore-dashboard\|dashboardCommand" scripts/ Makefile docker-compose* 2>/dev/null
```

Replace any such invocation with the Helm/Tilt path above.

---

## What changes for the end user

Before: operators ran `dcore dashboard --port 9000` locally and opened
`http://localhost:9000`.

After: operators run `tilt up` (or `helm install`) and open
`http://localhost:8080` (or the Ingress URL). The dashboard is now always
in sync with the K8s cluster state via live-watch streams — no polling,
no separate process to keep alive.

---

## Timeline

| Date | Event |
|------|-------|
| hub#1656 | ControlPlaneServer marked `@deprecated`; runtime warning emitted |
| hub#1657 | This migration guide published |
| next minor | hub#1658: ControlPlaneServer.ts + ControlPlaneConfig.ts + dashboard CLI deleted |

---

*Questions or blockers → hub#1658 or raise a new hub blocker.*
