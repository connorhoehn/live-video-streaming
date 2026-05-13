// NodeKeySecretManager — reconciles one Secret per dcore node containing
// its Ed25519 signing keypair, mounted at /var/run/dcore/keys/ in the Pod.
//
// Design:
//   - One Secret per node, named dcore-node-keys-<node-name>.
//   - Secret is idempotent: if it already exists the manager leaves it alone
//     (keys must not rotate automatically — rotation is a manual operator action).
//   - Keys are generated using Node.js crypto (Ed25519 — fast, small, safe).
//   - Secret data keys: private-key.pem, public-key.pem.
//   - Annotated with dcore.io/key=true so the operator ClusterRole scope applies.
//
// The K8s Secret is created in the same namespace as the node's Pod (typically
// dcore-system) via the injected ObjectApplier. Callers are responsible for
// wiring the Volume + VolumeMount in the Pod spec.

import { generateKeyPairSync } from 'node:crypto';
import type { ObjectApplier } from '../workload/types';

export interface NodeKeySecretManagerOptions {
  applier: ObjectApplier;
  /** Namespace where Secrets are created. Default: 'dcore-system'. */
  namespace?: string;
}

export interface EnsureKeyResult {
  /** true if a new Secret was created; false if it already existed. */
  created: boolean;
  secretName: string;
}

export class NodeKeySecretManager {
  private readonly applier: ObjectApplier;
  private readonly namespace: string;

  constructor(opts: NodeKeySecretManagerOptions) {
    this.applier = opts.applier;
    this.namespace = opts.namespace ?? 'dcore-system';
  }

  // Ensure the signing-key Secret for a given node exists.
  // Generates a fresh Ed25519 keypair only if the Secret does not already exist.
  async ensureKeySecret(nodeName: string): Promise<EnsureKeyResult> {
    const secretName = NodeKeySecretManager.secretName(nodeName);

    // Check if the Secret already exists — if so, leave it untouched.
    let existing: unknown = null;
    try {
      existing = await this.applier.get('v1', 'Secret', this.namespace, secretName);
    } catch {
      // get() throws on 404 — treat as not-found.
    }

    if (existing) {
      return { created: false, secretName };
    }

    // Generate Ed25519 keypair.
    const { privateKey, publicKey } = generateKeyPairSync('ed25519', {
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    });

    const secret = {
      apiVersion: 'v1',
      kind: 'Secret',
      metadata: {
        name: secretName,
        namespace: this.namespace,
        labels: {
          'app.kubernetes.io/name': 'dcore-operator',
          'app.kubernetes.io/component': 'node-keys',
          // Required label so operator ClusterRole scope applies.
          'dcore.io/key': 'true',
          'dcore.io/node': nodeName,
        },
        annotations: {
          'dcore.io/key-algorithm': 'ed25519',
          'dcore.io/created-by': 'distributed-core-operator',
        },
      },
      type: 'Opaque',
      // Base64-encoded by the K8s API when stringData is used.
      stringData: {
        'private-key.pem': privateKey,
        'public-key.pem': publicKey,
      },
    };

    await this.applier.apply(secret);
    return { created: true, secretName };
  }

  // Delete the signing-key Secret for a node (call during node deprovisioning).
  async deleteKeySecret(nodeName: string): Promise<void> {
    const secretName = NodeKeySecretManager.secretName(nodeName);
    await this.applier.delete('v1', 'Secret', this.namespace, secretName);
  }

  static secretName(nodeName: string): string {
    return `dcore-node-keys-${nodeName}`;
  }

  // Returns the VolumeMount spec that should be added to the node Pod spec.
  static volumeMount(): object {
    return {
      name: 'dcore-node-keys',
      mountPath: '/var/run/dcore/keys',
      readOnly: true,
    };
  }

  // Returns the Volume spec that references the node's signing-key Secret.
  static volume(nodeName: string): object {
    return {
      name: 'dcore-node-keys',
      secret: {
        secretName: NodeKeySecretManager.secretName(nodeName),
        defaultMode: 0o400,  // owner read-only
      },
    };
  }
}
