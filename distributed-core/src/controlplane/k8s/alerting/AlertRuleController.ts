// src/controlplane/k8s/operator/AlertRuleController.ts
//
// Watches AlertRule CRs (hub#1346); evaluates each rule against the metrics
// surface and updates status.state (Inactive / Pending / Firing).
//
// Design:
//   - Accepts an injectable MetricsReader so tests can inject a mock without
//     hitting a real Prometheus endpoint.
//   - When a threshold is breached, emits a core/v1.Event with reason
//     'AlertFiring' via EventRecorder.
//   - When the condition clears, emits 'AlertResolved' and reverts to Inactive.
//   - The 'Pending' state represents a rule whose condition has been true for
//     less than spec.duration. Duration tracking uses the in-memory
//     breachSince map; this resets on operator restart (acceptable for v1alpha1).
//
// Requeue cadence:
//   - alertEvalIntervalMs (default 30 s) controls how often rules are evaluated.
//   - Rules that are Pending requeue at a shorter interval to detect expiry.

import { Controller, type ReconcileOutcome, type ReconcileRequest } from '../operator/Controller';
import type { ControllerOptions } from '../operator/Controller';
import type { ObjectApplier } from '../workload/types';
import { EventRecorder } from '../operator/EventRecorder';
import { FINALIZER } from '../operator/Finalizers';

void FINALIZER; // imported for reference; finalizer not applied to AlertRule

const ALERT_RULE_API = 'distributed-core.dev/v1alpha1';
const DEFAULT_EVAL_INTERVAL_MS = 30_000;

// ── MetricsReader interface ────────────────────────────────────────────────────

/**
 * Minimal interface for reading metric values. Production implementation
 * wraps a Prometheus HTTP query; the test double is an in-memory map.
 */
export interface MetricsReader {
  /** Returns the latest scalar value for the given metric name, or undefined if unknown. */
  getValue(metric: string): number | undefined;
}

// ── AlertRule state ────────────────────────────────────────────────────────────

type AlertState = 'Inactive' | 'Pending' | 'Firing' | 'Unknown';
type AlertOperator = '>' | '>=' | '<' | '<=' | '==' | '!=';

function evaluate(value: number, operator: string, threshold: number): boolean {
  switch (operator) {
    case '>': return value > threshold;
    case '>=': return value >= threshold;
    case '<': return value < threshold;
    case '<=': return value <= threshold;
    case '==': return value === threshold;
    case '!=': return value !== threshold;
    default: return false;
  }
}

function parseDurationMs(duration: string): number {
  const match = /^(\d+)(s|m|h)$/.exec(duration.trim());
  if (!match) return 0;
  const n = parseInt(match[1]!, 10);
  switch (match[2]) {
    case 's': return n * 1000;
    case 'm': return n * 60_000;
    case 'h': return n * 3_600_000;
    default: return 0;
  }
}

// ── Controller ────────────────────────────────────────────────────────────────

export interface AlertRuleControllerOptions extends Omit<ControllerOptions, 'apiVersion' | 'kind'> {
  metricsReader: MetricsReader;
  recorder: EventRecorder;
  /** How often to re-evaluate rules, in ms. Default: 30 000. */
  evalIntervalMs?: number;
}

export class AlertRuleController extends Controller {
  private readonly metricsReader: MetricsReader;
  private readonly recorder: EventRecorder;
  private readonly evalIntervalMs: number;
  /** key: `namespace/name` → timestamp when condition first became true */
  private readonly breachSince = new Map<string, number>();

  constructor(opts: AlertRuleControllerOptions) {
    super({ ...opts, apiVersion: ALERT_RULE_API, kind: 'AlertRule' });
    this.metricsReader = opts.metricsReader;
    this.recorder = opts.recorder;
    this.evalIntervalMs = opts.evalIntervalMs ?? DEFAULT_EVAL_INTERVAL_MS;
  }

