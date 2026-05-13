# ResourceClaim: connectionString → connectionSecretRef Migration

## Background

In the initial implementation (`ResourceClaimController.ts`), provisioned connection
details (DSN, endpoint URL, credentials) are written back to
`ResourceClaim.status.connectionString` as a plain string. Storing secrets in CR
status violates K8s security best practice and fails audit requirements:

- `kubectl get resourceclaim` output exposes credentials
- RBAC on `resourceclaims/status` cannot restrict individual fields
- Secrets cannot be rotated without updating the CR

## New pattern: `connectionSecretRef`

Instead of writing credentials into status, the operator creates a `v1.Secret` in
the same namespace and writes only the Secret's name into the CR status:

```yaml
# ResourceClaim status (after migration)
status:
  phase: Bound
  connectionSecretRef:
    name: mydb-credentials       # Secret name in the same namespace
  # connectionString: ""         # [DEPRECATED] kept empty for transition period
```

The referenced Secret contains the actual credentials:

```yaml
apiVersion: v1
kind: Secret
metadata:
  name: mydb-credentials
  namespace: default
  ownerReferences:
    - apiVersion: distributed-core.dev/v1alpha1
      kind: ResourceClaim
      name: mydb
      uid: <claim-uid>
      controller: true
      blockOwnerDeletion: true
type: Opaque
data:
  connectionString: <base64>
  host: <base64>
  port: <base64>
  username: <base64>
  password: <base64>
```

The Secret is owned by the ResourceClaim via ownerReferences so it is garbage-collected
automatically when the claim is deleted.

## Consumer migration

Applications consuming `ResourceClaim.status.connectionString` (direct string read)
must migrate to:

```typescript
// Before
const dsn = claim.status.connectionString;

// After — read from the referenced Secret
const secretName = claim.status.connectionSecretRef?.name;
const secret = await applier.get('v1', 'Secret', namespace, secretName);
const dsn = Buffer.from(secret.data['connectionString'], 'base64').toString();
```

Or mount the Secret as an environment variable via `envFrom.secretRef` in the Pod spec.

## CRD status schema change

The `status.connectionSecretRef` field is additive (non-breaking for v1alpha1).
The `status.connectionString` field is marked `[DEPRECATED]` in the CRD description.

## Operator implementation notes

`ResourceClaimController.patchStatus()` must:
1. Create the Secret with connection details.
2. Set `status.connectionSecretRef.name` to the Secret name.
3. Leave `status.connectionString` empty (not set — omit the field).

Secret naming convention: `<claim-name>-credentials` in the claim's namespace.
