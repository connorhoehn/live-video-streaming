// src/controlplane/k8s/operator/RunbookController.ts
//
// Validates and indexes Runbook CRs (hub#1350).
//
// On every add/update event:
//   1. Parses spec.steps and validates each step against the type registry.
//   2. Caches the parsed Runbook for RunbookExecutionController (hub#1351) to read.
//   3. Surfaces parse errors via status.conditions so kubectl describe shows them.
//
// No side effects: this controller only reads and validates — it never creates
// child objects. RunbookExecutionController is responsible for spawning Jobs.

import { Controller, type ReconcileOutcome, type ReconcileRequest } from '../operator/Controller';
import type { ControllerOptions } from '../operator/Controller';
import type { ObjectApplier } from '../workload/types';

const RUNBOOK_API_VERSION = 'distributed-core.dev/v1alpha1';

// ── Step type registry ─────────────────────────────────────────────────────────

const REQUIRED_FIELDS_BY_TYPE: Record<string, string[]> = {
  Wait: ['durationSeconds'],
  Scale: ['targetRef', 'replicas'],
  HTTP: ['url'],
  Kubectl: ['command'],
  Conditional: ['condition', 'ifTrue'],
};

type ValidationResult = { valid: true } | { valid: false; message: string };

function validateStep(step: Record<string, unknown>, index: number): ValidationResult {
  const type = step['type'] as string | undefined;
  if (!type) return { valid: false, message: `step[${index}]: missing required field "type"` };

  const required = REQUIRED_FIELDS_BY_TYPE[type];
  if (!required) {
    return { valid: false, message: `step[${index}]: unknown type "${type}"; valid types: ${Object.keys(REQUIRED_FIELDS_BY_TYPE).join(', ')}` };
  }

  for (const field of required) {
    if (step[field] == null) {
      return { valid: false, message: `step[${index}] (type=${type}): missing required field "${field}"` };
    }
  }
  return { valid: true };
}

// ── In-memory index ───────────────────────────────────────────────────────────

export interface ParsedRunbook {
  name: string;
  namespace: string;
  steps: Array<Record<string, unknown>>;
  parameters: Array<Record<string, unknown>>;
  timeoutSeconds: number;
}

/** Shared cache read by RunbookExecutionController to look up validated runbooks. */
export class RunbookIndex {
  private readonly store = new Map<string, ParsedRunbook>();

  set(namespace: string, name: string, rb: ParsedRunbook): void {
    this.store.set(`${namespace}/${name}`, rb);
  }

  get(namespace: string, name: string): ParsedRunbook | undefined {
    return this.store.get(`${namespace}/${name}`);
  }

  delete(namespace: string, name: string): void {
    this.store.delete(`${namespace}/${name}`);
  }
}

// ── Controller ────────────────────────────────────────────────────────────────

export class RunbookController extends Controller {
  private readonly index: RunbookIndex;

  constructor(opts: Omit<ControllerOptions, 'apiVersion' | 'kind'>, index: RunbookIndex) {
    super({ ...opts, apiVersion: RUNBOOK_API_VERSION, kind: 'Runbook' });
    this.index = index;
  }

  async reconcile(req: ReconcileRequest): Promise<ReconcileOutcome> {
    const { namespace, name } = req;
    const applier = this['applier'] as ObjectApplier;

    const raw = await applier.get(RUNBOOK_API_VERSION, 'Runbook', namespace, name);
    if (!raw) {
      this.index.delete(namespace, name);
      return { reason: `${namespace}/${name}: not found — evicted from index` };
    }

    const spec = raw.spec as Record<string, unknown> ?? {};
    const steps = (spec['steps'] as Array<Record<string, unknown>>) ?? [];

    // Validate all steps.
    const errors: string[] = [];
    for (let i = 0; i < steps.length; i++) {
      const result = validateStep(steps[i], i);
      if (!result.valid) errors.push(result.message);
    }

    if (errors.length > 0) {
      await this.patchCondition(applier, namespace, name, 'False', 'ValidationFailed', errors.join('; '));
      return { reason: `${namespace}/${name}: validation failed: ${errors[0]}` };
    }

    // Index the parsed runbook.
    this.index.set(namespace, name, {
      name,
      namespace,
      steps,
      parameters: (spec['parameters'] as Array<Record<string, unknown>>) ?? [],
      timeoutSeconds: (spec['timeoutSeconds'] as number) ?? 600,
    });

    await this.patchCondition(applier, namespace, name, 'True', 'Validated', `${steps.length} steps validated`);
    return { reason: `${namespace}/${name}: indexed ${steps.length} steps` };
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
        apiVersion: RUNBOOK_API_VERSION,
        kind: 'Runbook',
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
