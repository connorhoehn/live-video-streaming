// src/controlplane/k8s/operator/PolicyController.ts
//
// Reconciles Policy CRs into a compiled rule cache (hub#1348).
//
// Responsibilities:
//   1. Read each Policy CR.
//   2. Validate spec fields (metric, operator, threshold, action).
//   3. Insert a CompiledPolicy into PolicyCache.
//   4. Set status.conditions.type="Ready" to signal readiness for PolicyExecutionController.
//
// No side effects: this controller only reads and caches. PolicyExecutionController
// fires the action when a trigger arrives.

import { Controller, type ReconcileOutcome, type ReconcileRequest } from '../operator/Controller';
import type { ControllerOptions } from '../operator/Controller';
import type { ObjectApplier } from '../workload/types';

const POLICY_API_VERSION = 'distributed-core.dev/v1alpha1';

// ── Compiled policy cache ──────────────────────────────────────────────────────

export type PolicyOperator = '>' | '>=' | '<' | '<=' | '==' | '!=';

export interface CompiledPolicy {
  namespace: string;
  name: string;
  metric: string;
  operator: PolicyOperator;
  threshold: number;
  duration: string;
  action: string;
  actionParams?: Record<string, unknown>;
  alertRuleRef?: { name: string; namespace?: string };
}

export class PolicyCache {
  /** key: `namespace/name` */
  private readonly store = new Map<string, CompiledPolicy>();

  set(namespace: string, name: string, policy: CompiledPolicy): void {
    this.store.set(`${namespace}/${name}`, policy);
  }

  get(namespace: string, name: string): CompiledPolicy | undefined {
    return this.store.get(`${namespace}/${name}`);
  }

  delete(namespace: string, name: string): void {
    this.store.delete(`${namespace}/${name}`);
  }

  /** Returns all policies matching the given metric name. */
  forMetric(metric: string): CompiledPolicy[] {
    return [...this.store.values()].filter((p) => p.metric === metric);
  }

  all(): CompiledPolicy[] {
    return [...this.store.values()];
  }
}

// ── Validation ────────────────────────────────────────────────────────────────

const VALID_OPERATORS = new Set(['>', '>=', '<', '<=', '==', '!=']);

function compilePolicy(
  namespace: string,
  name: string,
  spec: Record<string, unknown>,
): { compiled: CompiledPolicy } | { error: string } {
  const metric = spec['metric'] as string | undefined;
  const operator = spec['operator'] as string | undefined;
  const threshold = spec['threshold'] as number | undefined;
  const action = spec['action'] as string | undefined;

  if (!metric) return { error: 'spec.metric is required' };
  if (!operator) return { error: 'spec.operator is required' };
  if (!VALID_OPERATORS.has(operator)) return { error: `spec.operator "${operator}" is not valid; must be one of: ${[...VALID_OPERATORS].join(', ')}` };
  if (threshold == null) return { error: 'spec.threshold is required' };
  if (!action) return { error: 'spec.action is required' };

  return {
    compiled: {
      namespace,
      name,
      metric,
      operator: operator as PolicyOperator,
      threshold,
      duration: (spec['duration'] as string) ?? '0s',
      action,
      ...(spec['actionParams'] ? { actionParams: spec['actionParams'] as Record<string, unknown> } : {}),
      ...(spec['alertRuleRef'] ? { alertRuleRef: spec['alertRuleRef'] as { name: string; namespace?: string } } : {}),
    },
  };
}

// ── Controller ────────────────────────────────────────────────────────────────

export class PolicyController extends Controller {
  private readonly cache: PolicyCache;

  constructor(opts: Omit<ControllerOptions, 'apiVersion' | 'kind'>, cache: PolicyCache) {
    super({ ...opts, apiVersion: POLICY_API_VERSION, kind: 'Policy' });
    this.cache = cache;
  }

  async reconcile(req: ReconcileRequest): Promise<ReconcileOutcome> {
    const { namespace, name } = req;
    const applier = this['applier'] as ObjectApplier;

    const raw = await applier.get(POLICY_API_VERSION, 'Policy', namespace, name);
    if (!raw) {
      this.cache.delete(namespace, name);
      return { reason: `${namespace}/${name}: not found — evicted from cache` };
    }

    const spec = raw.spec as Record<string, unknown> ?? {};
    const result = compilePolicy(namespace, name, spec);

    if ('error' in result) {
      await this.patchCondition(applier, namespace, name, 'False', 'ValidationFailed', result.error);
      return { reason: `${namespace}/${name}: invalid: ${result.error}` };
    }

    this.cache.set(namespace, name, result.compiled);
    await this.patchCondition(applier, namespace, name, 'True', 'Compiled',
      `action=${result.compiled.action} metric=${result.compiled.metric}`);
    return { reason: `${namespace}/${name}: compiled action=${result.compiled.action}` };
  }

  private async patchCondition(
    applier: ObjectApplier,
    namespace: string,
    name: string,
    status: 'True' | 'False',
    reason: string,
    message: string,
  ): Promise<void> {
    try {
      await applier.apply({
        apiVersion: POLICY_API_VERSION,
        kind: 'Policy',
        metadata: { name, namespace },
        spec: {
          status: {
            conditions: [
              {
                type: 'Ready',
                status,
                reason,
                message,
                lastTransitionTime: new Date().toISOString(),
              },
            ],
          },
        },
      });
    } catch { /* best-effort */ }
  }
}
