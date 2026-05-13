import { MetricsRegistry } from '../../../src/monitoring/metrics/MetricsRegistry';
import { formatPrometheus } from '../../../src/monitoring/metrics/PrometheusExporter';

describe('DC-2.4 — metric description / Prometheus HELP', () => {
  it('counter() accepts an optional description and surfaces it on the snapshot', () => {
    const registry = new MetricsRegistry('node-A');
    registry.counter('req.count', { route: '/x' }, 'Total requests received').inc();

    const snap = registry.getSnapshot();
    expect(snap.metrics).toHaveLength(1);
    expect(snap.metrics[0].help).toBe('Total requests received');
  });

  it('gauge() and histogram() accept descriptions too', () => {
    const registry = new MetricsRegistry('node-A');
    registry.gauge('connections', {}, 'Currently open connections').set(5);
    registry.histogram('latency.ms', {}, undefined, 'End-to-end latency in ms').observe(10);

    const snap = registry.getSnapshot();
    const byName = new Map(snap.metrics.map((m) => [m.name, m]));
    expect(byName.get('connections')?.help).toBe('Currently open connections');
    expect(byName.get('latency.ms')?.help).toBe('End-to-end latency in ms');
  });

  it('omits help when no description is provided (no `# HELP foo undefined`)', () => {
    const registry = new MetricsRegistry('node-A');
    registry.counter('req.count').inc();

    const out = formatPrometheus(registry.getSnapshot());
    expect(out).not.toContain('undefined');
    expect(out).not.toContain('# HELP req_count');
    expect(out).toContain('# TYPE req_count counter');
  });

  it('emits `# HELP` from the registered description when present', () => {
    const registry = new MetricsRegistry('node-A');
    registry.counter('req.count', {}, 'Total HTTP requests').inc();

    const out = formatPrometheus(registry.getSnapshot());
    expect(out).toContain('# HELP req_count Total HTTP requests');
  });

  it('opts.helpText overrides the registered description', () => {
    const registry = new MetricsRegistry('node-A');
    registry.counter('req.count', {}, 'Original description').inc();

    const out = formatPrometheus(registry.getSnapshot(), {
      helpText: { 'req.count': 'Override from opts' },
    });
    expect(out).toContain('# HELP req_count Override from opts');
    expect(out).not.toContain('Original description');
  });

  it('back-fills the description on subsequent counter() calls', () => {
    const registry = new MetricsRegistry('node-A');
    registry.counter('req.count').inc();
    registry.counter('req.count', undefined, 'Late-bound description').inc();

    const snap = registry.getSnapshot();
    expect(snap.metrics[0].help).toBe('Late-bound description');
  });

  it('does not overwrite an existing description with a later call', () => {
    const registry = new MetricsRegistry('node-A');
    registry.counter('req.count', undefined, 'First description').inc();
    registry.counter('req.count', undefined, 'Second description').inc();

    const snap = registry.getSnapshot();
    expect(snap.metrics[0].help).toBe('First description');
  });
});
