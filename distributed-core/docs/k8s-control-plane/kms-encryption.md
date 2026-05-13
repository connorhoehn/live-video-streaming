# KMS Envelope Encryption for distributed-core Secrets

Kubernetes stores Secret data base64-encoded in etcd by default — without additional configuration, anyone with etcd access can read them. KMS envelope encryption wraps the per-resource DEK (data encryption key) with a KMS-managed KEK (key encryption key), so etcd holds only ciphertext that requires a live KMS call to decrypt.

This document covers the recommended setup for the `distributed-core` namespace Secrets (gossip node keys, Raft cluster tokens, TLS certs).

## How envelope encryption works

```
Secret value
  └─ encrypted by DEK (AES-256 GCM, generated per resource)
       └─ encrypted by KEK (held in KMS, never leaves KMS)
```

The apiserver calls KMS to wrap/unwrap the DEK. The KEK itself never touches etcd or the apiserver disk. Rotation of the KEK re-wraps the DEK on next write without touching etcd directly.

## EncryptionConfiguration

Add an `EncryptionConfiguration` manifest and mount it into the apiserver pod (`--encryption-provider-config` flag).

```yaml
# /etc/kubernetes/enc/config.yaml  (on apiserver node)
apiVersion: apiserver.config.k8s.io/v1
kind: EncryptionConfiguration
resources:
  - resources:
      - secrets
    providers:
      # KMS v2 is preferred — single round-trip, local caching
      - kms:
          apiVersion: v2
          name: dcore-kms
          endpoint: unix:///var/run/kmsplugin/socket.sock
          timeout: 3s
      # Fallback: read existing unencrypted secrets during migration
      - identity: {}
```

Once all existing Secrets have been re-written (see migration step below), remove the `identity` fallback and restart the apiserver.

## Provider plugins

### AWS KMS

Use the [aws-encryption-provider](https://github.com/kubernetes-sigs/aws-encryption-provider):

```bash
# Key ARN from your CMK
KEY_ARN=arn:aws:kms:us-east-1:123456789012:key/mrk-abc123

docker run \
  -v /var/run/kmsplugin:/var/run/kmsplugin \
  registry.k8s.io/provider-aws/aws-encryption-provider:v0.3.0 \
  --key=$KEY_ARN --listen=unix:///var/run/kmsplugin/socket.sock
```

IAM role requirement for the node: `kms:Encrypt`, `kms:Decrypt`, `kms:GenerateDataKey`.

### GCP Cloud KMS

Use [k8s-cloudkms-plugin](https://github.com/GoogleCloudPlatform/k8s-cloudkms-plugin):

```bash
KEY_RESOURCE=projects/my-proj/locations/global/keyRings/k8s/cryptoKeys/dcore-secrets

./cloud_kms_plugin \
  --key-uri=$KEY_RESOURCE \
  --listen-addr=unix:///var/run/kmsplugin/socket.sock
```

Workload Identity or a service account key with `cloudkms.cryptoKeyVersions.useToEncrypt` and `useToDecrypt` is required.

### HashiCorp Vault

Use the [vault-k8s-kms-plugin](https://github.com/postfinance/vault-k8s-kms-plugin) or the official Vault KMS provider:

```bash
vault write sys/config/kms/kubernetes \
  transit_mount=transit key_name=dcore-secrets

./vault-k8s-kms-plugin \
  --vault-addr=https://vault.internal:8200 \
  --vault-token=$VAULT_TOKEN \
  --listen=/var/run/kmsplugin/socket.sock
```

## Migrating existing Secrets

After enabling encryption, re-write all existing Secrets to force them through the new provider:

```bash
kubectl get secrets -n distributed-core -o name \
  | xargs -I{} kubectl patch {} -n distributed-core \
      --type=merge --patch '{}'
# Verify the first Secret is now encrypted at rest:
ETCDCTL_API=3 etcdctl get /registry/secrets/distributed-core/dcore-node-keys \
  --endpoints=https://127.0.0.1:2379 \
  --cacert=/etc/kubernetes/pki/etcd/ca.crt \
  --cert=/etc/kubernetes/pki/etcd/healthcheck-client.crt \
  --key=/etc/kubernetes/pki/etcd/healthcheck-client.key \
  | strings | head -3
# Expect: "k8s:enc:kmsv2:v1:dcore-kms:..."
```

## Key rotation

1. Create a new key version in your KMS.
2. Update the `EncryptionConfiguration` to list the new key as the first provider.
3. Restart the apiserver — new writes use the new KEK automatically.
4. Re-write all Secrets to migrate DEKs: `kubectl get secrets ... | xargs kubectl patch ...`
5. Retire the old key version once all Secrets are confirmed re-wrapped.

KMS v2 caches the wrapped DEK locally; only the first read after a restart requires a live KMS call per Secret.

## distributed-core Secrets covered

| Secret | Contents |
|--------|----------|
| `dcore-node-keys` | RSA/EC key pairs for gossip signing (KeyManager) |
| `dcore-raft-token` | Raft cluster join token |
| `dcore-tls` | cert-manager-issued TLS for apiserver → operator mTLS |

The `TokenManager` static bearer token (`.dcore-token`) is deprecated and removed in v0.14.x; its Secret can be deleted once migrated to ServiceAccount token projection. See [auth-v0.x-to-k8s-rbac.md](../migration/auth-v0.x-to-k8s-rbac.md).
