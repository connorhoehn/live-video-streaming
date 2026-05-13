import { describe, test, expect, beforeEach } from '@jest/globals';
import { rolloutRestart } from '../RolloutRestarter';
import { InMemoryObjectApplier } from '../../operator/__tests__/testHelpers';

describe('RolloutRestarter', () => {
  let applier: InMemoryObjectApplier;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
  });

  test('applies a restartedAt annotation patch to a Deployment', async () => {
    const result = await rolloutRestart(applier, 'Deployment', 'web-api', 'prod');
    expect(result.kind).toBe('Deployment');
    expect(result.name).toBe('web-api');
    expect(result.namespace).toBe('prod');
    expect(result.restartedAt).toBeDefined();

    const obj = await applier.get('apps/v1', 'Deployment', 'prod', 'web-api');
    expect(obj).not.toBeNull();
    expect(obj!.spec.template.metadata.annotations['kubectl.kubernetes.io/restartedAt']).toBe(result.restartedAt);
  });

  test('applies a restartedAt annotation patch to a StatefulSet', async () => {
    const result = await rolloutRestart(applier, 'StatefulSet', 'cache', 'infra');
    expect(result.kind).toBe('StatefulSet');

    const obj = await applier.get('apps/v1', 'StatefulSet', 'infra', 'cache');
    expect(obj).not.toBeNull();
  });

  test('restartedAt is a valid ISO string', async () => {
    const result = await rolloutRestart(applier, 'Deployment', 'x', 'ns');
    const parsed = new Date(result.restartedAt);
    expect(parsed.getTime()).not.toBeNaN();
  });

  test('successive restarts produce different timestamps', async () => {
    const r1 = await rolloutRestart(applier, 'Deployment', 'x', 'ns');
    await new Promise((r) => setTimeout(r, 5));
    const r2 = await rolloutRestart(applier, 'Deployment', 'x', 'ns');
    expect(r1.restartedAt).not.toBe(r2.restartedAt);
  });
});
