# Kubernetes Auth — Security Reference

> **Single source of truth** for distributed-core's Kubernetes security
> model: ServiceAccount identities, RBAC matrix, impersonation,
> TokenReview / SubjectAccessReview, cert-manager TLS, audit policy,
> KMS encryption, KeyManager scope, and bootstrap Secret flow.

---

## 1. ServiceAccount model

Three ServiceAccounts live in the `dcore-system` namespace
(`deploy/rbac/serviceaccounts.yaml`):

| SA | Component | Token use |
|---|---|---|
| `dcore-operator` | Operator binary | Auto-mounted projected token; cluster-wide CRD watch + Deployment/StatefulSet management |
| `dcore-dashboard` | Dashboard backend | Projected token for TokenReview + K8s API reads; user impersonation |
| `dcorectl` | CLI (`dcorectl`) | Short-lived on-demand token via `kubectl create token` |

Apply:

```bash
kubectl apply -f deploy/rbac/serviceaccounts.yaml
```

---

## 2. RBAC matrix

### 2a. Operator (`dcore-operator`)

```yaml
# ClusterRole: dcore-operator-role
rules:
  - apiGroups: ["core.distributed.dev"]
    resources: ["workloads", "workloads/status",
                "resourceclaims", "resourceclaims/status",
                "alertrules", "scalingpolicies",
                "runbooks", "runbooks/status"]
    verbs: ["get", "list", "watch", "create", "update", "patch"]
  - apiGroups: ["apps"]
    resources: ["deployments", "statefulsets"]
    verbs: ["get", "list", "watch", "create", "update", "patch", "delete"]
  - apiGroups: ["autoscaling"]
    resources: ["horizontalpodautoscalers"]
    verbs: ["get", "list", "watch", "create", "update", "patch", "delete"]
  - apiGroups: [""]
    resources: ["events"]
    verbs: ["create", "patch"]
  - apiGroups: [""]
    resources: ["secrets"]
    resourceNames: ["dcore-operator-tls"]
    verbs: ["get"]
```

The operator **cannot** read arbitrary Secrets; it is scoped to its own
TLS secret by `resourceNames`.

### 2b. Dashboard (`dcore-dashboard`)

```yaml
# ClusterRole: dcore-dashboard-role
rules:
  - apiGroups: ["core.distributed.dev"]
    resources: ["workloads", "resourceclaims", "alertrules", "scalingpolicies"]
    verbs: ["get", "list", "watch", "create", "update", "patch", "delete"]
  - apiGroups: [""]
    resources: ["nodes", "namespaces", "events"]
    verbs: ["get", "list", "watch"]
  - apiGroups: ["authentication.k8s.io"]
    resources: ["tokenreviews"]
    verbs: ["create"]
  - apiGroups: ["authorization.k8s.io"]
    resources: ["subjectaccessreviews"]
    verbs: ["create"]
```

### 2c. dcorectl CLI personas

Three pre-built RBAC samples in `deploy/rbac/dcorectl-samples/`:

| File | Persona | Verbs |
|---|---|---|
| `read-only.yaml` | Observers, on-call | `get`, `list`, `watch` on all dcore CRDs |
| `namespace-operator.yaml` | Team ops | read + `create`, `update`, `patch` scoped to one namespace |
| `cluster-admin.yaml` | Platform ops | Full CRUD on all dcore CRDs cluster-wide |

Apply the appropriate sample:

```bash
kubectl apply -f deploy/rbac/dcorectl-samples/read-only.yaml
```

---

## 3. User impersonation (dashboard)

The dashboard backend uses the `dcore-dashboard` SA token to call the K8s
API. When a user authenticates (via OIDC or SA token paste), the backend
passes impersonation headers so all API calls run under the user's identity:

```
Impersonate-User: <username>
Impersonate-Group: system:authenticated
```

The `dcore-dashboard` ClusterRole includes the `impersonate` verb on
`users`, `groups`, and `serviceaccounts` resources, scoped to the
`distributed-core` namespace:

```yaml
- apiGroups: [""]
  resources: ["users", "groups", "serviceaccounts"]
  verbs: ["impersonate"]
  resourceNames: []   # all users; narrow this for stricter tenancy
```

This means the dashboard never has more access than the authenticated
user — the K8s API enforces the user's own RBAC on each request.

---

## 4. TokenReview and SubjectAccessReview

**TokenReview** — the dashboard verifies an incoming bearer token by
posting a `TokenReview` to the K8s API:

```typescript
// POST /apis/authentication.k8s.io/v1/tokenreviews
const review = {
  apiVersion: 'authentication.k8s.io/v1',
  kind: 'TokenReview',
  spec: { token: bearerToken },
};
// response.status.authenticated: boolean
// response.status.user.username: string
```

**SubjectAccessReview** — before performing a destructive action, the
backend checks whether the impersonated user is authorized:

