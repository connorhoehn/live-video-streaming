// src/controlplane/k8s/operator/RunbookExecutionController.ts
//
// Executes RunbookExecution CRs step-by-step (hub#1351).
//
// State machine:
//   Pending  → look up Runbook from RunbookIndex; validate inputs; → Running
//   Running  → execute current step:
//                • Wait  — requeue after durationSeconds
//                • Scale — patch Workload.spec.replicas
//                • HTTP  — fire GET/POST (best-effort; no body captured)
//                • Kubectl — recorded in status; no actual kubectl in operator
//                • Conditional — evaluate condition; branch to ifTrue/ifFalse step
//              → advance to next step; on last step → Succeeded
//              → on step error → Failed
//   Succeeded / Failed / Aborted — terminal; no-op on re-reconcile
//
// Step results are accumulated in status.stepResults for observability.

import { Controller, type ReconcileOutcome, type ReconcileRequest } from '../operator/Controller';
import type { ControllerOptions } from '../operator/Controller';
import type { ObjectApplier } from '../workload/types';
import type { RunbookIndex, ParsedRunbook } from './RunbookController';
import { EventRecorder } from '../operator/EventRecorder';

const RBE_API = 'distributed-core.dev/v1alpha1';
const WORKLOAD_API = 'distributed-core.dev/v1alpha1';

type Phase = 'Pending' | 'Running' | 'Succeeded' | 'Failed' | 'Aborted';
type StepPhase = 'Pending' | 'Running' | 'Succeeded' | 'Failed' | 'Skipped';

interface StepResult {
  stepName: string;
  phase: StepPhase;
  startedAt?: string;
  completedAt?: string;
  output?: string;
  error?: string;
}

// ── Controller ────────────────────────────────────────────────────────────────

export interface RunbookExecutionControllerOptions
  extends Omit<ControllerOptions, 'apiVersion' | 'kind'> {
  index: RunbookIndex;
  recorder: EventRecorder;
}

export class RunbookExecutionController extends Controller {
  private readonly index: RunbookIndex;
  private readonly recorder: EventRecorder;

  constructor(opts: RunbookExecutionControllerOptions) {
    super({ ...opts, apiVersion: RBE_API, kind: 'RunbookExecution' });
    this.index = opts.index;
    this.recorder = opts.recorder;
  }

