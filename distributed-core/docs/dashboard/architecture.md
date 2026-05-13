# ADR: Dashboard talks to K8s API directly (no BFF)

**Status:** Accepted  
**Date:** 2026-05-06  
**Hub task:** hub#1557

---

## Context

The current dashboard communicates via a custom `ControlPlaneServer` HTTP API
(src/controlplane/api/), secured with a bearer token managed by `TokenManager`.
As part of the k8s-cleanup initiative (R8), the dashboard needs to move to a
K8s-native communication model.

Two options were considered:

| Option | Description |
|--------|-------------|
| **A — Direct to K8s API** | Dashboard fetches from the Kubernetes API server directly (list/watch CRDs, patch resources). Same-origin served behind an Ingress proxy. |
| **B — BFF (Backend For Frontend)** | Keep a thin Node.js proxy that rewrites K8s API calls and adds a business logic layer. |

## Decision: Option A — Direct to K8s API

The dashboard will talk to the Kubernetes API server **directly**, with no
intermediate BFF.

### Rationale

1. **K8s gives us auth for free.** ServiceAccount tokens (projected volumes) and
   OIDC flows replace the custom `TokenManager`. No custom bearer-token management.
2. **kubectl semantics match the UI.** The same list/watch/patch calls that
   `kubectl` uses are the right primitives. A BFF would just be a thin pass-through
   with extra operational surface.
3. **Simpler deployment.** One fewer workload to maintain, resource-request,
   and debug. The Ingress proxy handles routing and TLS.
4. **Watch streams are native.** `informers` / watch endpoints give real-time
   updates without a WebSocket layer.

### Same-origin Ingress strategy

The Ingress rewrite rule proxies `/api/` to the K8s API server so the browser
sees all requests as same-origin (no CORS required for the common case):

```
Ingress:
  /           → dashboard pod :9000
  /api/       → kubernetes.default.svc :443 (rewrite to strip /api prefix)
```

This pattern is well-established (Kubernetes Dashboard, Headlamp, Lens all use
it). The K8s API's own RBAC is the authorization layer.

### CORS

Not required for the same-origin Ingress path. If an operator exposes the
dashboard on a different origin (e.g., localhost during development), they must
either:
- Use the Ingress proxy (recommended), or
- Add `--cors-allowed-origins` to the K8s API server flags (cluster-admin
  decision, not dashboard config).

The dashboard itself does **not** set or require CORS headers.

### CSP (Content Security Policy)

The Ingress adds the following `Content-Security-Policy` response header:

```
default-src 'self';
script-src  'self' 'unsafe-inline';   # vite dev only; prod uses hashes
style-src   'self' 'unsafe-inline';
connect-src 'self';                    # all /api/* calls are same-origin
img-src     'self' data:;
```

`connect-src 'self'` is intentionally strict — the dashboard should never
call external APIs directly.

### Authentication modes (three supported)

| Mode | How it works | When to use |
|------|-------------|-------------|
| **Injected SA token** | Pod mounts `/var/run/secrets/kubernetes.io/serviceaccount/token`; dashboard reads it at startup | Production (default) |
| **OIDC redirect → exchange** | Dashboard redirects to IdP, exchanges code for token, stores in `sessionStorage` | External users / multi-tenant |
| **Manual kubeconfig paste** | User pastes a `clusters[0].user.token` value into a login form | Local dev fallback |

The deprecated `.dcore-token` file mechanism (hub#1664) is removed in this flow.

## Explicit non-goals

- **No BFF.** We will not add a Node.js proxy with business logic between the
  dashboard and the K8s API.
- **No custom auth server.** OIDC IdP is the operator's concern, not ours.
- **No direct pod-exec or log-streaming through the dashboard.** Those require
  WebSocket upgrades via the K8s API — treat as a future feature, not MVP.
- **No multi-cluster support.** Single kubeconfig context per dashboard instance.
  Multi-cluster is out of scope for v1alpha1.

## Consequences

- `src/controlplane/api/**` can be deleted once all dashboard pages are migrated
  to direct K8s API calls (R8 hub tasks 1652–1653).
- `WebSocketBroadcaster` is replaced by K8s watch streams (hub#1654–1655).
- `TokenManager` is replaced by SA token projection (hub#1663–1666).
- Dashboard authentication code (`dashboard/src/hooks/useAuth.ts` or equivalent)
  must support the three modes above (hub#1563).
