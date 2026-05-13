/**
 * Unit tests for EventRecorder types, LogEventRecorder, and KubeEventRecorder.
 *
 * KubeEventRecorder is testable with a minimal `coreV1Api` mock — no real
 * K8s client needed.
 */

import {
  LogEventRecorder,
  KubeEventRecorder,
  EventReason,
  type ObjectRef,
} from '../../../src/operator/EventRecorder';

const subject: ObjectRef = {
  apiVersion: 'distributed-core.dev/v1alpha1',
  kind: 'Workload',
  name: 'my-workload',
  namespace: 'distributed-core',
};

describe('LogEventRecorder', () => {
  let stderrWrites: string[];

  beforeEach(() => {
    stderrWrites = [];
    jest
      .spyOn(process.stderr, 'write')
      .mockImplementation((chunk: unknown) => {
        stderrWrites.push(String(chunk));
        return true;
      });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('event() writes a formatted line to stderr', () => {
    const recorder = new LogEventRecorder('TestController');
    recorder.event(subject, 'Normal', 'ReconcileSuccess', 'all good');

    expect(stderrWrites).toHaveLength(1);
    const line = stderrWrites[0];
    expect(line).toContain('[event]');
    expect(line).toContain('Normal');
    expect(line).toContain('Workload/my-workload');
    expect(line).toContain('TestController');
    expect(line).toContain('ReconcileSuccess');
    expect(line).toContain('all good');
  });

  it('event() includes Warning type in output', () => {
    const recorder = new LogEventRecorder('TestController');
    recorder.event(subject, 'Warning', 'ReconcileError', 'something failed');
    expect(stderrWrites[0]).toContain('Warning');
    expect(stderrWrites[0]).toContain('something failed');
  });

  it('eventf() substitutes %s placeholders', () => {
    const recorder = new LogEventRecorder('TestController');
    recorder.eventf(subject, 'Normal', 'ScalingActionTriggered', 'scaled to %s replicas for %s', 3, 'prod');

    expect(stderrWrites).toHaveLength(1);
    expect(stderrWrites[0]).toContain('scaled to 3 replicas for prod');
  });

  it('eventf() with no %s args passes message through unchanged', () => {
    const recorder = new LogEventRecorder('TestController');
    recorder.eventf(subject, 'Normal', 'ReconcileSuccess', 'plain message');
    expect(stderrWrites[0]).toContain('plain message');
  });
});

describe('KubeEventRecorder', () => {
  let coreV1Api: { createNamespacedEvent: jest.Mock };
  let recorder: KubeEventRecorder;
  let stderrWrites: string[];

  beforeEach(() => {
    stderrWrites = [];
    jest.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    coreV1Api = { createNamespacedEvent: jest.fn().mockResolvedValue(undefined) };
    recorder = new KubeEventRecorder({ coreV1Api, namespace: 'default', source: 'MyController' });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('event() calls createNamespacedEvent with correct namespace and body', async () => {
    recorder.event(subject, 'Normal', 'ReconcileSuccess', 'all good');
    // Fire-and-forget — let the microtask queue settle
    await Promise.resolve();

    expect(coreV1Api.createNamespacedEvent).toHaveBeenCalledWith(
      'default',
      expect.objectContaining({
        kind: 'Event',
        reason: 'ReconcileSuccess',
        message: 'all good',
        type: 'Normal',
        reportingComponent: 'MyController',
      }),
    );
  });

  it('event() uses count as hex suffix in event name', async () => {
    recorder.event(subject, 'Normal', 'Reason1', 'first');
    await Promise.resolve();
    const [[, body]] = coreV1Api.createNamespacedEvent.mock.calls;
    // count=1 → hex '1'
    expect(body.metadata.name).toMatch(/\.1$/);
  });

  it('event() silently swallows API errors (writes to stderr)', async () => {
    coreV1Api.createNamespacedEvent.mockRejectedValueOnce(new Error('api down'));
    recorder.event(subject, 'Warning', 'Fail', 'oops');
    await new Promise(r => setImmediate(r));
    expect(stderrWrites.some(s => s.includes('failed to record event'))).toBe(true);
  });

  it('eventf() substitutes %s placeholders before forwarding', async () => {
    recorder.eventf(subject, 'Normal', 'Scaling', 'scaled %s to %s', 'deploy', '3');
    await Promise.resolve();
    const [[, body]] = coreV1Api.createNamespacedEvent.mock.calls;
    expect(body.message).toBe('scaled deploy to 3');
  });
});

describe('KubeEventRecorder — uncovered branches', () => {
  let coreV1Api: { createNamespacedEvent: jest.Mock };
  let stderrWrites: string[];

  beforeEach(() => {
    stderrWrites = [];
    jest.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      stderrWrites.push(String(chunk));
      return true;
    });
    coreV1Api = { createNamespacedEvent: jest.fn().mockResolvedValue(undefined) };
  });

  afterEach(() => {
    jest.restoreAllMocks();
    delete process.env.POD_NAME;
  });

  it('uses process.env.POD_NAME when set as reportingInstance', async () => {
    process.env.POD_NAME = 'my-pod-abc123';
    const recorder = new KubeEventRecorder({ coreV1Api, namespace: 'default', source: 'Ctrl' });
    recorder.event(subject, 'Normal', 'R', 'msg');
    await Promise.resolve();
    const [[, body]] = coreV1Api.createNamespacedEvent.mock.calls;
    expect(body.reportingInstance).toBe('my-pod-abc123');
  });

  it('event() error catch: non-Error rejection uses String(err) in stderr message', async () => {
    coreV1Api.createNamespacedEvent.mockRejectedValueOnce('raw string error');
    const recorder = new KubeEventRecorder({ coreV1Api, namespace: 'default', source: 'Ctrl' });
    recorder.event(subject, 'Warning', 'R', 'msg');
    await new Promise(r => setImmediate(r));
    expect(stderrWrites.some(s => s.includes('raw string error'))).toBe(true);
  });

  it('eventf() falls back to empty string when more %s than args', async () => {
    const recorder = new KubeEventRecorder({ coreV1Api, namespace: 'default', source: 'Ctrl' });
    recorder.eventf(subject, 'Normal', 'R', 'a=%s b=%s', 'only-one-arg');
    await Promise.resolve();
    const [[, body]] = coreV1Api.createNamespacedEvent.mock.calls;
    expect(body.message).toBe('a=only-one-arg b=');
  });
});

describe('LogEventRecorder — uncovered branches', () => {
  let stderrWrites: string[];

  beforeEach(() => {
    stderrWrites = [];
    jest.spyOn(process.stderr, 'write').mockImplementation((chunk: unknown) => {
      stderrWrites.push(String(chunk));
      return true;
    });
  });

  afterEach(() => {
    jest.restoreAllMocks();
  });

  it('eventf() falls back to empty string when more %s than args', () => {
    const recorder = new LogEventRecorder('Ctrl');
    recorder.eventf(subject, 'Normal', 'R', 'x=%s y=%s', 'hello');
    expect(stderrWrites[0]).toContain('x=hello y=');
  });
});

describe('EventReason constants', () => {
  it('ReconcileError is the expected string', () => {
    expect(EventReason.ReconcileError).toBe('ReconcileError');
  });

  it('ScalingActionTriggered is the expected string', () => {
    expect(EventReason.ScalingActionTriggered).toBe('ScalingActionTriggered');
  });

  it('all constants are non-empty strings', () => {
    for (const value of Object.values(EventReason)) {
      expect(typeof value).toBe('string');
      expect(value.length).toBeGreaterThan(0);
    }
  });
});