  async reconcile(req: ReconcileRequest): Promise<ReconcileOutcome> {
    const { namespace, name } = req;
    const applier = this['applier'] as ObjectApplier;

    const raw = await applier.get(RBE_API, 'RunbookExecution', namespace, name);
    if (!raw) {
      return { reason: `${namespace}/${name}: not found — deleted` };
    }

    const status = (raw.status as Record<string, unknown>) ?? {};
    const phase = (status['phase'] as Phase | undefined) ?? 'Pending';

    if (phase === 'Succeeded' || phase === 'Failed' || phase === 'Aborted') {
      return { reason: `${namespace}/${name}: terminal phase=${phase}` };
    }

    const spec = (raw.spec as Record<string, unknown>) ?? {};
    const runbookRef = spec['runbookRef'] as { name: string; namespace?: string } | undefined;

    if (!runbookRef?.name) {
      await this.setPhase(applier, namespace, name, 'Failed', undefined, 0, [], 'spec.runbookRef.name is required');
      return { reason: `${namespace}/${name}: missing runbookRef` };
    }

    const rbNs = runbookRef.namespace ?? namespace;
    const runbook = this.index.get(rbNs, runbookRef.name);

    if (!runbook) {
      await this.patchStatus(applier, namespace, name, { phase: 'Pending', message: `Waiting for runbook ${rbNs}/${runbookRef.name}` });
      return { reason: `${namespace}/${name}: runbook not indexed — requeue`, requeueAfterMs: 5_000 };
    }

    const overrideTimeout = spec['timeoutSeconds'] as number | undefined;
    const timeoutMs = (overrideTimeout ?? runbook.timeoutSeconds) * 1000;

    // Initialise Running state on first pass.
    const stepResults: StepResult[] = (status['stepResults'] as StepResult[] | undefined) ?? [];
    const currentStepIndex = (status['currentStepIndex'] as number | undefined) ?? 0;
    const startedAt = (status['startedAt'] as string | undefined) ?? new Date().toISOString();

    if (phase === 'Pending') {
      await this.patchStatus(applier, namespace, name, {
        phase: 'Running',
        startedAt,
        currentStepIndex: 0,
        currentStep: runbook.steps[0] ? String((runbook.steps[0] as Record<string, unknown>)['type'] ?? 'step-0') : '',
        stepResults: [],
      });
    }

    // Timeout guard.
    if (Date.now() - new Date(startedAt).getTime() > timeoutMs) {
      await this.setPhase(applier, namespace, name, 'Failed', startedAt, currentStepIndex, stepResults,
        `Timed out after ${runbook.timeoutSeconds}s`);
      return { reason: `${namespace}/${name}: timed out` };
    }

    if (currentStepIndex >= runbook.steps.length) {
      await this.setPhase(applier, namespace, name, 'Succeeded', startedAt, runbook.steps.length, stepResults);
      await this.recorder.record(
        { namespace, name, uid: raw.metadata.uid },
        'RunbookExecution', RBE_API,
        'Normal', 'RunbookExecutionComplete',
        `Runbook ${rbNs}/${runbookRef.name} completed ${runbook.steps.length} steps`,
      );
      return { reason: `${namespace}/${name}: all steps done` };
    }

    const step = runbook.steps[currentStepIndex] as Record<string, unknown>;
    const stepType = String(step['type'] ?? 'Unknown');
    const stepName = String(step['name'] ?? `${stepType}-${currentStepIndex}`);
    const stepStart = new Date().toISOString();

    let stepResult: StepResult;
    let requeueMs: number | undefined;

    try {
      const outcome = await this.executeStep(applier, namespace, step, spec);
      stepResult = { stepName, phase: 'Succeeded', startedAt: stepStart, completedAt: new Date().toISOString(), output: outcome.output };
      requeueMs = outcome.requeueAfterMs;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      stepResult = { stepName, phase: 'Failed', startedAt: stepStart, completedAt: new Date().toISOString(), error: msg };
      const updatedResults = [...stepResults, stepResult];
      await this.setPhase(applier, namespace, name, 'Failed', startedAt, currentStepIndex, updatedResults, `Step ${stepName} failed: ${msg}`);
      return { reason: `${namespace}/${name}: step ${stepName} failed: ${msg}` };
    }

    const updatedResults = [...stepResults, stepResult];
    const nextIndex = currentStepIndex + 1;
    const nextStep = runbook.steps[nextIndex] as Record<string, unknown> | undefined;

    await this.patchStatus(applier, namespace, name, {
      currentStepIndex: nextIndex,
      currentStep: nextStep ? String(nextStep['type'] ?? `step-${nextIndex}`) : '',
      stepResults: updatedResults,
    });

    if (requeueMs != null && requeueMs > 0) {
      return { reason: `${namespace}/${name}: waiting ${requeueMs}ms before step ${nextIndex}`, requeueAfterMs: requeueMs };
    }

    return { reason: `${namespace}/${name}: step ${stepName} done — advancing`, requeue: true };
  }

  // ── Step execution ───────────────────────────────────────────────────────────

