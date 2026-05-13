// src/controlplane/k8s/operator/PolicyExecutionController.ts
//
// Watches PolicyExecution CRs (hub#1349); evaluates the referenced Policy
// from PolicyCache and advances the execution through phases:
//
//   Pending → Running → Succeeded | Failed
//
// Responsibilities:
//   1. On first reconcile (phase=Pending or unset): look up the referenced
//      Policy in PolicyCache. If not found, mark Failed.
//   2. Transition to Running: record start time, patch status.
//   3. Evaluate the policy condition against spec.metricValue (if provided).
//      The execution records what happened — it doesn't make the scaling
//      decision itself (that's PolicyController's job).
//   4. Transition to Succeeded or Failed based on evaluation; record
//      completion time and message.
//
// Idempotent: reconciles already in Succeeded/Failed are no-ops.

import { Controller, type ReconcileOutcome, type ReconcileRequest } from '../operator/Controller';
import type { ControllerOptions } from '../operator/Controller';
import type { ObjectApplier } from '../workload/types';
import type { PolicyCache } from './PolicyController';

const POLICY_EXECUTION_API = 'distributed-core.dev/v1alpha1';

type Phase = 'Pending' | 'Running' | 'Succeeded' | 'Failed';

// ── Controller ────────────────────────────────────────────────────────────────

export class PolicyExecutionController extends Controller {
  private readonly cache: PolicyCache;

  constructor(opts: Omit<ControllerOptions, 'apiVersion' | 'kind'>, cache: PolicyCache) {
    super({ ...opts, apiVersion: POLICY_EXECUTION_API, kind: 'PolicyExecution' });
    this.cache = cache;
  }

  async reconcile(req: ReconcileRequest): Promise<ReconcileOutcome> {
    const { namespace, name } = req;
    const applier = this['applier'] as ObjectApplier;

    const raw = await applier.get(POLICY_EXECUTION_API, 'PolicyExecution', namespace, name);
    if (!raw) {
      return { reason: `${namespace}/${name}: not found — likely deleted` };
    }

    const status = (raw.status as Record<string, unknown>) ?? {};
    const phase = (status['phase'] as Phase | undefined) ?? 'Pending';

    // Terminal phases are no-ops.
    if (phase === 'Succeeded' || phase === 'Failed') {
      return { reason: `${namespace}/${name}: already ${phase} — nothing to do` };
    }

    const spec = (raw.spec as Record<string, unknown>) ?? {};
    const policyRef = spec['policyRef'] as { name: string; namespace?: string } | undefined;

    if (!policyRef?.name) {
      await this.patchStatus(applier, namespace, name, {
        phase: 'Failed',
        message: 'spec.policyRef.name is required',
        completionTime: new Date().toISOString(),
      });
      return { reason: `${namespace}/${name}: missing policyRef` };
    }

    const policyNs = policyRef.namespace ?? namespace;
    const compiled = this.cache.get(policyNs, policyRef.name);

    if (!compiled) {
      // Policy not yet compiled — requeue after a short delay.
      await this.patchStatus(applier, namespace, name, {
        phase: 'Pending',
        message: `Waiting for policy ${policyNs}/${policyRef.name} to be compiled`,
      });
      return {
        reason: `${namespace}/${name}: policy ${policyNs}/${policyRef.name} not in cache — requeue`,
        requeueAfterMs: 5_000,
      };
    }

    // Transition to Running on first pass.
    if (phase === 'Pending') {
      await this.patchStatus(applier, namespace, name, {
        phase: 'Running',
        startTime: new Date().toISOString(),
        message: `Evaluating policy ${compiled.metric} ${compiled.operator} ${compiled.threshold}`,
      });
    }

    // Evaluate the condition if metricValue is present.
    const metricValue = spec['metricValue'] as number | undefined;

    if (metricValue != null) {
      const passed = evaluate(metricValue, compiled.operator, compiled.threshold);
      await this.patchStatus(applier, namespace, name, {
        phase: passed ? 'Succeeded' : 'Failed',
        completionTime: new Date().toISOString(),
        message: passed
          ? `Condition met: ${metricValue} ${compiled.operator} ${compiled.threshold} — action=${compiled.action}`
          : `Condition not met: ${metricValue} ${compiled.operator} ${compiled.threshold}`,
      });
      return {
        reason: `${namespace}/${name}: evaluated — ${passed ? 'Succeeded' : 'Failed'}`,
      };
    }

    // No metric value available yet — mark Succeeded (execution recorded the event).
    await this.patchStatus(applier, namespace, name, {
      phase: 'Succeeded',
      completionTime: new Date().toISOString(),
      message: `Policy action recorded: ${compiled.action}`,
    });
    return { reason: `${namespace}/${name}: completed — action=${compiled.action}` };
  }

  private async patchStatus(
    applier: ObjectApplier,
    namespace: string,
    name: string,
    fields: Partial<{ phase: Phase; startTime: string; completionTime: string; message: string }>,
  ): Promise<void> {
    try {
      await applier.apply({
        apiVersion: POLICY_EXECUTION_API,
        kind: 'PolicyExecution',
        metadata: { name, namespace },
        status: fields,
      });
    } catch { /* best-effort */ }
  }
}

// ── Condition evaluation ──────────────────────────────────────────────────────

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
