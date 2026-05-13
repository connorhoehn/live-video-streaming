/**
 * ScaleWorkloadStep — RunbookExecution step that patches Workload.spec.replicas.
 *
 * Replaces the removed `src/controlplane/runbooks/steps/ScaleStep.ts` (hub#1544).
 * ScaleStep used `agent.sendCommand('control.scale', …)` to scale via an
 * in-process agent. ScaleWorkloadStep patches Workload.spec.replicas directly
 * via the K8s API, aligning with the WorkloadController reconciler loop.
 *
 * ## Step spec in a Runbook CR
 *
 * ```yaml
 * steps:
 *   - name: scale-up-workers
 *     type: ScaleWorkload
 *     params:
 *       workloadName: my-app
 *       replicas: 5
 *       # Optional: wait for ready before marking step complete
 *       waitForReady: true
 *       waitTimeoutSeconds: 120
 * ```
 *
 * The operator's RunbookExecution reconciler calls `ScaleWorkloadStep.execute()`
 * for each step of type `ScaleWorkload`. On success the step writes back its
 * result to the RunbookExecution status.
 */

import { CustomObjectsApi, KubeConfig } from '@kubernetes/client-node';
import { defaultLogger } from '../../../common/logger';

const GROUP = 'distributed-core.dev';
const VERSION = 'v1alpha1';
const PLURAL = 'workloads';

export interface ScaleWorkloadParams {
  workloadName: string;
  /** Target replica count. Minimum: 0 */
  replicas: number;
  /** Namespace of the Workload CR. Defaults to operator namespace. */
  namespace?: string;
  /** If true, poll Workload.status.readyReplicas until it reaches replicas. */
  waitForReady?: boolean;
  /** Max wait time in seconds when waitForReady=true. Default: 120 */
  waitTimeoutSeconds?: number;
}

export interface StepResult {
  success: boolean;
  message: string;
  /** Previous replica count, captured before patching */
  previousReplicas?: number;
}

export class ScaleWorkloadStep {
  private readonly api: CustomObjectsApi;
  private readonly defaultNamespace: string;

  constructor(kc: KubeConfig, defaultNamespace = 'distributed-core') {
    this.api = kc.makeApiClient(CustomObjectsApi);
    this.defaultNamespace = defaultNamespace;
  }

  async execute(params: ScaleWorkloadParams): Promise<StepResult> {
    const { workloadName, replicas } = params;
    const namespace = params.namespace ?? this.defaultNamespace;

    if (!Number.isInteger(replicas) || replicas < 0) {
      return { success: false, message: `Invalid replicas value: ${replicas}. Must be a non-negative integer.` };
    }

    let previousReplicas: number | undefined;

    try {
      const existing = await this.api.getNamespacedCustomObject(
        GROUP, VERSION, namespace, PLURAL, workloadName,
      );
      previousReplicas = (existing.body as Record<string, unknown> & { spec?: { replicas?: number } }).spec?.replicas;
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, message: `Failed to fetch Workload ${namespace}/${workloadName}: ${msg}` };
    }

    const patch = [{ op: 'replace', path: '/spec/replicas', value: replicas }];
    try {
      await this.api.patchNamespacedCustomObject(
        GROUP, VERSION, namespace, PLURAL, workloadName,
        patch,
        undefined, undefined, undefined,
        { headers: { 'Content-Type': 'application/json-patch+json' } },
      );
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      return { success: false, message: `Failed to patch Workload ${namespace}/${workloadName}: ${msg}`, previousReplicas };
    }

    defaultLogger.debug(
      `[ScaleWorkloadStep] patched ${namespace}/${workloadName} replicas: ${previousReplicas} → ${replicas}`,
    );

    if (params.waitForReady) {
      const waitResult = await this._waitForReady(namespace, workloadName, replicas, params.waitTimeoutSeconds ?? 120);
      if (!waitResult) {
        return {
          success: false,
          message: `Scaled ${namespace}/${workloadName} to ${replicas} replicas but timed out waiting for readiness`,
          previousReplicas,
        };
      }
    }

    return {
      success: true,
      message: `Scaled ${namespace}/${workloadName} from ${previousReplicas ?? '?'} to ${replicas} replicas`,
      previousReplicas,
    };
  }

  private async _waitForReady(
    namespace: string,
    workloadName: string,
    targetReplicas: number,
    timeoutSeconds: number,
  ): Promise<boolean> {
    const deadline = Date.now() + timeoutSeconds * 1000;
    while (Date.now() < deadline) {
      try {
        const obj = await this.api.getNamespacedCustomObject(GROUP, VERSION, namespace, PLURAL, workloadName);
        const body = obj.body as Record<string, unknown> & {
          status?: { readyReplicas?: number };
        };
        const ready = body.status?.readyReplicas ?? 0;
        if (ready >= targetReplicas) return true;
      } catch {
        // transient — retry
      }
      await sleep(2_000);
    }
    return false;
  }
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, ms));
}
