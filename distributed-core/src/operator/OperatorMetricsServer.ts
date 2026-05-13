import { MetricsRegistry, Counter, Gauge, Histogram } from '../monitoring/metrics/MetricsRegistry';
import { PrometheusHttpExporter } from '../monitoring/metrics/PrometheusExporter';
import type { ControllerMetrics } from '../controlplane/k8s/operator/Controller';

export interface OperatorMetricsServerOptions {
  /** TCP port. Matches controller-runtime default and Tiltfile PORTS['operator-metrics']. */
  port?: number;
  /** Bind address. Default: '0.0.0.0'. */
  host?: string;
}

export interface ControllerMetricSource {
  name: string;
  metrics(): ControllerMetrics;
}

interface ControllerHandles {
  reconcileTotal: Counter;
  reconcileErrors: Counter;
  queueDepth: Gauge;
  reconcileDuration: Histogram;
  lastTotal: number;
  lastErrors: number;
}

/**
 * Metrics server for the distributed-core operator.
 *
 * Mirrors the controller-runtime metrics.Server pattern: a dedicated HTTP
 * listener on port 8081 serving /metrics in Prometheus text format.
 *
 * The server owns its MetricsRegistry so reconcilers can register their own
 * gauges and counters against it via getRegistry().
 *
 * Usage:
 *   const ms = new OperatorMetricsServer({ port: 8081 });
 *   await ms.start();
 *   ms.registerController(myController);
 *   // ... on shutdown:
 *   await ms.stop();
 */
export class OperatorMetricsServer {
  private readonly registry: MetricsRegistry;
  private readonly exporter: PrometheusHttpExporter;
  private readonly controllers: ControllerMetricSource[] = [];
  private readonly controllerHandles = new Map<string, ControllerHandles>();
  private scrapeInterval: ReturnType<typeof setInterval> | null = null;

  constructor(options: OperatorMetricsServerOptions = {}) {
    this.registry = new MetricsRegistry('dcore-operator', { namespace: 'dcore' });
    this.exporter = new PrometheusHttpExporter(this.registry, {
      port: options.port ?? 8081,
      host: options.host ?? '0.0.0.0',
      path: '/metrics',
    });
    this.registry.gauge('leader_status', {}, 'Whether this operator instance is the current leader (1=leader)').set(0);
  }

  /** Register a controller whose metrics will be scraped on each /metrics request. */
  registerController(source: ControllerMetricSource): void {
    this.controllers.push(source);
  }

  /** Set leader status (1 = leader, 0 = follower). */
  setLeader(isLeader: boolean): void {
    this.registry.gauge('leader_status', {}).set(isLeader ? 1 : 0);
  }

  /** Start the HTTP listener. Safe to call once. */
  async start(): Promise<void> {
    this.scrapeInterval = setInterval(() => this.scrapeControllers(), 5_000);
    await this.exporter.start();
  }

  /** Stop the HTTP listener gracefully. */
  async stop(): Promise<void> {
    if (this.scrapeInterval) {
      clearInterval(this.scrapeInterval);
      this.scrapeInterval = null;
    }
    await this.exporter.stop();
  }

  /** The actual bound port (populated after start()). */
  get port(): number {
    return this.exporter.port;
  }

  /** Access the underlying registry to register reconciler metrics. */
  getRegistry(): MetricsRegistry {
    return this.registry;
  }

  private getHandles(name: string): ControllerHandles {
    const existing = this.controllerHandles.get(name);
    if (existing) return existing;
    const labels = { controller: name };
    const handles: ControllerHandles = {
      reconcileTotal: this.registry.counter(
        'reconcile_total', labels,
        'Total reconcile attempts per controller',
      ),
      reconcileErrors: this.registry.counter(
        'reconcile_errors_total', labels,
        'Total failed reconciles per controller',
      ),
      queueDepth: this.registry.gauge(
        'workqueue_depth', labels,
        'Current workqueue depth per controller',
      ),
      reconcileDuration: this.registry.histogram(
        'reconcile_duration_seconds', labels, 1000,
        'Reconcile loop duration in seconds per controller',
      ),
      lastTotal: 0,
      lastErrors: 0,
    };
    this.controllerHandles.set(name, handles);
    return handles;
  }

  private scrapeControllers(): void {
    for (const src of this.controllers) {
      const m = src.metrics();
      const h = this.getHandles(src.name);

      const deltaTotal = m.reconcileTotal - h.lastTotal;
      const deltaErrors = m.reconcileErrors - h.lastErrors;
      if (deltaTotal > 0) h.reconcileTotal.inc(deltaTotal);
      if (deltaErrors > 0) h.reconcileErrors.inc(deltaErrors);
      h.lastTotal = m.reconcileTotal;
      h.lastErrors = m.reconcileErrors;

      h.queueDepth.set(m.queueDepth);

      for (const d of m.durationSamples) {
        h.reconcileDuration.observe(d);
      }
    }
  }
}
