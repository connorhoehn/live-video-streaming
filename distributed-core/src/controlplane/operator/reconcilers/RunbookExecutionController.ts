import { BatchV1Api, CustomObjectsApi, KubeConfig } from '@kubernetes/client-node';
import { defaultLogger } from '../../../common/logger';

const GROUP = 'distributed-core.dev';
const VERSION = 'v1alpha1';
const PLURAL = 'runbookexecutions';

// Label applied to every Job spawned for a RunbookExecution.
const EXECUTION_LABEL = 'distributed-core.dev/execution';

type Phase = 'Pending' | 'Running' | 'Succeeded' | 'Failed' | 'TimedOut' | 'Cancelled';

const TERMINAL_PHASES = new Set<Phase>(['Succeeded', 'Failed', 'TimedOut', 'Cancelled']);

interface RunbookExecutionCR {
  metadata?: { name?: string; namespace?: string };
  spec?: {
    runbookRef?: { name?: string };
    timeoutSeconds?: number;
    cancelRequested?: boolean;
  };
  status?: {
    phase?: Phase;
    startedAt?: string;
    currentStep?: number;
  };
}

export interface ReconcileResult {
  action: 'noop' | 'timed-out' | 'cancelled' | 'skip';
  reason: string;
}

/**
 * RunbookExecutionController — reconciles RunbookExecution CRs.
 *
 * Two enforcement responsibilities:
 *   1. Timeout: if spec.timeoutSeconds is set and elapsed > limit while
 *      phase=Running, delete running Jobs and set status.phase=TimedOut.
 *   2. Cancellation: if spec.cancelRequested=true and phase is non-terminal,
 *      delete pending/running Jobs and set status.phase=Cancelled.
 *
 * Called by the operator Manager on every watch event for RunbookExecution CRs.
 * Not responsible for creating or progressing Jobs (that belongs in a future
 * RunbookStepDispatcher — hub#1330 work item).
 */
export class RunbookExecutionController {
  private readonly customObjects: CustomObjectsApi;
  private readonly batchApi: BatchV1Api;
  private readonly defaultNamespace: string;

  constructor(kc: KubeConfig, defaultNamespace = 'distributed-core') {
    this.customObjects = kc.makeApiClient(CustomObjectsApi);
    this.batchApi = kc.makeApiClient(BatchV1Api);
    this.defaultNamespace = defaultNamespace;
  }

  async reconcile(namespace: string, name: string): Promise<ReconcileResult> {
    const exec = await this._fetch(namespace, name);
    if (!exec) {
      return { action: 'skip', reason: 'not-found' };
    }

    const phase = exec.status?.phase;

    if (phase && TERMINAL_PHASES.has(phase)) {
      return { action: 'skip', reason: `already-terminal:${phase}` };
    }

    if (exec.spec?.cancelRequested === true) {
      return this._handleCancellation(namespace, name);
    }

    if (phase === 'Running' && exec.spec?.timeoutSeconds) {
      const startedAt = exec.status?.startedAt;
      if (startedAt) {
        const elapsedSeconds = (Date.now() - new Date(startedAt).getTime()) / 1000;
        if (elapsedSeconds > exec.spec.timeoutSeconds) {
          return this._handleTimeout(namespace, name, elapsedSeconds, exec.spec.timeoutSeconds);
        }
      }
    }

    return { action: 'noop', reason: 'no-action-required' };
  }

  private async _handleTimeout(
    namespace: string,
    name: string,
    elapsedSeconds: number,
    limitSeconds: number,
  ): Promise<ReconcileResult> {
    const msg = `Timed out after ${Math.round(elapsedSeconds)}s (limit: ${limitSeconds}s)`;
    defaultLogger.debug(`[RunbookExecutionController] ${namespace}/${name}: ${msg}`);

    await this._deleteExecutionJobs(namespace, name);
    await this._patchStatus(namespace, name, {
      phase: 'TimedOut',
      completedAt: new Date().toISOString(),
      message: msg,
    });

    return { action: 'timed-out', reason: msg };
  }

  private async _handleCancellation(namespace: string, name: string): Promise<ReconcileResult> {
    const msg = 'Cancelled by user request (spec.cancelRequested=true)';
    defaultLogger.debug(`[RunbookExecutionController] ${namespace}/${name}: ${msg}`);

    await this._deleteExecutionJobs(namespace, name);
    await this._patchStatus(namespace, name, {
      phase: 'Cancelled',
      completedAt: new Date().toISOString(),
      message: msg,
    });

    return { action: 'cancelled', reason: msg };
  }

  private async _deleteExecutionJobs(namespace: string, name: string): Promise<void> {
    const labelSelector = `${EXECUTION_LABEL}=${name}`;
    try {
      const listResp = await this.batchApi.listNamespacedJob(
        namespace,
        undefined, undefined, undefined, undefined,
        labelSelector,
      );
      const jobs = listResp.body.items;
      if (jobs.length === 0) return;

      await Promise.allSettled(
        jobs.map((job) =>
          this.batchApi.deleteNamespacedJob(
            job.metadata!.name!,
            namespace,
            undefined,
            undefined,
            0,   // gracePeriodSeconds=0 — Jobs are already done or orphaned
          ),
        ),
      );
      defaultLogger.debug(
        `[RunbookExecutionController] deleted ${jobs.length} Job(s) for ${namespace}/${name}`,
      );
    } catch (err) {
      defaultLogger.debug(
        `[RunbookExecutionController] failed to delete Jobs for ${namespace}/${name}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async _patchStatus(
    namespace: string,
    name: string,
    fields: Record<string, unknown>,
  ): Promise<void> {
    const patch = Object.entries(fields).map(([key, value]) => ({
      op: 'replace' as const,
      path: `/status/${key}`,
      value,
    }));

    try {
      await this.customObjects.patchNamespacedCustomObjectStatus(
        GROUP, VERSION, namespace, PLURAL, name,
        patch,
        undefined, undefined, undefined,
        { headers: { 'Content-Type': 'application/json-patch+json' } },
      );
    } catch (err) {
      // Log but don't re-throw — a status patch failure should not prevent
      // the Job deletion from being considered done. The next reconcile pass
      // will retry (the execution will still appear non-terminal).
      defaultLogger.debug(
        `[RunbookExecutionController] status patch failed for ${namespace}/${name}: ${err instanceof Error ? err.message : String(err)}`,
      );
    }
  }

  private async _fetch(namespace: string, name: string): Promise<RunbookExecutionCR | null> {
    try {
      const res = await this.customObjects.getNamespacedCustomObject(
        GROUP, VERSION, namespace, PLURAL, name,
      );
      return res.body as RunbookExecutionCR;
    } catch {
      return null;
    }
  }
}
