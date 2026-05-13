// src/controlplane/k8s/operator/AnomalyRuleController.ts
//
// Watches AnomalyRule CRs (hub#1347); evaluates each rule against a rolling
// metric window using one of three statistical algorithms:
//
//   zscore — abs((latest - mean) / stddev) > minZScore
//   ewma   — abs((latest - ewma) / ewma) > ewmaDeviationRatio (default 0.2)
//   iqr    — latest < Q1 - k*IQR  or  latest > Q3 + k*IQR
//
// States: Inactive → Detecting (series accumulating) → AnomalyDetected → Inactive
//
// Emits reason='AnomalyDetected' Warning Event when an anomaly is first detected.
// Emits reason='AnomalyResolved' Normal Event when the condition clears.

import { Controller, type ReconcileOutcome, type ReconcileRequest } from '../operator/Controller';
import type { ControllerOptions } from '../operator/Controller';
import type { ObjectApplier } from '../workload/types';
import { EventRecorder } from '../operator/EventRecorder';

const ANOMALY_RULE_API = 'distributed-core.dev/v1alpha1';
const DEFAULT_EVAL_INTERVAL_MS = 30_000;
const MIN_WINDOW_POINTS = 5;

// ── MetricsSeries interface ───────────────────────────────────────────────────

/**
 * Injectable metrics data source. Production implementation wraps a
 * Prometheus range-query HTTP call; the test double is an in-memory map.
 */
export interface MetricsSeries {
  /** Recent observations for the metric within the given window (e.g. '10m', '1h'). */
  getSeries(metric: string, window: string): number[];
  /** Latest scalar value for the metric, or undefined if not available. */
  getValue(metric: string): number | undefined;
}

// ── Detection algorithms ──────────────────────────────────────────────────────

function mean(xs: number[]): number {
  return xs.reduce((s, x) => s + x, 0) / xs.length;
}

function stddev(xs: number[], mu: number): number {
  const variance = xs.reduce((s, x) => s + (x - mu) ** 2, 0) / xs.length;
  return Math.sqrt(variance);
}

function ewma(xs: number[], alpha = 0.3): number {
  let v = xs[0] ?? 0;
  for (let i = 1; i < xs.length; i++) v = alpha * xs[i]! + (1 - alpha) * v;
  return v;
}

function percentile(sorted: number[], p: number): number {
  if (sorted.length === 0) return 0;
  const idx = Math.max(0, Math.min(sorted.length - 1, Math.ceil((p / 100) * sorted.length) - 1));
  return sorted[idx]!;
}

type AnomalyResult =
  | { anomaly: false }
  | { anomaly: true; score: number; description: string };

function detectZscore(series: number[], latest: number, minZ: number): AnomalyResult {
  const mu = mean(series);
  const sd = stddev(series, mu);
  if (sd === 0) return { anomaly: false };
  const z = Math.abs((latest - mu) / sd);
  if (z > minZ) {
    return { anomaly: true, score: z, description: `z-score=${z.toFixed(2)} > threshold=${minZ}` };
  }
  return { anomaly: false };
}

function detectEwma(series: number[], latest: number): AnomalyResult {
  const e = ewma(series);
  if (e === 0) return { anomaly: false };
  const deviation = Math.abs((latest - e) / e);
  if (deviation > 0.2) {
    return { anomaly: true, score: deviation, description: `ewma deviation=${(deviation * 100).toFixed(1)}% > 20%` };
  }
  return { anomaly: false };
}

function detectIqr(series: number[], latest: number, k: number): AnomalyResult {
  const sorted = [...series].sort((a, b) => a - b);
  const q1 = percentile(sorted, 25);
  const q3 = percentile(sorted, 75);
  const iqr = q3 - q1;
  const lower = q1 - k * iqr;
  const upper = q3 + k * iqr;
  if (latest < lower || latest > upper) {
    const dist = latest < lower ? lower - latest : latest - upper;
    return { anomaly: true, score: dist, description: `value=${latest} outside [${lower.toFixed(2)}, ${upper.toFixed(2)}] (IQR×${k})` };
  }
  return { anomaly: false };
}

// ── Controller ────────────────────────────────────────────────────────────────

export interface AnomalyRuleControllerOptions extends Omit<ControllerOptions, 'apiVersion' | 'kind'> {
  series: MetricsSeries;
  recorder: EventRecorder;
  /** How often to re-evaluate rules in ms. Default: 30 000. */
  evalIntervalMs?: number;
}

type AnomalyState = 'Inactive' | 'Detecting' | 'AnomalyDetected' | 'Unknown';

export class AnomalyRuleController extends Controller {
  private readonly series: MetricsSeries;
  private readonly recorder: EventRecorder;
  private readonly evalIntervalMs: number;

