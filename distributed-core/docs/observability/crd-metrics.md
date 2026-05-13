# CRD-state metric schema

**Hub task:** hub#1488  
**Status:** ADR — Accepted  
**Date:** 2026-05-06

---

## Background

The operator reconciles CRDs (`Workload`, `ResourceClaim`, `AlertRule`, etc.) and
needs to expose their current state as Prometheus gauges so that dashboards and
alerts can query CRD health without parsing etcd.

Each CRD-state gauge tracks **one resource** at a time using labels.
The gauge value encodes a single Boolean or numeric state. Enums (like `phase`)
are encoded as separate `{phase="<value>"}` label-set gauges, where exactly one
is `1` and the rest are `0`.

---

## Gauge family definitions

### `dc_workload_status`

Tracks the phase of each `Workload` CR.

```
# HELP dc_workload_status Current phase of a Workload CR (1 = active phase, 0 = not in this phase)
# TYPE dc_workload_status gauge
dc_workload_status{name="my-worker", namespace="default", phase="Pending"}    0
dc_workload_status{name="my-worker", namespace="default", phase="Running"}    1
dc_workload_status{name="my-worker", namespace="default", phase="Degraded"}   0
dc_workload_status{name="my-worker", namespace="default", phase="Failed"}     0
dc_workload_status{name="my-worker", namespace="default", phase="Terminating"} 0
```

**Labels:** `name`, `namespace`, `phase`  
**Phases:** `Pending` | `Running` | `Degraded` | `Failed` | `Terminating`  
**Updated:** on every Workload reconcile (Add/Update/Delete informer event)

### `dc_resourceclaim_phase`

Tracks the binding phase of each `ResourceClaim` CR.

```
# HELP dc_resourceclaim_phase Current phase of a ResourceClaim CR
# TYPE dc_resourceclaim_phase gauge
dc_resourceclaim_phase{name="redis-claim", namespace="default", phase="Pending"}  0
dc_resourceclaim_phase{name="redis-claim", namespace="default", phase="Bound"}    1
dc_resourceclaim_phase{name="redis-claim", namespace="default", phase="Lost"}     0
dc_resourceclaim_phase{name="redis-claim", namespace="default", phase="Released"} 0
```

**Labels:** `name`, `namespace`, `phase`  
**Phases:** `Pending` | `Bound` | `Lost` | `Released`

### `dc_alertrule_active`

Binary gauge: 1 when an `AlertRule` is currently firing.

```
# HELP dc_alertrule_active 1 if the AlertRule is currently firing, 0 otherwise
# TYPE dc_alertrule_active gauge
dc_alertrule_active{name="high-queue-depth", namespace="default", severity="warning"} 0
dc_alertrule_active{name="node-unreachable",  namespace="default", severity="critical"} 1
```

**Labels:** `name`, `namespace`, `severity`  
**Values:** `1` = firing, `0` = resolved/pending

### `dc_runbook_execution_total`

Counter: total number of `RunbookExecution` CRs created (monotonic counter; reset
only on process restart).

```
# HELP dc_runbook_execution_total Total RunbookExecution CRs created
# TYPE dc_runbook_execution_total counter
dc_runbook_execution_total{runbook="scale-up", namespace="default", result="Succeeded"} 14
dc_runbook_execution_total{runbook="scale-up", namespace="default", result="Failed"}    2
```

**Labels:** `runbook` (spec.runbookRef.name), `namespace`, `result`  
**Results:** `Succeeded` | `Failed` | `InProgress`

### `dc_node_membership_state`

Tracks the distributed-core cluster membership state per node.

```
# HELP dc_node_membership_state Cluster membership state (1 = in this state, 0 otherwise)
# TYPE dc_node_membership_state gauge
dc_node_membership_state{node_id="node-a", state="joining"}  0
dc_node_membership_state{node_id="node-a", state="active"}   1
dc_node_membership_state{node_id="node-a", state="suspect"}  0
dc_node_membership_state{node_id="node-a", state="dead"}     0
```

**Labels:** `node_id`, `state`  
**States:** `joining` | `active` | `suspect` | `dead`  
**Source:** operator informer watching `Lease` objects (coordination.k8s.io/v1)

---

## Implementation guidance

All gauge families are emitted by the **operator's informer-driven CRD metric
emitter** (hub#1489). The emitter hooks into the controller-runtime reconciler's
`Add/Update/Delete` callbacks:

```typescript
// Pseudocode — see hub#1489 for actual implementation
informer.AddEventHandler({
  AddFunc:    (obj) => updateGauge(obj),
  UpdateFunc: (_, obj) => updateGauge(obj),
  DeleteFunc: (obj) => deleteGaugeFamily(obj),
});
```

On `Delete`, the entire label set for that resource is removed to avoid stale
series accumulation.

---

## Alerting examples (PromQL)

```promql
# Any Workload in Degraded or Failed state
sum by (name, namespace) (dc_workload_status{phase=~"Degraded|Failed"}) > 0

# ResourceClaim stuck in Pending for > 5 minutes
(dc_resourceclaim_phase{phase="Pending"} == 1)
  and on (name, namespace) (time() - dc_resourceclaim_phase_created_at > 300)

# Alert rate > 5 new firings per hour
rate(dc_runbook_execution_total{result="Failed"}[1h]) > 0.1
```