  private async executeStep(
    applier: ObjectApplier,
    namespace: string,
    step: Record<string, unknown>,
    execSpec: Record<string, unknown>,
  ): Promise<{ output?: string; requeueAfterMs?: number }> {
    const type = String(step['type'] ?? '');

    switch (type) {
      case 'Wait': {
        const secs = Number(step['durationSeconds'] ?? 0);
        return { requeueAfterMs: secs * 1000 };
      }

      case 'Scale': {
        const targetRef = step['targetRef'] as { name: string; namespace?: string } | undefined;
        const replicas = Number(step['replicas'] ?? 1);
        if (!targetRef?.name) throw new Error('Scale step missing targetRef.name');
        const wlNs = targetRef.namespace ?? namespace;
        const wl = await applier.get(WORKLOAD_API, 'Workload', wlNs, targetRef.name);
        if (!wl) throw new Error(`Workload ${wlNs}/${targetRef.name} not found`);
        await applier.apply({ ...wl, spec: { ...((wl.spec as object) ?? {}), replicas } });
        return { output: `scaled ${wlNs}/${targetRef.name} to ${replicas}` };
      }

      case 'HTTP': {
        const url = String(step['url'] ?? '');
        if (!url) throw new Error('HTTP step missing url');
        const method = String(step['method'] ?? 'GET').toUpperCase();
        const controller = new AbortController();
        const timer = setTimeout(() => controller.abort(), 30_000);
        try {
          const resp = await fetch(url, { method, signal: controller.signal });
          return { output: `${method} ${url} → ${resp.status}` };
        } finally {
          clearTimeout(timer);
        }
      }

      case 'Kubectl': {
        // Kubectl steps are recorded in status but not executed in-operator.
        // A future webhook or Job can pick up the command from status.
        const command = String(step['command'] ?? '');
        return { output: `kubectl ${command} (deferred — not executed in-operator)` };
      }

      case 'Conditional': {
        const condition = String(step['condition'] ?? '');
        const inputs = (execSpec['inputs'] as Record<string, unknown>) ?? {};
        const conditionMet = evaluateCondition(condition, inputs);
        const branchKey = conditionMet ? 'ifTrue' : 'ifFalse';
        const branch = step[branchKey] as Record<string, unknown> | undefined;
        if (branch) {
          return this.executeStep(applier, namespace, branch, execSpec);
        }
        return { output: `Conditional: ${condition} → ${conditionMet} (no branch defined)` };
      }

      default:
        throw new Error(`Unknown step type: ${type}`);
    }
  }

  // ── Status helpers ───────────────────────────────────────────────────────────

  private async setPhase(
    applier: ObjectApplier,
    namespace: string,
    name: string,
    phase: Phase,
    startedAt: string | undefined,
    stepIndex: number,
    stepResults: StepResult[],
    message?: string,
  ): Promise<void> {
    await this.patchStatus(applier, namespace, name, {
      phase,
      ...(startedAt ? { startedAt } : {}),
      ...(phase === 'Succeeded' || phase === 'Failed' ? { completedAt: new Date().toISOString() } : {}),
      currentStepIndex: stepIndex,
      stepResults,
      ...(message ? { message } : {}),
    });
  }

  private async patchStatus(
    applier: ObjectApplier,
    namespace: string,
    name: string,
    fields: Record<string, unknown>,
  ): Promise<void> {
    try {
      await applier.apply({
        apiVersion: RBE_API,
        kind: 'RunbookExecution',
        metadata: { name, namespace },
        status: fields,
      });
    } catch { /* best-effort */ }
  }
}

// ── Condition evaluator ────────────────────────────────────────────────────────
// Evaluates simple "key == value" or "key != value" expressions against inputs.

function evaluateCondition(condition: string, inputs: Record<string, unknown>): boolean {
  const eqMatch = /^(\w+)\s*==\s*(.+)$/.exec(condition.trim());
  if (eqMatch) return String(inputs[eqMatch[1]!] ?? '') === eqMatch[2]!.trim();
  const neqMatch = /^(\w+)\s*!=\s*(.+)$/.exec(condition.trim());
  if (neqMatch) return String(inputs[neqMatch[1]!] ?? '') !== neqMatch[2]!.trim();
  // Truthy check: if the condition key is present and non-empty.
  return Boolean(inputs[condition.trim()]);
}