  constructor(opts: AnomalyRuleControllerOptions) {
    super({ ...opts, apiVersion: ANOMALY_RULE_API, kind: 'AnomalyRule' });
    this.series = opts.series;
    this.recorder = opts.recorder;
    this.evalIntervalMs = opts.evalIntervalMs ?? DEFAULT_EVAL_INTERVAL_MS;
  }

  async reconcile(req: ReconcileRequest): Promise<ReconcileOutcome> {
    const { namespace, name } = req;
    const applier = this['applier'] as ObjectApplier;

    const raw = await applier.get(ANOMALY_RULE_API, 'AnomalyRule', namespace, name);
    if (!raw) {
      return { reason: `${namespace}/${name}: not found — deleted` };
    }

    const spec = (raw.spec as Record<string, unknown>) ?? {};
    const selector = spec['metricSelector'] as { metric: string; labels?: Record<string, string> } | undefined;
    const algorithm = spec['algorithm'] as string | undefined;
    const window = (spec['window'] as string | undefined) ?? '10m';

    if (!selector?.metric || !algorithm) {
      await this.patchState(applier, namespace, name, 'Unknown',
        'spec.metricSelector.metric and spec.algorithm are required');
      return { reason: `${namespace}/${name}: invalid spec` };
    }

    const metric = selector.metric;
    const currentState = ((raw.status as Record<string, unknown> | undefined)?.['state'] as AnomalyState | undefined) ?? 'Inactive';

    // Fetch latest value.
    const latest = this.series.getValue(metric);
    if (latest == null) {
      return { reason: `${namespace}/${name}: metric '${metric}' unavailable — requeue`, requeueAfterMs: this.evalIntervalMs };
    }

    // Fetch the window series.
    const windowSeries = this.series.getSeries(metric, window);
    if (windowSeries.length < MIN_WINDOW_POINTS) {
      if (currentState !== 'Detecting') {
        await this.patchState(applier, namespace, name, 'Detecting',
          `Accumulating baseline: ${windowSeries.length}/${MIN_WINDOW_POINTS} points`);
      }
      return { reason: `${namespace}/${name}: Detecting — not enough data yet`, requeueAfterMs: this.evalIntervalMs };
    }

    const minZScore = (spec['minZScore'] as number | undefined) ?? 3;
    const iqrMultiplier = (spec['iqrMultiplier'] as number | undefined) ?? 1.5;

    let result: AnomalyResult;
    switch (algorithm) {
      case 'zscore': result = detectZscore(windowSeries, latest, minZScore); break;
      case 'ewma':   result = detectEwma(windowSeries, latest); break;
      case 'iqr':    result = detectIqr(windowSeries, latest, iqrMultiplier); break;
      default:
        await this.patchState(applier, namespace, name, 'Unknown', `Unknown algorithm: ${algorithm}`);
        return { reason: `${namespace}/${name}: unknown algorithm '${algorithm}'` };
    }

    if (result.anomaly) {
      if (currentState !== 'AnomalyDetected') {
        await this.recorder.record(
          { namespace, name, uid: raw.metadata.uid },
          'AnomalyRule', ANOMALY_RULE_API,
          'Warning', 'AnomalyDetected',
          `Anomaly in metric '${metric}' via ${algorithm}: ${result.description}`,
        );
        await this.patchState(applier, namespace, name, 'AnomalyDetected',
          `Anomaly: ${result.description}`);
      }
      return { reason: `${namespace}/${name}: AnomalyDetected — ${result.description}`, requeueAfterMs: this.evalIntervalMs };
    }

    // Condition cleared.
    if (currentState === 'AnomalyDetected') {
      await this.recorder.record(
        { namespace, name, uid: raw.metadata.uid },
        'AnomalyRule', ANOMALY_RULE_API,
        'Normal', 'AnomalyResolved',
        `Metric '${metric}' returned to normal range via ${algorithm}`,
      );
      await this.patchState(applier, namespace, name, 'Inactive',
        `Resolved: metric within normal range`);
    }

    return { reason: `${namespace}/${name}: Inactive — no anomaly`, requeueAfterMs: this.evalIntervalMs };
  }

  private async patchState(
    applier: ObjectApplier,
    namespace: string,
    name: string,
    state: AnomalyState,
    message: string,
  ): Promise<void> {
    const now = new Date().toISOString();
    try {
      await applier.apply({
        apiVersion: ANOMALY_RULE_API,
        kind: 'AnomalyRule',
        metadata: { name, namespace },
        status: {
          state,
          lastEvaluatedAt: now,
          ...(state === 'AnomalyDetected' ? { lastAnomalyAt: now } : {}),
          conditions: [{
            type: 'AnomalyActive',
            status: state === 'AnomalyDetected' ? 'True' : 'False',
            reason: state,
            message,
            lastTransitionTime: now,
          }],
        },
      });
    } catch { /* best-effort */ }
  }
}
