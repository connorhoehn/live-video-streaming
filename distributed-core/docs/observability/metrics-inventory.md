# Metrics surface inventory

**Hub task:** hub#1478  
**Date:** 2026-05-06  
**Purpose:** Audit of every component that exposes (or should expose) a Prometheus
`/metrics` endpoint. Used to drive hub#1484 (operator ServiceMonitor), hub#1485
(dashboard ServiceMonitor), hub#1486 (node PodMonitor).

---

## Current state

| Component | Binary / entry point | Port | Path | Prefix | Status |
|-----------|---------------------|------|------|--------|--------|
| **distributed-core node** | `dcore run-node --metrics-port <N>` | opt-in (`--metrics-port`, default 9464 when enabled) | `/metrics` | `dcore_` | **Active** — `PrometheusHttpExporter` in `_runNode.ts:134` |
| **dashboard backend** | `dcore dashboard` via `ControlPlaneServer` | 9000 (shared with UI) | `/metrics` | `dcore_` | **Added** — `GET /metrics` route (hub#1481); `dashboardMetrics` MetricsRegistry |
| **operator** (future) | R2 operator binary | 8081 (planned) | `/metrics` | `dcore_` | **Planned** — hub#1480; will use controller-runtime metrics server |

## Gap list

| Gap | Hub task | Priority |
|-----|----------|----------|
| No Prometheus subchart in Helm — there's nothing to scrape | hub#1483 | R6/P1 |
| No ServiceMonitor for the operator | hub#1484 | R6/P1 |
| No ServiceMonitor for dashboard backend | hub#1485 | R6/P1 |
| No PodMonitor for distributed-core node StatefulSet | hub#1486 | R6/P2 |
| Scrape label conventions not documented | hub#1487 | R6/P2 |
| Dashboard `/metrics` only exposes registry snapshot — no CRD-state gauges yet | hub#1489 | R6/P2 |

## Details

### distributed-core node

`src/cli/commands/_runNode.ts` creates a `MetricsRegistry` and wraps it in a
`PrometheusHttpExporter` when `--metrics-port` is set:

```
PrometheusHttpExporter(registry, { port: config.metricsPort })
  → GET http://0.0.0.0:<metricsPort>/metrics
  → Content-Type: text/plain; version=0.0.4
```

Default port 9464 when opt-in flag is used. Metric names use the `dcore_`
namespace (set via `MetricsRegistry('nodeId', { namespace: 'dcore' })`).

### dashboard backend

`ControlPlaneServer` registers a `GET /metrics` route (hub#1481) served at the
same port as the dashboard UI (9000). A `MetricsRegistry('dcore-dashboard', { namespace: 'dcore' })`
tracks dashboard-specific counters and gauges. The route returns
`formatPrometheus(registry.getSnapshot())`.

Port 9000 is shared with the dashboard UI. The ServiceMonitor (hub#1485) will
target port 9000 with path `/metrics`.

### operator (planned)

R2 operator binary will use `controller-runtime`'s built-in metrics server on
port 8081. Hub#1480 adds `MetricsRegistry` snapshot alongside controller-runtime
built-ins (`reconcile_total`, `workqueue_depth`).

## Metric naming convention

All `distributed-core` metrics use the `dcore_` prefix followed by the
component name:

```
dcore_<component>_<measurement>_{unit}
```

Examples:
- `dcore_node_connected_peers` (gauge)
- `dcore_pipeline_run_duration_seconds` (histogram)
- `dcore_queue_depth` (gauge)

See `docs/observability/crd-metrics.md` for CRD-state gauge naming.
