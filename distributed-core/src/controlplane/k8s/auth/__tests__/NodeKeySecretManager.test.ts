import { describe, test, expect, beforeEach } from '@jest/globals';
import { NodeKeySecretManager } from '../NodeKeySecretManager';
import { InMemoryObjectApplier } from '../../operator/__tests__/testHelpers';
import type { K8sObject } from '../../workload/types';

describe('NodeKeySecretManager', () => {
  let applier: InMemoryObjectApplier;
  let manager: NodeKeySecretManager;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    manager = new NodeKeySecretManager({ applier });
  });

  test('ensureKeySecret creates new Secret with Ed25519 keypair', async () => {
    const result = await manager.ensureKeySecret('node-1');

    expect(result.created).toBe(true);
    expect(result.secretName).toBe('dcore-node-keys-node-1');

    const secrets = applier.applied.filter((o: K8sObject) => o.kind === 'Secret');
    expect(secrets).toHaveLength(1);
    expect(secrets[0].metadata.name).toBe('dcore-node-keys-node-1');
    expect(secrets[0].metadata.namespace).toBe('dcore-system');
    expect((secrets[0] as unknown as { stringData: { 'private-key.pem': string; 'public-key.pem': string } }).stringData['private-key.pem']).toContain('BEGIN PRIVATE KEY');
    expect((secrets[0] as unknown as { stringData: { 'private-key.pem': string; 'public-key.pem': string } }).stringData['public-key.pem']).toContain('BEGIN PUBLIC KEY');
  });

  test('ensureKeySecret does not recreate existing Secret', async () => {
    await manager.ensureKeySecret('node-2');
    const firstSecret = applier.applied.filter((o: K8sObject) => o.kind === 'Secret')[0];

    const result = await manager.ensureKeySecret('node-2');

    expect(result.created).toBe(false);
    expect(result.secretName).toBe('dcore-node-keys-node-2');
    // No new Secret should be applied
    expect(applier.applied.filter((o: K8sObject) => o.kind === 'Secret')).toHaveLength(1);
    expect(applier.applied[0]).toBe(firstSecret);
  });

  test('ensureKeySecret uses custom namespace when provided', async () => {
    const customManager = new NodeKeySecretManager({ applier, namespace: 'custom-ns' });
    await customManager.ensureKeySecret('node-3');

    const secrets = applier.applied.filter((o: K8sObject) => o.kind === 'Secret');
    expect(secrets[0].metadata.namespace).toBe('custom-ns');
  });

  test('deleteKeySecret removes Secret', async () => {
    await manager.ensureKeySecret('node-4');
    await manager.deleteKeySecret('node-4');

    expect(applier.deleted).toHaveLength(1);
    expect(applier.deleted[0]).toMatchObject({
      apiVersion: 'v1',
      kind: 'Secret',
      namespace: 'dcore-system',
      name: 'dcore-node-keys-node-4',
    });
  });

  test('secretName generates correct name', () => {
    expect(NodeKeySecretManager.secretName('my-node')).toBe('dcore-node-keys-my-node');
  });

  test('volume and volumeMount return correct K8s specs', () => {
    const volume = NodeKeySecretManager.volume('test-node');
    const volumeMount = NodeKeySecretManager.volumeMount();

    expect(volume).toMatchObject({
      name: 'dcore-node-keys',
      secret: {
        secretName: 'dcore-node-keys-test-node',
        defaultMode: 0o400,
      },
    });
    expect(volumeMount).toMatchObject({
      name: 'dcore-node-keys',
      mountPath: '/var/run/dcore/keys',
      readOnly: true,
    });
  });

  test('created Secret has correct labels and annotations', async () => {
    await manager.ensureKeySecret('labeled-node');

    const secrets = applier.applied.filter((o: K8sObject) => o.kind === 'Secret');
    expect(secrets[0].metadata.labels).toMatchObject({
      'app.kubernetes.io/name': 'dcore-operator',
      'app.kubernetes.io/component': 'node-keys',
      'dcore.io/key': 'true',
      'dcore.io/node': 'labeled-node',
    });
    expect(secrets[0].metadata.annotations).toMatchObject({
      'dcore.io/key-algorithm': 'ed25519',
      'dcore.io/created-by': 'distributed-core-operator',
    });
  });
});
