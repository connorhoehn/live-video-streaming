# Decision: Kill AnomalyDetector

**Status**: Decision — KILL  
**Date**: 2026-05-06  
**Reviewer**: distributed-core agent (hub#1634)

---

## What AnomalyDetector does today

`src/controlplane/intelligence/AnomalyDetector.ts` implements a sliding-window
z-score detector over in-memory metric samples.  A configurable threshold
(default `|z| > 2.5`) fires a callback that is wired to `AlertHistory`.

Capabilities:
- Single-metric, in-memory only
- No persistence across restarts
- No alert routing or deduplication
- No multi-dimensional correlation
- No recorded rules or query history

---

## What Prometheus recording rules + Alertmanager can do

| Feature | AnomalyDetector | Prometheus + Alertmanager |
|---|---|---|
| Multi-metric correlation | ✗ | ✓ via PromQL joins |
| Persistence across restarts | ✗ | ✓ TSDB |
| Alert deduplication | ✗ | ✓ Alertmanager |
| Routing + silencing | ✗ | ✓ Alertmanager |
| Recording rules (precomputed) | ✗ | ✓ |
| Change detection (deriv, rate) | ✗ | ✓ `deriv()`, `predict_linear()` |
| Anomaly detection | Simple z-score | Rolling avg deviation via `avg_over_time` + `stddev_over_time` |
| Operational overhead | In-process, zero config | Requires Prometheus stack |

**Key finding**: `stddev_over_time(metric[1h]) / avg_over_time(metric[1h])` in
PromQL is a coefficient-of-variation detector that is strictly more capable than
the z-score window — it handles seasonality via rate selectors, persists across
restarts, and routes through Alertmanager.

---

## Decision

**Kill AnomalyDetector.**

Reasons:
1. Everything it can do, Prometheus + Alertmanager does better.
2. The in-memory-only design is incompatible with multi-replica operators.
3. Maintaining a custom alerting engine conflicts with the K8s-native posture.
4. The replacement (PrometheusRule + Alertmanager) is already wired for
   other alert types (ScalingPolicy, RunbookExecution failure).

---

## Migration path

| AnomalyDetector concept | K8s-native replacement |
|---|---|
| `metricName + threshold` | PrometheusRule with `expr` |
| `callback` | Alertmanager webhook receiver |
| `AlertHistory` entries | K8s Events from EventRecorder |

Example PrometheusRule replacing the default z-score rule:

```yaml
apiVersion: monitoring.coreos.com/v1
kind: PrometheusRule
metadata:
  name: dcore-anomaly-baseline
  namespace: dcore-system
spec:
  groups:
    - name: distributed-core.anomaly
      interval: 30s
      rules:
        - alert: MetricHighVariance
          expr: |
            stddev_over_time(dcore_reconcile_duration_seconds[1h])
              / avg_over_time(dcore_reconcile_duration_seconds[1h]) > 0.5
          for: 5m
          labels:
            severity: warning
            team: distributed-core
          annotations:
            summary: "High variance in reconcile duration"
            description: "CV > 0.5 for 5 min — possible load spike or leak."
```

---

## Follow-on tasks

- Task 1635: delete `src/controlplane/intelligence/**` (AnomalyDetector, PolicyEngine, AutoScaler)
- Add example PrometheusRule to `examples/prometheus/` (part of R6 catalog)
