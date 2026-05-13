# Node Key Rotation under Kubernetes

The `RotatingKeyManager` wraps `KeyManager` with key versioning and a grace period during which both the retiring key and the new key are accepted for signature verification. This document explains how to trigger and observe a rotation in a running Kubernetes cluster.

## What gets rotated

The `dcore-node-keys` Secret holds the active RSA/EC key pair used by the gossip layer to sign and verify JOIN/LEAVE messages and inter-node RPC calls. Rotating this key replaces the signing key while keeping the old key valid for verification until all nodes have converged on the new one.

**Scope reminder**: KeyManager and RotatingKeyManager are library-internal node-to-node signing only. They are not used for orchestration-plane authn/authz — that role belongs to Kubernetes ServiceAccount tokens. See [kms-encryption.md](./kms-encryption.md) for protecting the Secrets at rest.

## Rotation flow

```
Operator triggers rotate()
  │
  ├─ RotatingKeyManager.rotate()
  │    ├─ generates new key pair
  │    ├─ adds new key as active version
  │    └─ keeps old key in grace-period map (default: 5 min)
  │
  ├─ Operator writes new public key to dcore-node-keys Secret
  │    └─ kubectl patch secret dcore-node-keys -p '{"data":{"public.pem":"..."}}'
  │
  └─ Nodes hot-reload the Secret via projected volume
       └─ Each node calls RotatingKeyManager.loadPublicKey(version, pem)
            └─ Old version still accepted during grace period
                 └─ After grace period: old version rejected
```

## Triggering rotation via kubectl

The operator exposes a rotation endpoint. For a manual rotation without deploying new code:

```bash
# 1. Trigger rotation — operator calls RotatingKeyManager.rotate() and updates the Secret
kubectl annotate deploy distributed-core-operator \
  -n distributed-core \
  core.distributed.dev/rotate-node-keys="$(date -u +%Y%m%dT%H%M%SZ)" \
  --overwrite

# 2. Observe the operator log for the rotation event
kubectl logs -n distributed-core -l app.kubernetes.io/component=operator \
  --since=1m | grep -i "key rotation"

# 3. Confirm the Secret was updated
kubectl get secret dcore-node-keys -n distributed-core \
  -o jsonpath='{.metadata.annotations.core\.distributed\.dev/key-version}'
```

## Programmatic rotation (operator code)

```typescript
import { RotatingKeyManager } from 'distributed-core';

// In the operator reconcile loop:
async function rotateNodeKeys(
  km: RotatingKeyManager,
  k8sClient: K8sClient,
  namespace: string,
): Promise<void> {
  const { publicKey, version } = await km.rotate();

  // Persist new public key to the dcore-node-keys Secret
  await k8sClient.patchSecret(namespace, 'dcore-node-keys', {
    data: {
      'public.pem': Buffer.from(publicKey).toString('base64'),
    },
    metadata: {
      annotations: { 'core.distributed.dev/key-version': version },
    },
  });
  // Nodes reload the projected volume automatically; no restart required.
}
```

## Grace period

The default grace period is 5 minutes — old signatures from nodes that haven't yet reloaded the new key are still accepted. Tune via `RotatingKeyManager` constructor:

```typescript
const km = new RotatingKeyManager({
  gracePeriodMs: 10 * 60 * 1000, // 10 minutes for slower clusters
});
```

Set the grace period longer than your node Secret reload latency. Projected volumes in Kubernetes refresh on the `kubelet`'s `syncFrequency` (default 1 min) plus propagation delay; 5 minutes is typically sufficient.

## Verifying convergence

After rotation, watch the `dcore_node_key_version` gauge in Prometheus (emitted by each node) until all nodes report the same version:

```promql
count by (key_version) (dcore_node_key_version)
# Healthy: single time series with count = total_nodes
# Rotating: two time series (old + new versions) — expect convergence within grace period
```

## Emergency revocation

If a key is compromised, rotate immediately and set `gracePeriodMs: 0` to reject the old key instantly. This will cause nodes that haven't reloaded to fail signature verification — their gossip messages will be dropped until they reload. In most clusters this resolves within the kubelet sync period (~1 min).

```typescript
const km = new RotatingKeyManager({ gracePeriodMs: 0 });
await km.rotate(); // old key rejected immediately
```
