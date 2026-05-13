# Decision: Alert CRD vs `core/v1.Event`

**Status:** Decided  
**Date:** 2026-05-06  
**Depends on:** `AlertRule` CRD (alertrules.distributed-core.dev)

## Decision

Use a **hybrid model**:

- **Transient alert firings** → emit as `core/v1.Event` objects.
- **Persistent, acknowledged, or silenced alerts** → store in an `Alert` CRD
  (namespaced, under `distributed-core.dev`).

## Rationale

### Why `core/v1.Event` for transient firings

K8s Events are the idiomatic mechanism for one-shot observations:

- **Auto-GC**: Events are garbage-collected by `kube-controller-manager` after
  approximately 1 hour (configurable via `--event-ttl`). Transient alert
  firings don't need to outlive this window — the AlertRule object records the
  condition; the Event records that it fired.
- **`kubectl get events`**: native observability without any custom tooling.
  Operators can see `Warning` events from the alert controller alongside node
  and pod events in the same `kubectl` output.
- **No schema ownership burden**: Events are unversioned blobs in practice;
  adding a new condition category doesn't require a CRD schema change.
- **Reduced etcd pressure**: high-frequency alert firings (flapping conditions)
  would flood etcd with CRD objects. Events use a separate, lower-cost code
  path in the apiserver.

### Why a separate `Alert` CRD for persistent state

Some alert lifecycle transitions require durable state that Events cannot
represent:

- **Acknowledgement**: a human or automated system acknowledges the alert,
  setting `status.acknowledgedBy` and `status.acknowledgedAt`. This state must
  survive the 1-hour Event TTL.
- **Silencing**: an alert can be silenced for a time window without suppressing
  the AlertRule's evaluation. The silence duration and reason must be stored.
- **Escalation tracking**: multi-step escalation requires recording which
  escalation level an alert is at and when each transition happened.
- **Cross-alert correlation**: future work may group related Alert CRs to
  suppress noise (parent/child alert relationships).

Events cannot carry this mutable lifecycle state because they are immutable
after creation.

## Event shape (transient firings)

```yaml
apiVersion: v1
kind: Event
metadata:
  name: alertrule-high-cpu-firing-<timestamp>
  namespace: <same as AlertRule>
involvedObject:
  apiVersion: distributed-core.dev/v1alpha1
  kind: AlertRule
  name: high-cpu
  namespace: <namespace>
type: Warning                   # Normal or Warning
reason: AlertFiring             # or AlertResolved
message: "CPU usage 94% exceeds threshold 80% for 5m"
reportingComponent: distributed-core-operator
reportingInstance: <pod-name>
eventTime: <RFC3339>
```

## Alert CRD shape (persistent state — planned, hub#1308)

```yaml
apiVersion: distributed-core.dev/v1alpha1
kind: Alert
metadata:
  name: high-cpu-<hash>
  namespace: <namespace>
spec:
  alertRuleRef:
    name: high-cpu
  severity: warning
  category: performance
  firedAt: <RFC3339>
  labels:
    node: distributed-core-2
status:
  phase: Firing          # Firing | Acknowledged | Silenced | Resolved
  acknowledgedBy: ""
  acknowledgedAt: null
  silencedUntil: null
  resolvedAt: null
  conditions: []
```

The `Alert` CRD will be filed as a follow-on task once the `AlertRule`
controller is implemented (hub#1308). It is deliberately not shipped in the
initial CRD chart to avoid premature schema commitment.

## Implementation notes for the alert controller

1. On each `AlertRule` evaluation cycle:
   - If condition fires: emit a `Warning` Event with `reason: AlertFiring`.
   - If condition was firing and has resolved: emit a `Normal` Event with
     `reason: AlertResolved`.
2. If the AlertRule has `spec.routing.persistFirings: true` (future field):
   create or update an `Alert` CR with the current firing state.
3. The Event's `involvedObject` must point to the `AlertRule` (not the target
   workload) so `kubectl describe alertrule <name>` surfaces the event history.
