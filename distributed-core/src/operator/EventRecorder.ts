/**
 * EventRecorder — mirrors the controller-runtime EventRecorder interface.
 *
 * Records Kubernetes core/v1.Event objects against a subject resource so that
 * `kubectl describe <resource>` and `kubectl get events` surface reconciler
 * lifecycle signals without needing log access.
 *
 * Canonical usage in a reconciler:
 *
 *   const recorder = new KubeEventRecorder({ namespace: 'distributed-core', source: 'WorkloadController' });
 *   recorder.event(workload, 'Warning', 'ReconcileError', `threshold exceeded: ${err.message}`);
 *
 * When @kubernetes/client-node is not yet installed (current state), use
 * LogEventRecorder for local development — it writes events to stderr so the
 * reconcile loop still compiles and runs without a live cluster.
 */

// ---------------------------------------------------------------------------
// Types
// ---------------------------------------------------------------------------

/** Mirrors controller-runtime event types. */
export type EventType = 'Normal' | 'Warning';

/** Minimal subset of a K8s ObjectReference (subject of the event). */
export interface ObjectRef {
  apiVersion: string;
  kind: string;
  name: string;
  namespace: string;
  uid?: string;
}

/** Interface matching the controller-runtime EventRecorder contract. */
export interface EventRecorder {
  /**
   * Record an event against `subject`.
   * @param subject  - the K8s object the event is about
   * @param type     - 'Normal' or 'Warning'
   * @param reason   - short CamelCase reason string (e.g. 'ScalingAction', 'ReconcileError')
   * @param message  - human-readable detail
   */
  event(subject: ObjectRef, type: EventType, reason: string, message: string): void;

  /**
   * Record a formatted event (convenience wrapper over event()).
   */
  eventf(subject: ObjectRef, type: EventType, reason: string, messageFmt: string, ...args: unknown[]): void;
}

// ---------------------------------------------------------------------------
// Standard event reasons emitted by distributed-core reconcilers.
// Using constants avoids typos and makes grep-able.
// ---------------------------------------------------------------------------

export const EventReason = {
  ReconcileError:           'ReconcileError',
  ReconcileSuccess:         'ReconcileSuccess',
  ThresholdBreached:        'ThresholdBreached',
  ScalingActionTriggered:   'ScalingActionTriggered',
  ScalingActionComplete:    'ScalingActionComplete',
  RunbookExecutionStarted:  'RunbookExecutionStarted',
  RunbookExecutionComplete: 'RunbookExecutionComplete',
  RunbookExecutionFailed:   'RunbookExecutionFailed',
} as const;

export type EventReasonKey = typeof EventReason[keyof typeof EventReason];

// ---------------------------------------------------------------------------
// LogEventRecorder — development / test stand-in
// ---------------------------------------------------------------------------

/**
 * Writes events to stderr instead of the K8s API.
 * Drop-in for KubeEventRecorder until @kubernetes/client-node is wired up.
 */
export class LogEventRecorder implements EventRecorder {
  private readonly source: string;

  constructor(source: string) {
    this.source = source;
  }

  event(subject: ObjectRef, type: EventType, reason: string, message: string): void {
    const ts = new Date().toISOString();
    process.stderr.write(
      `[event] ${ts} ${type} ${subject.kind}/${subject.name} (${this.source}): ${reason} — ${message}\n`,
    );
  }

  eventf(subject: ObjectRef, type: EventType, reason: string, messageFmt: string, ...args: unknown[]): void {
    const message = messageFmt.replace(/%s/g, () => String(args.shift() ?? ''));
    this.event(subject, type, reason, message);
  }
}

// ---------------------------------------------------------------------------
// KubeEventRecorder — production implementation
// ---------------------------------------------------------------------------

/**
 * Records events via the Kubernetes core/v1.Events API.
 *
 * Wire-up (once @kubernetes/client-node is installed):
 *
 *   import * as k8s from '@kubernetes/client-node';
 *   const kc = new k8s.KubeConfig();
 *   kc.loadFromDefault();
 *   const coreV1 = kc.makeApiClient(k8s.CoreV1Api);
 *   const recorder = new KubeEventRecorder({ coreV1Api: coreV1, namespace: 'distributed-core', source: 'WorkloadController' });
 *
 * Until that dependency is installed, this class is a type-safe shell.
 * Reconcilers receive an EventRecorder interface so swapping implementations
 * requires zero changes at the call site.
 */
export interface KubeEventRecorderOptions {
  /** CoreV1Api instance from @kubernetes/client-node. Type is 'unknown' until the dep is installed. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  coreV1Api: any;
  /** Namespace for the Event objects. */
  namespace: string;
  /** Controller name that appears in event.source.component. */
  source: string;
}

export class KubeEventRecorder implements EventRecorder {
  private readonly opts: KubeEventRecorderOptions;
  private count = 0;

  constructor(opts: KubeEventRecorderOptions) {
    this.opts = opts;
  }

  event(subject: ObjectRef, type: EventType, reason: string, message: string): void {
    const now = new Date().toISOString();
    this.count++;

    // Build the Event body per the core/v1.Event schema.
    const eventBody = {
      apiVersion: 'v1',
      kind: 'Event',
      metadata: {
        name: `${subject.name}.${this.count.toString(16)}`,
        namespace: this.opts.namespace,
      },
      involvedObject: {
        apiVersion: subject.apiVersion,
        kind: subject.kind,
        name: subject.name,
        namespace: subject.namespace,
        uid: subject.uid,
      },
      reason,
      message,
      type,
      eventTime: now,
      reportingComponent: this.opts.source,
      reportingInstance: process.env.POD_NAME ?? 'unknown',
      source: { component: this.opts.source },
      firstTimestamp: now,
      lastTimestamp: now,
      count: 1,
    };

    // Fire-and-forget: events are best-effort; reconcile loop must not block on them.
    Promise.resolve(
      this.opts.coreV1Api.createNamespacedEvent(this.opts.namespace, eventBody),
    ).catch((err: unknown) => {
      const msg = err instanceof Error ? err.message : String(err);
      process.stderr.write(`[event] failed to record event for ${subject.kind}/${subject.name}: ${msg}\n`);
    });
  }

  eventf(subject: ObjectRef, type: EventType, reason: string, messageFmt: string, ...args: unknown[]): void {
    const message = messageFmt.replace(/%s/g, () => String(args.shift() ?? ''));
    this.event(subject, type, reason, message);
  }
}
