import { describe, test, expect, beforeEach } from '@jest/globals';
import { AlertRuleController, MetricsReader } from '../AlertRuleController';
import { InMemoryObjectApplier } from '../../operator/__tests__/testHelpers';
import { EventRecorder } from '../../operator/EventRecorder';
import type { K8sObject } from '../../workload/types';

class FakeMetricsReader implements MetricsReader {
  private readonly values = new Map<string, number>();

  setValue(metric: string, value: number): void {
    this.values.set(metric, value);
  }

  getValue(metric: string): number | undefined {
    return this.values.get(metric);
  }
}

describe('AlertRuleController', () => {
  let applier: InMemoryObjectApplier;
  let metricsReader: FakeMetricsReader;
  let recorder: EventRecorder;
  let controller: AlertRuleController;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    metricsReader = new FakeMetricsReader();
    recorder = new EventRecorder(applier, 'test-controller');
    controller = new AlertRuleController({
      name: 'alertrule',
      applier,
      metricsReader,
      recorder,
      evalIntervalMs: 10_000,
    });
  });

  test('reconcile evaluates rule and fires alert when threshold breached', async () => {
    const alertRule: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      metadata: {
        name: 'high-cpu',
        namespace: 'default',
        uid: 'rule-123',
      },
      spec: {
        metric: 'cpu_usage',
        operator: '>',
        threshold: 80,
        duration: '0s',
      },
    };
    applier.seed(alertRule);
    metricsReader.setValue('cpu_usage', 95);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'high-cpu',
    });

    expect(outcome.reason).toContain('Firing');
    const statusUpdates = applier.applied.filter(
      (o: K8sObject) => o.kind === 'AlertRule' && (o as { status?: unknown }).status
    );
    expect(statusUpdates.length).toBeGreaterThan(0);
    expect((statusUpdates[0] as { status: { state: string } }).status.state).toBe('Firing');

    const events = applier.applied.filter((o: K8sObject) => o.kind === 'Event');
    expect(events.length).toBeGreaterThan(0);
    expect((events[0] as { spec: { reason: string } }).spec.reason).toBe('AlertFiring');
  });

  test('reconcile stays Inactive when threshold not breached', async () => {
    const alertRule: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      metadata: {
        name: 'low-memory',
        namespace: 'default',
      },
      spec: {
        metric: 'memory_usage',
        operator: '>',
        threshold: 80,
        duration: '0s',
      },
      status: {
        state: 'Inactive',
      },
    };
    applier.seed(alertRule);
    metricsReader.setValue('memory_usage', 50);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'low-memory',
    });

    expect(outcome.reason).toContain('Inactive');
    expect(outcome.requeueAfterMs).toBe(10_000);
  });

  test('reconcile transitions to Pending when duration specified', async () => {
    const alertRule: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      metadata: {
        name: 'sustained-high-cpu',
        namespace: 'default',
      },
      spec: {
        metric: 'cpu_usage',
        operator: '>=',
        threshold: 90,
        duration: '5m',
      },
      status: {
        state: 'Inactive',
      },
    };
    applier.seed(alertRule);
    metricsReader.setValue('cpu_usage', 95);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'sustained-high-cpu',
    });

    expect(outcome.reason).toContain('Pending');
    const statusUpdates = applier.applied.filter(
      (o: K8sObject) => o.kind === 'AlertRule' && (o as { status?: unknown }).status
    );
    expect((statusUpdates[0] as { status: { state: string } }).status.state).toBe('Pending');
  });

  test('reconcile resolves Firing alert when condition clears', async () => {
    const alertRule: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      metadata: {
        name: 'error-rate',
        namespace: 'default',
        uid: 'rule-456',
      },
      spec: {
        metric: 'error_rate',
        operator: '>',
        threshold: 5,
        duration: '0s',
      },
      status: {
        state: 'Firing',
      },
    };
    applier.seed(alertRule);
    metricsReader.setValue('error_rate', 2);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'error-rate',
    });

    expect(outcome.reason).toContain('Inactive');
    const events = applier.applied.filter((o: K8sObject) => o.kind === 'Event');
    const resolvedEvent = events.find(
      (e) => (e as { spec: { reason: string } }).spec.reason === 'AlertResolved'
    );
    expect(resolvedEvent).toBeDefined();
  });

  test('reconcile returns not-found outcome when AlertRule deleted', async () => {
    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'missing-rule',
    });

    expect(outcome.reason).toContain('not found');
  });

  test('reconcile handles missing metric values by requeuing', async () => {
    const alertRule: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      metadata: {
        name: 'unknown-metric',
        namespace: 'default',
      },
      spec: {
        metric: 'nonexistent_metric',
        operator: '>',
        threshold: 10,
      },
    };
    applier.seed(alertRule);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'unknown-metric',
    });

    expect(outcome.reason).toContain('not available');
    expect(outcome.requeueAfterMs).toBe(10_000);
  });

  test('reconcile handles invalid spec by setting Unknown state', async () => {
    const alertRule: K8sObject = {
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      metadata: {
        name: 'invalid-rule',
        namespace: 'default',
      },
      spec: {
        // Missing required fields
      },
    };
    applier.seed(alertRule);

    const outcome = await controller.reconcile({
      apiVersion: 'distributed-core.dev/v1alpha1',
      kind: 'AlertRule',
      namespace: 'default',
      name: 'invalid-rule',
    });

    expect(outcome.reason).toContain('invalid spec');
    const statusUpdates = applier.applied.filter(
      (o: K8sObject) => o.kind === 'AlertRule' && (o as { status?: unknown }).status
    );
    expect((statusUpdates[0] as { status: { state: string } }).status.state).toBe('Unknown');
  });
});
