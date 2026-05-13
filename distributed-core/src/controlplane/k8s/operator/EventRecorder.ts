// src/controlplane/k8s/operator/EventRecorder.ts
//
// Thin wrapper around core/v1.Event creation with a 1-per-minute dedup window
// for identical (reason, involvedObject.name) pairs. Prevents event storms when
// the same condition fires on every reconcile loop iteration.
//
// Usage:
//   const recorder = new EventRecorder(applier, 'distributed-core-operator');
//   await recorder.record({ namespace: 'default', name: 'my-workload' },
//     'Workload', 'distributed-core.dev/v1alpha1',
//     'Warning', 'SyncFailed', 'child Deployment rejected by admission webhook');

import type { ObjectApplier } from '../workload/types';

export type EventType = 'Normal' | 'Warning';

export interface InvolvedObject {
  namespace: string;
  name: string;
  uid?: string;
}

const DEDUP_WINDOW_MS = 60_000; // 1 minute

export class EventRecorder {
  private readonly applier: ObjectApplier;
  private readonly source: string;
  /** key: `${namespace}/${name}/${reason}` → last emit timestamp */
  private readonly seen = new Map<string, number>();

  constructor(applier: ObjectApplier, source: string) {
    this.applier = applier;
    this.source = source;
  }

  /**
   * Emit a core/v1.Event for involvedObject. Silently drops the event if an
   * identical (namespace/name/reason) event was emitted within the last minute.
   */
  async record(
    obj: InvolvedObject,
    kind: string,
    apiVersion: string,
    type: EventType,
    reason: string,
    message: string,
  ): Promise<void> {
    const key = `${obj.namespace}/${obj.name}/${reason}`;
    const now = Date.now();
    const last = this.seen.get(key) ?? 0;
    if (now - last < DEDUP_WINDOW_MS) return;
    this.seen.set(key, now);

    const timestamp = new Date(now).toISOString();
    const eventName = `${obj.name}.${reason.toLowerCase()}.${now}`;

    await this.applier.apply({
      apiVersion: 'v1',
      kind: 'Event',
      metadata: {
        name: eventName,
        namespace: obj.namespace,
      },
      // K8sObject.spec is typed as any, so we carry the Event fields there.
      spec: {
        involvedObject: {
          apiVersion,
          kind,
          name: obj.name,
          namespace: obj.namespace,
          uid: obj.uid ?? '',
        },
        reason,
        message,
        type,
        eventTime: timestamp,
        firstTimestamp: timestamp,
        lastTimestamp: timestamp,
        count: 1,
        reportingComponent: this.source,
        source: { component: this.source },
      },
    });
  }
}
