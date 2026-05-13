# Design spec — `announceAddress: 'auto'` Pod DNS auto-detection

**Status: DEFERRED** — do not implement until a consumer explicitly requests this.
Setting `announceAddress` manually via env var works well for current consumers.

**Pull signal:** when a spin-off consumer reports that computing the Pod DNS
FQDN in their Tiltfile/manifests is fragile, or when the manual approach causes
a bug in ≥1 consumer, promote this spec to a tracked task.

---

## Problem

Every distributed-core consumer in Kubernetes must set `announceAddress` to the
Pod's own DNS name so that peer nodes can reach it. The formula is:

```
${HOSTNAME}.${SERVICE_NAME}-headless.${POD_NAMESPACE}.svc.cluster.local
```

Consumers must inject `HOSTNAME`, `POD_NAMESPACE`, and `SERVICE_NAME` as env
vars via downwardAPI + static values and compute the FQDN themselves. This is
repetitive across repos and fragile when the Service name changes.

## Current approach (sufficient for existing consumers)

```yaml
env:
  - name: POD_NAME
    valueFrom:
      fieldRef:
        fieldPath: metadata.name
  - name: POD_NAMESPACE
    valueFrom:
      fieldRef:
        fieldPath: metadata.namespace
  - name: DCORE_ANNOUNCE_ADDRESS
    value: "$(POD_NAME).my-app-headless.$(POD_NAMESPACE).svc.cluster.local:7946"
```

## Proposed API

Add `'auto'` as an accepted value for the existing `announceAddress` field:

```typescript
interface TransportConfig {
  // existing field — extended to accept 'auto'
  announceAddress?: string | 'auto';

  // companion: required when announceAddress='auto'
  autoDetect?: {
    /**
     * Headless Service name. Defaults to "${SERVICE_NAME}-headless" where
     * SERVICE_NAME is read from process.env.SERVICE_NAME.
     */
    headlessServiceName?: string;

    /**
     * Port to append to the resolved FQDN. Defaults to the gossip port.
     */
    port?: number;
  };
}
```

### Resolution algorithm (when `announceAddress === 'auto'`)

1. Read `HOSTNAME` from `process.env.HOSTNAME` (set automatically by K8s).
2. Read `POD_NAMESPACE` from `process.env.POD_NAMESPACE` (downwardAPI or
   `OPERATOR_NAMESPACE` fallback).
3. Read headless Service name from `autoDetect.headlessServiceName` or
   `process.env.SERVICE_NAME + '-headless'`.
4. Assemble: `${HOSTNAME}.${headlessService}.${namespace}.svc.cluster.local:${port}`.
5. Verify via `dns.lookup()` — warn if resolution fails but do not abort.

### Example usage

```typescript
const cluster = await Cluster.create({
  nodeId: process.env.HOSTNAME!,
  transport: {
    announceAddress: 'auto',
    autoDetect: { headlessServiceName: 'my-app-headless', port: 7946 },
    seedNodes: process.env.DCORE_SEED_NODES?.split(',') ?? [],
  },
});
```

### Kubernetes manifest changes (with auto)

The downwardAPI env block shrinks:

```yaml
env:
  - name: POD_NAMESPACE
    valueFrom:
      fieldRef:
        fieldPath: metadata.namespace
  # HOSTNAME is provided automatically by K8s — no explicit injection needed
```

## Why DEFERRED

- The manual approach requires 4 extra YAML lines per StatefulSet; that's not
  painful enough to justify adding library logic.
- `HOSTNAME` and `POD_NAMESPACE` are reliably set by K8s — the manual formula
  is deterministic and transparent.
- Adding library logic that reads env vars creates a new hidden dependency that
  makes local development outside K8s slightly less ergonomic (you'd need to set
  those env vars in `.env` files).

## Implementation notes (for when this lands)

- Add to `src/cluster/k8s/autoAnnounceAddress.ts` — keep it isolated from
  `Cluster.ts` for easy testing.
- The function signature: `autoAnnounceAddress(options: AutoDetectOptions): string`
  (sync, no async — `dns.lookup` verification is optional/best-effort).
- Unit test: mock `process.env`, verify FQDN assembly for different namespace/svc combinations.

## See also

- `src/cluster/Cluster.ts:177` — `announceAddress` field definition
- `docs/patterns/k8s-deployment.md` — existing deploy patterns
- `helm/distributed-core-app/templates/statefulset.yaml` — downwardAPI env injection
