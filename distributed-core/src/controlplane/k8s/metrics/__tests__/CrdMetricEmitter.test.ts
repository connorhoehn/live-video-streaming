import { MetricsRegistry } from '../../../../monitoring/metrics/MetricsRegistry';
import { CrdMetricEmitter } from '../CrdMetricEmitter';

function makeEmitter() {
  const registry = new MetricsRegistry('test-node');
  const emitter = new CrdMetricEmitter(registry);
  return { registry, emitter };
}

describe('CrdMetricEmitter — Workload', () => {
  test('Running phase sets Running=1 and all others=0', () => {
    const { emitter, registry } = makeEmitter();
    emitter.onWorkload({ name: 'svc', namespace: 'ns', phase: 'Running' });

    const snap = registry.getSnapshot().metrics;
    const running = snap.find(m => m.name === 'dc_workload_status' && m.labels?.phase === 'Running');
    const pending = snap.find(m => m.name === 'dc_workload_status' && m.labels?.phase === 'Pending');

    expect(running?.value).toBe(1);
    expect(pending?.value).toBe(0);
  });

  test('phase transition updates gauge correctly', () => {
    const { emitter, registry } = makeEmitter();
    emitter.onWorkload({ name: 'svc', namespace: 'ns', phase: 'Pending' });
    emitter.onWorkload({ name: 'svc', namespace: 'ns', phase: 'Running' });

    const snap = registry.getSnapshot().metrics;
    const pending = snap.find(m => m.name === 'dc_workload_status' && m.labels?.phase === 'Pending');
    const running = snap.find(m => m.name === 'dc_workload_status' && m.labels?.phase === 'Running');

    expect(pending?.value).toBe(0);
    expect(running?.value).toBe(1);
  });

  test('clearWorkload sets all phases to 0', () => {
    const { emitter, registry } = makeEmitter();
    emitter.onWorkload({ name: 'svc', namespace: 'ns', phase: 'Running' });
    emitter.clearWorkload('svc', 'ns');

    const snap = registry.getSnapshot().metrics;
    const all = snap.filter(m => m.name === 'dc_workload_status' && m.labels?.name === 'svc');
    expect(all.every(m => m.value === 0)).toBe(true);
  });

  test('emits all 5 phase labels on first onWorkload call', () => {
    const { emitter, registry } = makeEmitter();
    emitter.onWorkload({ name: 'svc', namespace: 'ns', phase: 'Degraded' });

    const snap = registry.getSnapshot().metrics;
    const phases = snap
      .filter(m => m.name === 'dc_workload_status' && m.labels?.name === 'svc')
      .map(m => m.labels?.phase);

    expect(phases).toHaveLength(5);
    expect(phases).toContain('Pending');
    expect(phases).toContain('Running');
    expect(phases).toContain('Degraded');
    expect(phases).toContain('Failed');
    expect(phases).toContain('Terminating');
  });
});

describe('CrdMetricEmitter — ResourceClaim', () => {
  test('Bound phase sets Bound=1, others=0', () => {
    const { emitter, registry } = makeEmitter();
    emitter.onResourceClaim({ name: 'redis', namespace: 'ns', phase: 'Bound' });

    const snap = registry.getSnapshot().metrics;
    const bound = snap.find(m => m.name === 'dc_resourceclaim_phase' && m.labels?.phase === 'Bound');
    const lost = snap.find(m => m.name === 'dc_resourceclaim_phase' && m.labels?.phase === 'Lost');

    expect(bound?.value).toBe(1);
    expect(lost?.value).toBe(0);
  });

  test('clearResourceClaim zeroes all phases', () => {
    const { emitter, registry } = makeEmitter();
    emitter.onResourceClaim({ name: 'redis', namespace: 'ns', phase: 'Bound' });
    emitter.clearResourceClaim('redis', 'ns');

    const snap = registry.getSnapshot().metrics;
    const all = snap.filter(m => m.name === 'dc_resourceclaim_phase' && m.labels?.name === 'redis');
    expect(all.every(m => m.value === 0)).toBe(true);
  });
});

describe('CrdMetricEmitter — AlertRule', () => {
  test('active=true sets gauge to 1', () => {
    const { emitter, registry } = makeEmitter();
    emitter.onAlertRule({ name: 'high-latency', namespace: 'ns', severity: 'warning', active: true });

    const snap = registry.getSnapshot().metrics;
    const gauge = snap.find(m => m.name === 'dc_alertrule_active' && m.labels?.name === 'high-latency');
    expect(gauge?.value).toBe(1);
  });

  test('active=false sets gauge to 0', () => {
    const { emitter, registry } = makeEmitter();
    emitter.onAlertRule({ name: 'high-latency', namespace: 'ns', severity: 'warning', active: false });

    const snap = registry.getSnapshot().metrics;
    const gauge = snap.find(m => m.name === 'dc_alertrule_active' && m.labels?.name === 'high-latency');
    expect(gauge?.value).toBe(0);
  });
});

describe('CrdMetricEmitter — RunbookExecution', () => {
  test('each onRunbookExecution increments counter', () => {
    const { emitter, registry } = makeEmitter();
    emitter.onRunbookExecution({ runbook: 'scale-up', namespace: 'ns', result: 'Succeeded' });
    emitter.onRunbookExecution({ runbook: 'scale-up', namespace: 'ns', result: 'Succeeded' });

    const snap = registry.getSnapshot().metrics;
    const ctr = snap.find(m => m.name === 'dc_runbook_execution_total' && m.labels?.result === 'Succeeded');
    expect(ctr?.value).toBe(2);
  });

  test('different result labels are tracked independently', () => {
    const { emitter, registry } = makeEmitter();
    emitter.onRunbookExecution({ runbook: 'scale-up', namespace: 'ns', result: 'Succeeded' });
    emitter.onRunbookExecution({ runbook: 'scale-up', namespace: 'ns', result: 'Failed' });

    const snap = registry.getSnapshot().metrics;
    const succeeded = snap.find(m => m.name === 'dc_runbook_execution_total' && m.labels?.result === 'Succeeded');
    const failed = snap.find(m => m.name === 'dc_runbook_execution_total' && m.labels?.result === 'Failed');

    expect(succeeded?.value).toBe(1);
    expect(failed?.value).toBe(1);
  });
});