  async reconcile(req: ReconcileRequest): Promise<ReconcileOutcome> {
    const { namespace, name } = req;
    const applier = this['applier'] as ObjectApplier;

    const raw = await applier.get(ALERT_RULE_API, 'AlertRule', namespace, name);
    if (!raw) {
      this.breachSince.delete(`${namespace}/${name}`);
      return { reason: `${namespace}/${name}: not found — deleted` };
    }

    const spec = (raw.spec as Record<string, unknown>) ?? {};
    const metric = spec['metric'] as string | undefined;
    const operator = spec['operator'] as AlertOperator | undefined;
    const threshold = spec['threshold'] as number | undefined;
    const durationStr = (spec['duration'] as string | undefined) ?? '0s';

    if (!metric || !operator || threshold == null) {
      await this.patchState(applier, namespace, name, 'Unknown', 'spec.metric, spec.operator, spec.threshold are required');
      return { reason: `${namespace}/${name}: invalid spec — missing required fields` };
    }

    const durationMs = parseDurationMs(durationStr);
    const key = `${namespace}/${name}`;
    const now = Date.now();
    const currentState = ((raw.status as Record<string, unknown> | undefined)?.['state'] as AlertState | undefined) ?? 'Inactive';
    const metricValue = this.metricsReader.getValue(metric);

    if (metricValue == null) {
      // Metric not yet available — requeue and stay in current state.
      return {
        reason: `${namespace}/${name}: metric '${metric}' not available — requeue`,
        requeueAfterMs: this.evalIntervalMs,
      };
    }

    const conditionTrue = evaluate(metricValue, operator, threshold);

    if (!conditionTrue) {
      // Condition cleared.
      this.breachSince.delete(key);

      if (currentState === 'Firing' || currentState === 'Pending') {
        await this.recorder.record(
          { namespace, name, uid: raw.metadata.uid },
          'AlertRule', ALERT_RULE_API,
          'Normal', 'AlertResolved',
          `Metric ${metric}=${metricValue} no longer breaches ${operator} ${threshold}`,
        );
        await this.patchState(applier, namespace, name, 'Inactive',
          `Resolved: ${metric}=${metricValue} ${operator} ${threshold}`);
      }

      return {
        reason: `${namespace}/${name}: Inactive — ${metric}=${metricValue}`,
        requeueAfterMs: this.evalIntervalMs,
      };
    }

    // Condition is true.
    if (!this.breachSince.has(key)) {
      this.breachSince.set(key, now);
    }
    const breachAge = now - (this.breachSince.get(key) ?? now);

    if (durationMs > 0 && breachAge < durationMs) {
      // In pending window.
      if (currentState !== 'Pending') {
        await this.patchState(applier, namespace, name, 'Pending',
          `Condition true for ${Math.round(breachAge / 1000)}s of ${durationMs / 1000}s required`);
      }
      return {
        reason: `${namespace}/${name}: Pending — waiting ${durationMs - breachAge}ms more`,
        requeueAfterMs: Math.min(durationMs - breachAge + 500, this.evalIntervalMs),
      };
    }

    // Duration satisfied (or no duration) — fire.
    if (currentState !== 'Firing') {
      await this.recorder.record(
        { namespace, name, uid: raw.metadata.uid },
        'AlertRule', ALERT_RULE_API,
        'Warning', 'AlertFiring',
        `Metric ${metric}=${metricValue} breaches ${operator} ${threshold} for ${durationStr}`,
      );
      await this.patchState(applier, namespace, name, 'Firing',
        `Firing: ${metric}=${metricValue} ${operator} ${threshold}`);
    }

    return {
      reason: `${namespace}/${name}: Firing — ${metric}=${metricValue}`,
      requeueAfterMs: this.evalIntervalMs,
    };
  }

  private async patchState(
    applier: ObjectApplier,
    namespace: string,
    name: string,
    state: AlertState,
    message: string,
  ): Promise<void> {
    const now = new Date().toISOString();
    try {
      await applier.apply({
        apiVersion: ALERT_RULE_API,
        kind: 'AlertRule',
        metadata: { name, namespace },
        status: {
          state,
          lastEvaluatedAt: now,
          ...(state === 'Firing' ? { lastFiredAt: now } : {}),
          conditions: [{
            type: 'AlertActive',
            status: state === 'Firing' ? 'True' : 'False',
            reason: state,
            message,
            lastTransitionTime: now,
          }],
        },
      });
    } catch { /* best-effort */ }
  }
}
