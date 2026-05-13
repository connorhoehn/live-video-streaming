import { describe, test, expect, beforeEach, afterEach, jest } from '@jest/globals';
import { EventRecorder } from '../EventRecorder';
import { InMemoryObjectApplier } from './testHelpers';
import type { K8sObject } from '../../workload/types';

describe('EventRecorder', () => {
  let applier: InMemoryObjectApplier;
  let recorder: EventRecorder;

  beforeEach(() => {
    applier = new InMemoryObjectApplier();
    recorder = new EventRecorder(applier, 'test-controller');
    jest.useFakeTimers();
  });

  afterEach(() => {
    jest.useRealTimers();
  });

  test('record creates an Event object with correct fields', async () => {
    await recorder.record(
      { namespace: 'default', name: 'my-workload', uid: 'abc-123' },
      'Workload',
      'distributed-core.dev/v1alpha1',
      'Normal',
      'ReconcileSuccess',
      'reconciliation completed successfully',
    );

    const events = applier.applied.filter((o: K8sObject) => o.kind === 'Event');
    expect(events).toHaveLength(1);
    expect(events[0]).toMatchObject({
      apiVersion: 'v1',
      kind: 'Event',
      metadata: {
        namespace: 'default',
      },
      spec: {
        type: 'Normal',
        reason: 'ReconcileSuccess',
        message: 'reconciliation completed successfully',
        involvedObject: {
          apiVersion: 'distributed-core.dev/v1alpha1',
          kind: 'Workload',
          name: 'my-workload',
          namespace: 'default',
          uid: 'abc-123',
        },
        source: {
          component: 'test-controller',
        },
        reportingComponent: 'test-controller',
      },
    });
  });

  test('deduplicates events with same namespace/name/reason within 60s window', async () => {
    const obj = { namespace: 'default', name: 'pod-1' };

    await recorder.record(obj, 'Pod', 'v1', 'Warning', 'ImagePullError', 'image not found');
    expect(applier.applied.filter((o: K8sObject) => o.kind === 'Event')).toHaveLength(1);

    // Second identical event within window → deduplicated
    jest.advanceTimersByTime(30_000); // 30s later
    await recorder.record(obj, 'Pod', 'v1', 'Warning', 'ImagePullError', 'image not found');
    expect(applier.applied.filter((o: K8sObject) => o.kind === 'Event')).toHaveLength(1);

    // After 60s window → new event emitted
    jest.advanceTimersByTime(31_000); // total 61s
    await recorder.record(obj, 'Pod', 'v1', 'Warning', 'ImagePullError', 'image not found');
    expect(applier.applied.filter((o: K8sObject) => o.kind === 'Event')).toHaveLength(2);
  });

  test('different reasons for same object create separate events', async () => {
    const obj = { namespace: 'default', name: 'workload-1' };

    await recorder.record(obj, 'Workload', 'v1alpha1', 'Normal', 'Created', 'created deployment');
    await recorder.record(obj, 'Workload', 'v1alpha1', 'Normal', 'Scaled', 'scaled to 3 replicas');

    const events = applier.applied.filter((o: K8sObject) => o.kind === 'Event');
    expect(events).toHaveLength(2);
    expect(events[0].spec.reason).toBe('Created');
    expect(events[1].spec.reason).toBe('Scaled');
  });

  test('Warning type events are recorded', async () => {
    await recorder.record(
      { namespace: 'default', name: 'bad-pod' },
      'Pod',
      'v1',
      'Warning',
      'Failed',
      'container exited with code 137',
    );

    const events = applier.applied.filter((o: K8sObject) => o.kind === 'Event');
    expect(events).toHaveLength(1);
    expect(events[0].spec.type).toBe('Warning');
    expect(events[0].spec.reason).toBe('Failed');
  });

  test('event name includes reason and timestamp', async () => {
    const now = Date.now();
    jest.setSystemTime(now);

    await recorder.record(
      { namespace: 'default', name: 'my-resource' },
      'Resource',
      'v1',
      'Normal',
      'TestReason',
      'test',
    );

    const events = applier.applied.filter((o: K8sObject) => o.kind === 'Event');
    expect(events[0].metadata.name).toBe(`my-resource.testreason.${now}`);
  });

  test('missing uid defaults to empty string', async () => {
    await recorder.record(
      { namespace: 'default', name: 'no-uid-resource' },
      'Resource',
      'v1',
      'Normal',
      'Created',
      'resource created',
    );

    const events = applier.applied.filter((o: K8sObject) => o.kind === 'Event');
    expect(events).toHaveLength(1);
    expect(events[0].spec.involvedObject.uid).toBe('');
  });
});
