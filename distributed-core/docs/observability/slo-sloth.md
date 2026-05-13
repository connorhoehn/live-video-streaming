# SLO recording rules — sloth / Pyrra workflow

This document describes how to generate Prometheus SLO recording and
burn-rate alert rules for the distributed-core operator using
[sloth](https://sloth.dev) or [Pyrra](https://github.com/pyrra-dev/pyrra).

> **Status**: SLO definitions are documented here; the generated
> `PrometheusRule` is committed at
> `deploy/observability/slo-prometheusrule.yaml` (see below).

## SLO definitions

### Reconcile success rate

| Field | Value |
|---|---|
| SLO | ≥ 99.5% of reconciles succeed over a 30-day window |
| Error indicator | `dcore_reconcile_errors_total` / `dcore_reconciles_total` |
| Objective | 0.995 |

### Reconcile latency (p99)

| Field | Value |
|---|---|
| SLO | p99 reconcile duration < 2s over a 30-day window |
| Indicator | `histogram_quantile(0.99, dcore_reconcile_duration_seconds_bucket)` |
| Objective | < 2s |

## Generating rules with sloth

### Install

```sh
# macOS
brew install sloth

# or via Go
go install github.com/slok/sloth/cmd/sloth@latest
```

### SLO spec file

Save as `deploy/observability/slos.yaml`:

```yaml
version: "prometheus/v1"
service: "dcore-operator"
labels:
  team: distributed-core
slos:
  - name: reconcile-success-rate
    objective: 99.5
    description: 99.5% of reconciles succeed (non-terminal errors).
    sli:
      events:
        error_query: sum(rate(dcore_reconcile_errors_total[{{.window}}]))
        total_query: sum(rate(dcore_reconciles_total[{{.window}}]))
    alerting:
      name: DcoreReconcileErrorBudgetBurn
      labels:
        severity: page
      annotations:
        summary: "Reconcile error budget burn rate too high"
      page_alert:
        labels:
          severity: critical
      ticket_alert:
        labels:
          severity: warning

  - name: reconcile-latency-p99
    objective: 99
    description: 99% of reconciles complete in under 2s.
    sli:
      events:
        error_query: >
          sum(rate(dcore_reconcile_duration_seconds_bucket{le="2"}[{{.window}}]))
        total_query: >
          sum(rate(dcore_reconcile_duration_seconds_count[{{.window}}]))
    alerting:
      name: DcoreReconcileLatencyBudgetBurn
      labels:
        severity: page
      page_alert:
        labels:
          severity: critical
      ticket_alert:
        labels:
          severity: warning
```

### Generate

```sh
sloth generate -i deploy/observability/slos.yaml \
  -o deploy/observability/slo-prometheusrule.yaml
```

The output is a `PrometheusRule` with:
- 5m / 30m / 1h / 6h / 3d multi-window burn-rate alerts
- `_slo_error_ratio` and `_slo_info` recording rules
- Grafana-compatible labels for the SLO dashboard

### Apply

```sh
kubectl apply -f deploy/observability/slo-prometheusrule.yaml
```

Verify:

```sh
kubectl get prometheusrule -n dcore-system dcore-operator-slos -o yaml
```

## Alternative: Pyrra

Pyrra uses a CRD-based approach instead of a spec file:

```sh
helm repo add pyrra https://pyrra-dev.github.io/pyrra/helm-charts
helm install pyrra pyrra/pyrra --namespace monitoring
```

Define an `SLO` CR:

```yaml
apiVersion: pyrra.dev/v1alpha1
kind: ServiceLevelObjective
metadata:
  name: dcore-reconcile-success
  namespace: dcore-system
spec:
  target: "99.5"
  window: 30d
  indicator:
    ratio:
      errors:
        metric: dcore_reconcile_errors_total{}
      total:
        metric: dcore_reconciles_total{}
```

Pyrra reconciles the CR into a `PrometheusRule` automatically.  This
approach is more suitable if you want operator-style management of SLOs.

## Grafana dashboard

Both sloth and Pyrra output Prometheus recording rules compatible with the
[Sloth Grafana dashboard](https://grafana.com/grafana/dashboards/14348).
Import dashboard ID **14348** to the Grafana instance in the `observability`
namespace.

## CI drift check

Add to `.github/workflows/ci.yml`:

```yaml
- name: Check SLO rules are up to date
  run: |
    sloth generate -i deploy/observability/slos.yaml \
      -o /tmp/slo-check.yaml
    diff deploy/observability/slo-prometheusrule.yaml /tmp/slo-check.yaml
```

This fails if the committed `PrometheusRule` is stale relative to `slos.yaml`.
