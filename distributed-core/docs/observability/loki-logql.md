# Loki LogQL — distributed-core query cookbook

All queries assume the operator pod logs are scraped by Promtail/Alloy with
the label `app=distributed-core-operator` and that structured JSON logs are
emitted via `pino` (the default logger).

## Label selectors

```logql
# All operator logs
{app="distributed-core-operator"}

# Specific namespace
{app="distributed-core-operator", namespace="dcore-system"}

# A single pod
{app="distributed-core-operator", pod="distributed-core-operator-abc12"}
```

## Per-CRD failure timelines

### Workload failures

```logql
# All Workload reconcile errors in the last hour
{app="distributed-core-operator"}
  | json
  | controller="WorkloadController"
  | level="error"
  | line_format "{{.ts}} [{{.name}}] {{.err}}"
```

```logql
# Workloads stuck in Degraded phase
{app="distributed-core-operator"}
  | json
  | controller="WorkloadController"
  | phase="Degraded"
```

### AlertRule failures / firing events

```logql
# AlertRule transitions to Firing state
{app="distributed-core-operator"}
  | json
  | controller="AlertRuleController"
  | state="Firing"

# Duration-window breaches (shows metric value at breach time)
{app="distributed-core-operator"}
  | json
  | controller="AlertRuleController"
  | msg="alert breach window entered"
```

### AnomalyRule detections

```logql
# Anomaly detected log lines (includes algorithm and z-score/deviation)
{app="distributed-core-operator"}
  | json
  | controller="AnomalyRuleController"
  | state="AnomalyDetected"
  | line_format "{{.ts}} name={{.name}} algorithm={{.algorithm}} deviation={{.deviation}}"
```

### PolicyExecution failures

```logql
# Failed policy evaluations with the metric value that triggered the failure
{app="distributed-core-operator"}
  | json
  | controller="PolicyExecutionController"
  | phase="Failed"
  | line_format "{{.ts}} name={{.name}} reason={{.reason}}"
```

### RunbookExecution errors

```logql
# Step-level errors (includes step type and index)
{app="distributed-core-operator"}
  | json
  | controller="RunbookExecutionController"
  | level="error"
  | line_format "{{.ts}} runbook={{.name}} step={{.stepIndex}} type={{.stepType}} err={{.err}}"

# Timeout-aborted runbooks
{app="distributed-core-operator"}
  | json
  | controller="RunbookExecutionController"
  | phase="Aborted"
```

### ScalingPolicy trigger events

```logql
# Scale-out actions with target replica count
{app="distributed-core-operator"}
  | json
  | controller="ScalingPolicyController"
  | msg=~"scaling.*"
  | line_format "{{.ts}} policy={{.name}} direction={{.direction}} replicas={{.targetReplicas}}"
```

## Reconcile error correlation with K8s Events

Correlate log errors with Events emitted by the operator:

```logql
# Show all Warning Events emitted in the last 15 minutes
{app="distributed-core-operator"}
  | json
  | eventType="Warning"
  | line_format "{{.ts}} reason={{.reason}} regarding={{.regardingName}} msg={{.message}}"
```

```logql
# Correlate: reconcile errors that also produced a Warning Event
# (run as two queries side-by-side in Grafana Explore, linked by .name)
{app="distributed-core-operator"} | json | level="error"
  and
{app="distributed-core-operator"} | json | eventType="Warning"
```

## Rate and volume queries

```logql
# Error rate per controller (5-minute buckets)
sum by (controller) (
  rate({app="distributed-core-operator"} | json | level="error" [5m])
)

# Total reconcile count per CRD kind
sum by (kind) (
  count_over_time({app="distributed-core-operator"} | json | msg="reconcile start" [1h])
)
```

## Slow reconcile detection

The operator logs a `reconcile duration` field in milliseconds when
`durationMs > 500`:

```logql
# Reconciles that took more than 500ms
{app="distributed-core-operator"}
  | json
  | durationMs > 500
  | line_format "{{.ts}} controller={{.controller}} name={{.name}} durationMs={{.durationMs}}"
```

## Grafana dashboard integration

Add a Loki datasource panel with the error-rate query above to the operator
Grafana dashboard (`helm/distributed-core-dashboard/`).  The `uid: loki` in
the datasource ConfigMap matches the Tempo `tracesToLogsV2.datasourceUid`
field so trace→log correlation works automatically in Grafana Explore.
