// Controller — base class for distributed-core K8s controllers.
//
// Implements the reconcile loop pattern from controller-runtime:
//   1. Watch events enqueue namespace/name keys via enqueue().
//   2. The run loop drains the workqueue and calls reconcile(req).
//   3. reconcile() returns { requeue, requeueAfterMs } to signal retry behaviour.
//   4. Failed reconciles are re-queued with exponential backoff via Workqueue.fail().
//
// Subclass and implement reconcile():
//
//   class MyController extends Controller {
//     async reconcile(req: ReconcileRequest): Promise<ReconcileOutcome> {
//       const obj = await this.applier.get(req.apiVersion, req.kind, req.namespace, req.name);
//       if (!obj) return { reason: 'not found — deleted' };
//       // ... do work ...
//       return { reason: 'ok' };
//     }
//   }
//   const ctrl = new MyController({ name: 'my-controller', applier });
//   ctrl.start();
//   ctrl.enqueue('default', 'my-object');

import { Workqueue } from './Workqueue';
import type { ObjectApplier } from '../workload/types';
import type { MetricsRegistry } from '../../../monitoring/metrics/MetricsRegistry';

export interface ReconcileRequest {
  namespace: string;
  name: string;
  apiVersion: string;
  kind: string;
}

export interface ReconcileOutcome {
  /** If set and true, re-enqueue immediately. */
  requeue?: boolean;
  /** If set, re-enqueue after this many ms. */
  requeueAfterMs?: number;
  /** Human-readable outcome for logging. */
  reason: string;
}

export interface ControllerOptions {
  name: string;
  applier: ObjectApplier;
  /** API version of the watched resource. */
  apiVersion: string;
  /** Kind of the watched resource. */
  kind: string;
  /** How many reconcile workers run in parallel. Default: 1. */
  workers?: number;
  /**
   * Optional MetricsRegistry. When provided, emits:
   *   dcore_reconcile_total{controller, result}
   *   dcore_reconcile_duration_seconds{controller}
   *   dcore_workqueue_depth{controller}  (gauge, sampled on each reconcile)
   */
  metrics?: MetricsRegistry;
}

export interface ControllerMetrics {
  reconcileTotal: number;
  reconcileErrors: number;
  queueDepth: number;
  /** Duration samples (seconds) captured since last metrics() call. Drained on read. */
  durationSamples: number[];
}

export abstract class Controller {
  readonly name: string;
  protected readonly applier: ObjectApplier;
  protected readonly apiVersion: string;
  protected readonly kind: string;

  private readonly queue: Workqueue;
  private readonly workers: number;
  private readonly prom: MetricsRegistry | null;
  private running = false;
  private _reconcileTotal = 0;
  private _reconcileErrors = 0;
  private _durationSamples: number[] = [];

  constructor(opts: ControllerOptions) {
    this.name = opts.name;
    this.applier = opts.applier;
    this.apiVersion = opts.apiVersion;
    this.kind = opts.kind;
    this.workers = opts.workers ?? 1;
    this.prom = opts.metrics ?? null;
    this.queue = new Workqueue({ name: opts.name });
  }

  // Implement in subclass — perform the reconcile for one object.
  abstract reconcile(req: ReconcileRequest): Promise<ReconcileOutcome>;

  // Enqueue a namespace/name pair for reconciliation.
  enqueue(namespace: string, name: string): void {
    this.queue.add(`${namespace}/${name}`);
  }

  // Enqueue after a delay (for requeue-after semantics).
  enqueueAfter(namespace: string, name: string, delayMs: number): void {
    this.queue.addAfter(`${namespace}/${name}`, delayMs);
  }

  // Start the worker loop(s). Safe to call once.
  start(): void {
    if (this.running) return;
    this.running = true;
    for (let i = 0; i < this.workers; i++) {
      void this.runWorker();
    }
  }

  // Stop accepting new work and drain pending timers.
  stop(): void {
    this.running = false;
    this.queue.shutdown();
  }

  // Snapshot of runtime metrics — consumed by the /metrics endpoint.
  // durationSamples is drained on each call so the caller observes only new data.
  metrics(): ControllerMetrics {
    const durationSamples = this._durationSamples.splice(0);
    return {
      reconcileTotal: this._reconcileTotal,
      reconcileErrors: this._reconcileErrors,
      queueDepth: this.queue.length,
      durationSamples,
    };
  }

  private async runWorker(): Promise<void> {
    while (this.running) {
      const key = await this.queue.get();
      if (!this.running) break;
      const [namespace = '', name = ''] = key.split('/');
      const req: ReconcileRequest = { namespace, name, apiVersion: this.apiVersion, kind: this.kind };

      this._reconcileTotal++;
      this.prom?.gauge('dcore_workqueue_depth', { controller: this.name },
        'Current number of items waiting in the controller workqueue').set(this.queue.length);
      const t0 = Date.now();
      try {
        const outcome = await this.reconcile(req);
        const durationSec = (Date.now() - t0) / 1000;
        this._durationSamples.push(durationSec);
        this.queue.done(key);

        this.prom?.counter('dcore_reconcile_total', { controller: this.name, result: 'ok' },
          'Total reconcile attempts by controller and result').inc();
        this.prom?.histogram('dcore_reconcile_duration_seconds', { controller: this.name }, 1000,
          'Reconcile handler duration in seconds').observe(durationSec);

        if (outcome.requeueAfterMs && outcome.requeueAfterMs > 0) {
          this.queue.addAfter(key, outcome.requeueAfterMs);
        } else if (outcome.requeue) {
          this.queue.add(key);
        }
      } catch {
        const durationSec = (Date.now() - t0) / 1000;
        this._durationSamples.push(durationSec);
        this._reconcileErrors++;
        this.queue.fail(key);

        this.prom?.counter('dcore_reconcile_total', { controller: this.name, result: 'error' },
          'Total reconcile attempts by controller and result').inc();
        this.prom?.histogram('dcore_reconcile_duration_seconds', { controller: this.name }, 1000,
          'Reconcile handler duration in seconds').observe(durationSec);
      }
    }
  }
}
