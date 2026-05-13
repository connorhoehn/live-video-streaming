# Migration: MockResourceProvider state → ResourceClaim manifests

This guide converts imperative MockResourceProvider seed calls to
declarative `ResourceClaim` YAML manifests.

## Background

`MockResourceProvider` (being removed in hub#1364) seeded fake resources
for local development by calling `provider.seed({ kind, name, ... })`.
The equivalent in the CRD model is a `ResourceClaim` CR that the
`ResourceClaimController` reconciles into an actual provisioned resource.

## Mapping table

| MockResourceProvider call | ResourceClaim equivalent |
|---|---|
| `seed({ kind: 'redis', name: 'cache' })` | `spec.kind: redis` + `metadata.name: cache` |
| `seed({ kind: 'postgres', name: 'db' })` | `spec.kind: postgres` + `metadata.name: db` |
| `seed({ kind: 'sqs', name: 'jobs' })` | `spec.kind: sqs` + `metadata.name: jobs` |
| `seed({ kind: 'kafka', name: 'events' })` | `spec.kind: kafka` + `metadata.name: events` |

## Step-by-step migration

### 1. List seeded resources

Find all MockResourceProvider seed calls in your app's bootstrap code:

```sh
grep -r "provider.seed\|MockResourceProvider" src/ --include="*.ts"
```

### 2. Create ResourceClaim manifests

For each seeded resource, create a YAML file under `deploy/resources/`:

```yaml
# deploy/resources/redis-cache.yaml
apiVersion: core.distributed.dev/v1alpha1
kind: ResourceClaim
metadata:
  name: cache
  namespace: dcore-system
spec:
  kind: redis
  size: small
  consumers:
    - serviceAccountName: my-app-sa
```

Size values: `small` / `medium` / `large`  
Consumers: list of ServiceAccounts that will receive the `connectionString`.

### 3. Apply manifests

```sh
kubectl apply -f deploy/resources/
```

Check status:

```sh
kubectl get resourceclaim -n dcore-system
# NAME    KIND    PHASE   AGE
# cache   redis   Bound   10s
```

Once `PHASE=Bound`, the `status.connectionString` is populated and
available to consumer pods via a Secret projection (see
`ResourceClaimController` — it creates a Secret named
`<claim-name>-conn` in the same namespace).

### 4. Remove MockResourceProvider from application code

```typescript
// Before
import { MockResourceProvider } from 'distributed-core/controlplane';
const provider = new MockResourceProvider();
provider.seed({ kind: 'redis', name: 'cache' });

// After — no seeding needed; the CR drives provisioning
```

Remove the import and the seed calls.  The application reads the
connection string from the environment or Secret at runtime.

### 5. Update Application CR (if used)

If you have an `Application` CR that referenced the old provider, update
`spec.resourceRefs` to point to the `ResourceClaim` names:

```yaml
spec:
  resourceRefs:
    - name: cache        # matches ResourceClaim metadata.name
      kind: ResourceClaim
```

## Local dev / Tiltfile

Add a `local_resource` to apply the ResourceClaim manifests on start:

```python
# Tiltfile snippet
k8s_yaml(listdir('deploy/resources/'))
```

This ensures the claims are created before the application pod starts.

## Rollback

ResourceClaims have `helm.sh/resource-policy: keep` on the CRD, so deleting
the Helm release does not delete existing claims.  To remove:

```sh
kubectl delete resourceclaim -n dcore-system --all
```
