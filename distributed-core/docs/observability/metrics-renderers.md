# Metrics renderer audit

**Task:** hub#1479  
**Date:** 2026-05-06

## Conclusion

`formatPrometheus` (from `src/monitoring/metrics/PrometheusExporter.ts`) is the
**only** Prometheus text-format renderer in use across the operator and dashboard
backend. No ad-hoc text formatters or custom JSON metric routes that duplicate the
scrape path were found.

## Audit results

| Location | Usage | Canonical? |
|----------|-------|-----------|
| `src/controlplane/ControlPlaneServer.ts:113` | `formatPrometheus(this.dashboardMetrics.getSnapshot())` on `GET /metrics` | ✅ yes |
| `src/operator/OperatorMetricsServer.ts` | `PrometheusHttpExporter` wraps `formatPrometheus` internally | ✅ yes |
| `src/monitoring/metrics/MetricsExporter.ts` | Multi-format export class (prometheus / json / csv / influxdb …) | ⚠️ see below |
| `src/controlplane/api/routes/metrics.ts` | `GET /api/metrics` returns JSON rollups for the dashboard UI | ✅ intentional — different audience |

### MetricsExporter (legacy multi-format class)

`MetricsExporter` in `src/monitoring/metrics/MetricsExporter.ts` is a holdover
from the library-expansion phase.  It supports multiple export *destinations*
(push-based) and is unrelated to the Prometheus scrape path (pull-based).  It
does not serve an HTTP endpoint.  No current callers drive a Prometheus destination
through it — all Prometheus output goes through `PrometheusHttpExporter` /
`formatPrometheus`.

This class will be evaluated for deprecation as part of the controlplane removal
track (R6 observability), since its functionality overlaps with the K8s-native
scrape model.

### /api/metrics JSON routes

The `/api/metrics*` routes in `ControlPlaneServer` serve structured JSON to the
dashboard SPA for UI display.  They are **not** Prometheus scrape targets and
should not be converted — the two renderers serve different consumers
(Prometheus Operator vs. dashboard frontend).

## Rule

All Prometheus scrape responses must go through:

```typescript
import { formatPrometheus } from '../monitoring/metrics/PrometheusExporter';
// or via
import { PrometheusHttpExporter } from '../monitoring/metrics/PrometheusExporter';
```

Never use `MetricsExporter` or ad-hoc string building to produce `/metrics` output.
