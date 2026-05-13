# Auth migration: .dcore-token → Kubernetes RBAC / SA token

**Hub task:** hub#1473  
**Date:** 2026-05-06

This guide shows how to replace the legacy `TokenManager` / `.dcore-token` bearer
token with a proper Kubernetes ServiceAccount token. Applies to any script or
application that currently sets `Authorization: Bearer $(cat .dcore-token)`.

---

## Why

`TokenManager` is deprecated as of v0.14 and will be removed in a future minor
release. The `.dcore-token` file approach has no revocation, no audit trail, and
doesn't integrate with Kubernetes RBAC. ServiceAccount tokens are:

- Short-lived (default 1 hour, auto-rotated by kubelet)
- Bound to a specific SA and namespace
- Auditable via the Kubernetes audit log (`deploy/audit/dcore-audit-policy.yaml`)

---

## One-time setup

```bash
# 1. Apply the SA manifests (if not already done)
kubectl apply -f deploy/rbac/serviceaccounts.yaml

# 2. Apply the appropriate RBAC sample for your use case
kubectl apply -f deploy/rbac/dcorectl-samples/read-only.yaml          # observers
kubectl apply -f deploy/rbac/dcorectl-samples/namespace-operator.yaml # team ops
kubectl apply -f deploy/rbac/dcorectl-samples/cluster-admin.yaml      # platform ops
```

---

## Replace .dcore-token in scripts

**Before:**

```bash
TOKEN=$(cat ~/.dcore-token)
curl -H "Authorization: Bearer $TOKEN" http://dashboard:9000/api/metrics
```

**After (short-lived on-demand token):**

```bash
# Request a 1-hour token for the dcorectl SA
TOKEN=$(kubectl create token dcorectl -n dcore-system --duration=3600s)
curl -H "Authorization: Bearer $TOKEN" http://dashboard:9000/api/metrics
```

**After (long-lived Secret token — use only for CI/CD, not human accounts):**

```bash
# Create a long-lived Secret (use sparingly)
kubectl apply -f - <<EOF
apiVersion: v1
kind: Secret
metadata:
  name: dcorectl-token
  namespace: dcore-system
  annotations:
    kubernetes.io/service-account.name: dcorectl
type: kubernetes.io/service-account-token
EOF

# Extract token
TOKEN=$(kubectl get secret dcorectl-token -n dcore-system -o jsonpath='{.data.token}' | base64 -d)
```

---

## Replace .dcore-token in applications (Node.js / TypeScript)

**Before:**

```typescript
import { TokenManager } from 'distributed-core'; // deprecated export
const tm = new TokenManager(process.env.DCORE_SECRET!);
// ...
const token = fs.readFileSync('.dcore-token', 'utf8').trim();
```

**After (in-cluster pod — projected SA token):**

```typescript
// Token is at the standard projected path — no library needed.
const token = fs.readFileSync(
  '/var/run/secrets/kubernetes.io/serviceaccount/token',
  'utf8',
).trim();
```

**After (out-of-cluster / development — kubectl create token):**

```typescript
import { execSync } from 'child_process';
const token = execSync(
  'kubectl create token dcorectl -n dcore-system --duration=3600s',
).toString().trim();
```

---

## Dashboard (browser)

The dashboard already supports K8s-native auth via three modes (see
`docs/dashboard/architecture.md`):

1. **SA token injection** — server injects `window.__DCORE_SA_TOKEN__` at boot.
2. **OIDC** — redirect to OIDC issuer; token returned via `?token=` query param.
3. **Manual paste** — paste a `kubectl create token` output into the login form.

The old `dcore-token` localStorage key is automatically migrated to sessionStorage
on first load and cleared. No manual steps needed.

---

## Cleanup

Once all consumers are migrated:

```bash
# Remove the legacy token file
rm -f ~/.dcore-token /etc/dcore/token

# Remove the legacy secret if any application created one
kubectl delete secret dcore-token -n distributed-core 2>/dev/null || true
```
