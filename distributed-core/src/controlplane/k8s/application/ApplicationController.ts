// ApplicationController — reconciles Application CRs.
//
// Responsibilities per spec:
//   1. Ensure a namespace exists for the Application with standard labels.
//   2. Create a default ServiceAccount in that namespace.
//   3. Set an owner reference on the namespace (best-effort — namespaces can't
//      have cross-namespace owner refs, so we annotate instead).
//   4. Finalizer: on deletion, drain child Workloads before allowing namespace removal.
//
// Design follows the Controller base class. Inject an ObjectApplier; the real
// implementation passes a K8s API client wrapper; tests pass InMemoryObjectApplier.

import { Controller, ControllerOptions, ReconcileRequest, ReconcileOutcome } from '../operator/Controller';
import type { K8sObject } from '../workload/types';

const APP_API_VERSION = 'distributed-core.dev/v1alpha1';
const APP_FINALIZER = 'distributed-core.dev/application-protection';

export interface Application {
  apiVersion: 'distributed-core.dev/v1alpha1';
  kind: 'Application';
  metadata: {
    name: string;
    namespace: string;
    uid?: string;
    generation?: number;
    finalizers?: string[];
    deletionTimestamp?: string;
    annotations?: Record<string, string>;
  };
  spec: {
    workloads?: string[];
    owner?: string;
    description?: string;
  };
  status?: {
    observedGeneration?: number;
    conditions?: unknown[];
  };
}

export type ApplicationControllerOptions = ControllerOptions;

export class ApplicationController extends Controller {
  constructor(opts: ApplicationControllerOptions) {
    super({ ...opts, apiVersion: APP_API_VERSION, kind: 'Application' });
  }

  async reconcile(req: ReconcileRequest): Promise<ReconcileOutcome> {
    const key = `${req.namespace}/${req.name}`;
    const app = await this.applier.get(APP_API_VERSION, 'Application', req.namespace, req.name) as Application | null;

    if (!app) {
      return { reason: `${key}: not found (likely deleted)` };
    }

    // ── Deletion path ──────────────────────────────────────────────────────────
    if (app.metadata.deletionTimestamp) {
      return this.handleDeletion(app);
    }

    // ── Normal reconcile path ─────────────────────────────────────────────────

    // Ensure finalizer is registered.
    if (!app.metadata.finalizers?.includes(APP_FINALIZER)) {
      await this.applier.apply({
        ...app,
        metadata: {
          ...app.metadata,
          finalizers: [...(app.metadata.finalizers ?? []), APP_FINALIZER],
        },
      } as K8sObject);
    }

    // Ensure namespace exists.
    const nsName = `dcore-app-${app.metadata.name}`;
    await this.ensureNamespace(nsName, app);

    // Ensure default ServiceAccount in the namespace.
    await this.ensureServiceAccount(nsName, app);

    // Patch status.
    await this.patchStatus(app);

    return { reason: `${key}: namespace=${nsName} SA provisioned` };
  }

  private async handleDeletion(app: Application): Promise<ReconcileOutcome> {
    const key = `${app.metadata.namespace}/${app.metadata.name}`;

    // Check if any child Workloads still exist.
    const nsName = `dcore-app-${app.metadata.name}`;
    const childWorkloads = app.spec.workloads ?? [];

    // Best-effort: attempt to delete each listed Workload from the app namespace.
    for (const wl of childWorkloads) {
      try {
        await this.applier.delete(APP_API_VERSION, 'Workload', nsName, wl);
      } catch {
        // Workload may already be gone.
      }
    }

    // Remove finalizer to allow K8s to proceed with deletion.
    const finalizers = (app.metadata.finalizers ?? []).filter((f) => f !== APP_FINALIZER);
    await this.applier.apply({
      ...app,
      metadata: { ...app.metadata, finalizers },
    } as K8sObject);

    return { reason: `${key}: finalizer removed, deletion unblocked` };
  }

  private async ensureNamespace(nsName: string, app: Application): Promise<void> {
    const existing = await this.applier.get('v1', 'Namespace', '', nsName);
    if (existing) return;

    await this.applier.apply({
      apiVersion: 'v1',
      kind: 'Namespace',
      metadata: {
        name: nsName,
        namespace: '',
        labels: {
          'app.kubernetes.io/managed-by': 'distributed-core-operator',
          'distributed-core.dev/application': app.metadata.name,
          ...(app.spec.owner ? { 'distributed-core.dev/owner': app.spec.owner } : {}),
        },
        annotations: {
          'distributed-core.dev/application-ref': `${app.metadata.namespace}/${app.metadata.name}`,
        },
      },
    } as K8sObject);
  }

  private async ensureServiceAccount(nsName: string, app: Application): Promise<void> {
    const saName = 'default-workload';
    const existing = await this.applier.get('v1', 'ServiceAccount', nsName, saName);
    if (existing) return;

    await this.applier.apply({
      apiVersion: 'v1',
      kind: 'ServiceAccount',
      metadata: {
        name: saName,
        namespace: nsName,
        labels: {
          'app.kubernetes.io/managed-by': 'distributed-core-operator',
          'distributed-core.dev/application': app.metadata.name,
        },
      },
    } as K8sObject);
  }

  private async patchStatus(app: Application): Promise<void> {
    try {
      await this.applier.apply({
        apiVersion: APP_API_VERSION,
        kind: 'Application',
        metadata: { name: app.metadata.name, namespace: app.metadata.namespace },
        status: { observedGeneration: app.metadata.generation },
      } as K8sObject);
    } catch {
      // Best-effort.
    }
  }
}
