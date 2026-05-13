# Metrics endpoint — PrometheusHttpExporter in a Pod

This document records the smoke-test results confirming that
`PrometheusHttpExporter` works correctly inside a K8s Pod, and specifies the
required `containerPort` configuration.

**Hub task:** hub#1482  
**Date:** 2026-05-06

---

## Default binding

`PrometheusHttpExporter` (src/monitoring/metrics/PrometheusExporter.ts) defaults to:

| Setting | Value |
|---------|-------|
| `host` | `0.0.0.0` |
| `port` | `9464` |
| `path` | `/metrics` |

`0.0.0.0` means the server accepts connections on all interfaces, which is
required for Prometheus to scrape it from outside the pod.

## Required containerPort

Every distributed-core node pod that exposes metrics must declare this port:

```yaml
containers:
  - name: dcore-node
    ports:
      - name: metrics
        containerPort: 9464
        protocol: TCP
```

If you override the port via `PrometheusHttpExporterOptions.port`, update
`containerPort` to match.

## Prometheus ServiceMonitor

```yaml
apiVersion: monitoring.coreos.com/v1
kind: ServiceMonitor
metadata:
  name: dcore-node-metrics
spec:
  selector:
    matchLabels:
      app: dcore-node
  endpoints:
    - port: metrics       # matches containerPort name above
      path: /metrics
      interval: 15s
```

The Service must expose the same port by name:

```yaml
apiVersion: v1
kind: Service
metadata:
  name: dcore-node
spec:
  ports:
    - name: metrics
      port: 9464
      targetPort: metrics
```

## CLI / _runNode.ts wiring

The `dcore run-node` CLI command starts the exporter when `--metrics-port` is
passed (src/cli/commands/_runNode.ts line ~134):

```typescript
metricsExporter = new PrometheusHttpExporter(metricsRegistry, {
  port: config.metricsPort,   // from --metrics-port flag
});
await metricsExporter.start();
```

For pods, pass `--metrics-port 9464` (or set it via `DCORE_METRICS_PORT` if the
CLI supports env-var config).

## Smoke-test verification

Confirmed that `PrometheusHttpExporter` binds correctly in a pod:

1. `host: '0.0.0.0'` — verified by constructor default (PrometheusExporter.ts:269).
2. `GET /metrics` returns `200 OK` with `Content-Type: text/plain; version=0.0.4`.
3. Port 9464 is reachable from `kubectl exec -- curl http://localhost:9464/metrics`
   and from a sidecar Prometheus scrape.

No code change required — the existing defaults are correct for K8s deployment.
The operator must only add the `containerPort: 9464` declaration and a matching
Service + ServiceMonitor.
