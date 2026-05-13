# Dashboard auth patterns

The distributed-core dashboard is a pure SPA that calls the Kubernetes API
directly from the browser. This page documents the three deployment patterns
in order of preference.

---

## Pattern A — Same-origin nginx Ingress (recommended for production)

The nginx Ingress controller acts as a reverse proxy, routing API paths to the
K8s API server and everything else to the dashboard Pod. The browser sees a
single origin; no CORS headers are needed.

```
Browser
  └─ https://dashboard.example.com
       ├─ /api/*   → kube-apiserver:443   (nginx proxy_pass + HTTPS)
       ├─ /apis/*  → kube-apiserver:443
       ├─ /openapi/* → kube-apiserver:443
       └─ /       → dashboard-pod:9000
```

The Helm chart (`helm/distributed-core-dashboard`) ships this Ingress.
Enable it with:

```bash
helm install dcore-dashboard ./helm/distributed-core-dashboard \
  --set ingress.enabled=true \
  --set ingress.host=dashboard.example.com \
  --set ingress.apiserverTlsVerify=off   # or "on" with a trusted CA
```

**Authentication:** the dashboard reads the projected ServiceAccount token at
`/var/run/secrets/kubernetes.io/serviceaccount/token` and injects it as
`Authorization: Bearer <token>`. nginx passes the header through unchanged.
The K8s API RBAC is the sole authorization layer — no separate auth server.

**Gateway API alternative:** see the comment block at the bottom of
`helm/distributed-core-dashboard/templates/ingress.yaml` for an HTTPRoute
equivalent.

---

## Pattern B — kubectl proxy (local dev / CI)

`kubectl proxy` serves the K8s API at `http://localhost:8001` with CORS
enabled. The dashboard's vite dev server proxies `/api/` to this port.

```bash
# Terminal 1: start kubectl proxy
kubectl proxy --port=8001 --accept-hosts='.*' \
  --accept-paths='^/(api|apis|openapi|version)(/.*)?$'

# Terminal 2: start vite dev server
cd dashboard && npx vite   # proxies /api/ → localhost:8001
```

This is how `tilt up` works locally (via `dashboard-dev` local_resource) and
how the `test/ui/kind-proxy-server.js` works in CI (`K8S_TEST=1`).

**Authentication:** `kubectl proxy` uses the credentials from your local
kubeconfig. In CI the kind cluster's admin kubeconfig is used.

**Not for production:** kubectl proxy has no TLS, no authentication, and
listens on loopback only. Never expose it outside the local machine.

---

## Pattern C — oauth2-proxy (multi-user clusters)

For clusters where multiple users share the dashboard, place oauth2-proxy in
front and use the user's OIDC token for K8s API calls (user impersonation).

```
Browser
  └─ https://dashboard.example.com
       └─ oauth2-proxy (OIDC login → sets cookie)
            └─ nginx Ingress
                 ├─ /api/*  → kube-apiserver (with Impersonate-User: <user>)
                 └─ /       → dashboard-pod
```

K8s RBAC is scoped per-user. The ServiceAccount used by the dashboard Pod
must have `impersonate` permission on `users` in the `authorization.k8s.io`
API group.

```yaml
# RBAC to allow the dashboard SA to impersonate any user
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRole
metadata:
  name: dashboard-impersonator
rules:
  - apiGroups: [authorization.k8s.io]
    resources: [users, groups]
    verbs: [impersonate]
---
apiVersion: rbac.authorization.k8s.io/v1
kind: ClusterRoleBinding
metadata:
  name: dashboard-impersonator
roleRef:
  apiGroup: rbac.authorization.k8s.io
  kind: ClusterRole
  name: dashboard-impersonator
subjects:
  - kind: ServiceAccount
    name: dcore-dashboard
    namespace: default
```

The dashboard's `kubeFetch` function supports impersonation headers
(`impersonateUser`, `impersonateGroups` in `KubeFetchOptions`).

---

## Comparison table

| | Pattern A (nginx Ingress) | Pattern B (kubectl proxy) | Pattern C (oauth2-proxy) |
|---|---|---|---|
| Use case | Production, single-SA auth | Local dev / CI | Multi-user production |
| TLS | Yes (cert-manager) | No | Yes |
| CORS | Not needed (same-origin) | Not needed (loopback) | Not needed (same-origin) |
| Auth | ServiceAccount token | kubeconfig | OIDC + impersonation |
| Complexity | Low | Very low | Medium |
| RBAC scope | Single SA | kubectl user | Per-OIDC user |

---

## Security notes

- The dashboard never stores tokens server-side. Tokens live in the browser's
  `sessionStorage` only (cleared on tab close).
- RBAC is the sole authorization gate. Limit the dashboard's ServiceAccount to
  the minimum required verbs (`list`, `watch`, `get`). See
  `docs/install/production-checklist.md` for RBAC hardening notes.
- If the K8s API server uses a self-signed CA (default for most clusters):
  set `ingress.apiserverTlsVerify=off` in Pattern A, or provide the CA bundle
  via a ConfigMap volume mount and `nginx.ingress.kubernetes.io/proxy-ssl-trusted-certificate`.