```typescript
// POST /apis/authorization.k8s.io/v1/subjectaccessreviews
const sar = {
  spec: {
    user: username,
    resourceAttributes: {
      namespace: 'distributed-core',
      verb: 'delete',
      resource: 'workloads',
      group: 'core.distributed.dev',
    },
  },
};
// response.status.allowed: boolean
```

---

## 5. cert-manager TLS

The operator and dashboard serve over TLS issued by cert-manager. The
certificate manifests are in `k8s/tls/`:

| File | Purpose |
|---|---|
| `selfsigned-issuer.yaml` | Self-signed `ClusterIssuer` for bootstrapping |
| `operator-webhook-certificate.yaml` | TLS cert for the operator's admission webhook |

Install cert-manager before applying these:

```bash
helm install cert-manager jetstack/cert-manager \
  --namespace cert-manager --create-namespace \
  --set installCRDs=true
```

Then apply the issuers and certificates:

```bash
kubectl apply -f k8s/tls/selfsigned-issuer.yaml
kubectl apply -f k8s/tls/operator-webhook-certificate.yaml
```

For production, replace the self-signed issuer with a `ClusterIssuer`
backed by Let's Encrypt or your internal PKI.

---

## 6. Audit policy

The audit policy is defined in `deploy/audit/dcore-audit-policy.yaml`
(referenced by the kube-apiserver `--audit-policy-file` flag).

Key rules:

| Level | Applies to |
|---|---|
| `Metadata` | All `core.distributed.dev` CRD operations |
| `Request` | `ScalingPolicy` updates (captures spec changes) |
| `None` | `GET /healthz`, `/metrics`, `/readyz` (noise reduction) |
| `RequestResponse` | `create` and `delete` on `Workload` CRs |

Audit logs are written to `/var/log/audit/kube-audit.log` and should be
shipped to your SIEM via a log aggregator (Fluentd, Vector, etc.).

---

## 7. KMS encryption

Secrets at rest can be encrypted using the Kubernetes KMS plugin. Add
the following to the kube-apiserver `EncryptionConfiguration`:

```yaml
resources:
  - resources:
      - secrets
    providers:
      - kms:
          name: dcore-kms
          endpoint: unix:///var/run/kmsplugin/socket.sock
          cachesize: 1000
          timeout: 3s
      - identity: {}
```

The KMS plugin delegates to your cloud provider's key management service
(AWS KMS, GCP Cloud KMS, Azure Key Vault). The `dcore-operator` SA does
**not** need KMS access — it reads the already-decrypted secret values
from the API server.

---

## 8. KeyManager scope

`KeyManager` (when present) manages application-level encryption keys
stored in `dcore-system` Secrets. Its scope:

- Generates AES-256-GCM data encryption keys (DEKs) on demand
- Wraps DEKs with a master key fetched from a KMS provider
- Stores wrapped DEKs in a `Secret` named `dcore-keyring`
- **Does not** interact with kubelet or cluster-level KMS

The `dcore-operator` SA has `get` access to `dcore-keyring` via
`resourceNames` scoping — it cannot read other secrets.

---

## 9. Bootstrap Secret flow

On first startup, the operator creates a bootstrap secret for its own
TLS handshake with the admission webhook. The flow:

1. cert-manager creates the `Certificate` CR (`k8s/tls/operator-webhook-certificate.yaml`).
2. cert-manager issues a certificate and writes it to Secret
   `dcore-operator-tls` in `dcore-system`.
3. The operator reads `dcore-operator-tls` (allowed by RBAC `resourceNames`).
4. The admission webhook uses the certificate for mutual TLS with the API server.
5. On cert rotation, cert-manager updates the Secret; the operator
   reloads via a file watch on the mounted Secret volume.

If the webhook certificate is not ready within 60s of operator startup,
the operator logs a `warn` and disables the webhook temporarily. A
liveness probe will restart the operator if the webhook stays down for
> 5 minutes.

---

## 10. Migrating from .dcore-token

See `docs/migration/auth-v0.x-to-k8s-rbac.md` for step-by-step
instructions on replacing the deprecated `TokenManager` / `.dcore-token`
file with SA tokens.

---

## Quick reference

```bash
# Apply all RBAC manifests
kubectl apply -f deploy/rbac/serviceaccounts.yaml
kubectl apply -f deploy/rbac/dcorectl-samples/read-only.yaml

# Get a short-lived CLI token (1 hour)
kubectl create token dcorectl -n dcore-system --duration=3600s

# Verify operator SA permissions
kubectl auth can-i list workloads \
  --as=system:serviceaccount:dcore-system:dcore-operator \
  --all-namespaces

# Verify dashboard cannot read arbitrary secrets
kubectl auth can-i get secrets \
  --as=system:serviceaccount:dcore-system:dcore-dashboard \
  -n dcore-system
# Expected: no

# Check cert-manager certificate status
kubectl get certificate -n dcore-system
```
