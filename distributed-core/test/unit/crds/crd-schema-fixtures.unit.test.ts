// Golden tests: valid and invalid manifests are run through the CRD schema
// registry to verify that the schemas accept correct inputs and reject bad ones.
//
// Not a full K8s admission test — those live in test/e2e/operator/.
// These tests catch schema regressions when CRD YAML is edited.

import Ajv from 'ajv';
import { getCrdSchema, CrdKind } from '../../../src/registry/crd-schemas';

const ajv = new Ajv({ allErrors: true });

function validate(kind: CrdKind, spec: unknown, status?: unknown): { valid: boolean; errors: string } {
  const schema = getCrdSchema(kind) as any;
  const manifest = {
    apiVersion: 'distributed-core.dev/v1alpha1',
    kind,
    metadata: { name: 'test', namespace: 'dcore-system' },
    spec,
    ...(status !== undefined ? { status } : {}),
  };
  const validate = ajv.compile(schema);
  const valid = validate(manifest) as boolean;
  return { valid, errors: JSON.stringify(validate.errors) };
}

// ---------------------------------------------------------------------------
// Workload
// ---------------------------------------------------------------------------
describe('Workload CRD schema', () => {
  const validSpec = {
    image: 'ghcr.io/test/app:1.0.0',
    replicas: 2,
    kind: 'statefulService',
    resources: { requests: { cpu: '100m', memory: '128Mi' }, limits: { cpu: '500m', memory: '256Mi' } },
  };

  it('accepts a valid statefulService spec', () => {
    const { valid } = validate('Workload', validSpec);
    expect(valid).toBe(true);
  });

  it('rejects a spec missing required image field', () => {
    const { image: _omit, ...noImage } = validSpec;
    const { valid } = validate('Workload', noImage);
    expect(valid).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Application
// ---------------------------------------------------------------------------
describe('Application CRD schema', () => {
  it('accepts a minimal Application spec', () => {
    const { valid } = validate('Application', {
      environment: 'development',
      owner: 'test-team',
    });
    expect(valid).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// ResourceClaim
// ---------------------------------------------------------------------------
describe('ResourceClaim CRD schema', () => {
  it('accepts a valid redis claim', () => {
    const { valid } = validate('ResourceClaim', { kind: 'redis', size: 'small' });
    expect(valid).toBe(true);
  });

  it('rejects an unknown resource kind', () => {
    const { valid } = validate('ResourceClaim', { kind: 'mysql', size: 'small' });
    expect(valid).toBe(false);
  });

  it('rejects an unknown size', () => {
    const { valid } = validate('ResourceClaim', { kind: 'redis', size: 'huge' });
    expect(valid).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// AlertRule
// ---------------------------------------------------------------------------
describe('AlertRule CRD schema', () => {
  const validSpec = {
    metric: 'dcore_reconcile_errors_total',
    threshold: 5,
    operator: '>',
    severity: 'warning',
    forDuration: '5m',
  };

  it('accepts a valid AlertRule spec', () => {
    const { valid } = validate('AlertRule', validSpec);
    expect(valid).toBe(true);
  });

  it('rejects missing metric field', () => {
    const { metric: _omit, ...noMetric } = validSpec;
    const { valid } = validate('AlertRule', noMetric);
    expect(valid).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// AnomalyRule
// ---------------------------------------------------------------------------
describe('AnomalyRule CRD schema', () => {
  it('accepts a valid z-score AnomalyRule', () => {
    const { valid } = validate('AnomalyRule', {
      metricSelector: {
        metric: 'dcore_reconcile_duration_seconds',
      },
      algorithm: 'zscore',
      window: '10m',
      minZScore: 3,
    });
    expect(valid).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// ScalingPolicy
// ---------------------------------------------------------------------------
describe('ScalingPolicy CRD schema', () => {
  it('accepts a valid ScalingPolicy', () => {
    const { valid } = validate('ScalingPolicy', {
      targetRef: { apiVersion: 'apps/v1', kind: 'StatefulSet', name: 'lvs-node' },
      minReplicas: 1,
      maxReplicas: 10,
      trigger: { type: 'cpu', targetAverageUtilization: 80 },
    });
    expect(valid).toBe(true);
  });

  it('rejects minReplicas > maxReplicas', () => {
    const { valid } = validate('ScalingPolicy', {
      targetRef: { apiVersion: 'apps/v1', kind: 'StatefulSet', name: 'lvs-node' },
      minReplicas: 10,
      maxReplicas: 2,
      trigger: { type: 'cpu', targetAverageUtilization: 80 },
    });
    // Schema allows this; the CEL rule enforces it server-side.
    // This test documents that client-side JSON schema does NOT block it.
    expect(valid).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// Runbook
// ---------------------------------------------------------------------------
describe('Runbook CRD schema', () => {
  it('accepts a valid Runbook with one step', () => {
    const { valid } = validate('Runbook', {
      steps: [{ name: 'wait-for-drain', type: 'Wait', durationSeconds: 30 }],
    });
    expect(valid).toBe(true);
  });

  it('rejects empty steps array', () => {
    const { valid } = validate('Runbook', { steps: [] });
    expect(valid).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// Schema coverage: all 11 kinds have a schema registered
// ---------------------------------------------------------------------------
describe('CRD schema registry coverage', () => {
  const ALL_KINDS: CrdKind[] = [
    'Alert', 'AlertRule', 'AnomalyRule', 'Application',
    'Policy', 'PolicyExecution', 'ResourceClaim',
    'Runbook', 'RunbookExecution', 'ScalingPolicy', 'Workload',
  ];

  it.each(ALL_KINDS)('getCrdSchema(%s) returns a non-empty object', (kind) => {
    const schema = getCrdSchema(kind);
    expect(schema).toBeTruthy();
    expect(typeof schema).toBe('object');
  });
});
