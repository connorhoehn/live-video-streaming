# Pattern: ServiceMonitor + MetricsRegistry scrape

Connect Prometheus Operator to a distributed-core workload's
`MetricsRegistry` HTTP endpoint via a `ServiceMonitor`.

---

## Prerequisites

- Prometheus Operator (or `kube-prometheus-stack`) installed in your cluster.
- Your workload exposes a named `metrics` port (see step 1).
- `distributed-core` v0.14+ (`MetricsRegistry.httpHandler()` available).

---

## Step 1 — Expose the metrics port

In your app bootstrap (adapted from `examples/spin-off-skeleton/src/index.ts`):

```typescript
import http from 'http';
import { MetricsRegistry } from 'distributed-core';

const metrics = new MetricsRegistry();

// ... register your counters, gauges, histograms ...

const metricsServer = http.createServer(metrics.httpHandler());
metricsServer.listen(8081, () => {
  console.log('metrics listening on :8081');
});
```

The `httpHandler()` returns a `RequestListener` that serves Prometheus
text format at every path (typically `/metrics`).

---

## Step 2 — Name the port in your Workload CR

```yaml
apiVersion: core.distributed.dev/v1alpha1
kind: Workload
metadata:
  name: my-service
  namespace: distributed-core
spec:
  image: "registry.example.com/my-service:v1.0.0"
  replicas: 3
  ports:
    - name: http        # probes / admin
      containerPort: 8080
    - name: metrics     # Prometheus scrape — name must match ServiceMonitor.endpoints.port
      containerPort: 8081
```

Or directly in a Deployment/StatefulSet `containerPorts` array — the
name `metrics` is what the ServiceMonitor references.

---

## Step 3 — Create the Service

```yaml
apiVersion: v1
kind: Service
metadata:
  name: my-service
  namespace: distributed-core
  labels:
    app.kubernetes.io/name: my-service
    app.kubernetes.io/component: workload
spec:
  selector:
    app.kubernetes.io/name: my-service
  ports:
    - name: http
      port: 8080
      targetPort: http
    - name: metrics
      port: 8081
      targetPort: metrics
```

---

## Step 4 — Create the ServiceMonitor

```yaml
apiVersion: monitoring.coreos.com/v1
kind: ServiceMonitor
metadata:
  name: my-service
  namespace: distributed-core
  labels:
    # Must match the Prometheus Operator's serviceMonitorSelector if set.
    release: kube-prometheus-stack
spec:
  selector:
    matchLabels:
      app.kubernetes.io/name: my-service
  namespaceSelector:
    matchNames:
      - distributed-core
  endpoints:
    - port: metrics               # matches Service port name above
      path: /metrics
      interval: 30s
      honorLabels: true
      relabelings:
        # Tag every metric with the workload name for cross-workload dashboards.
        - targetLabel: dc_workload
          replacement: my-service
        - sourceLabels: [__meta_kubernetes_pod_name]
          targetLabel: pod
        - sourceLabels: [__meta_kubernetes_namespace]
          targetLabel: kubernetes_namespace
```

---

## Step 5 — Verify

```bash
# Confirm the ServiceMonitor is picked up by Prometheus:
kubectl port-forward svc/prometheus-operated 9090:9090 -n monitoring
# Open http://localhost:9090/targets — look for "distributed-core/my-service"

# Or from inside the cluster:
kubectl exec -n distributed-core <pod> -- \
  wget -qO- http://my-service:8081/metrics | head -20
```

---

## Metric naming convention

Distributed-core exports metrics with the `dc_` prefix by default.
All custom application metrics should follow the same convention:

```typescript
// Good
metrics.counter('dc_jobs_completed_total', { queue: 'default' });
metrics.histogram('dc_job_duration_seconds', [0.1, 0.5, 1, 5, 10]);

// Avoid: missing prefix, dots in name
metrics.counter('jobs.completed');   // invalid Prometheus name
metrics.counter('jobs_completed');   // will conflict with other workloads
```

The `MetricsRegistry` does not enforce the prefix — it is a team
convention enforced by lint or naming tests.

---

## See also

- `k8s/observability/servicemonitor-dcore-operator.yaml` — live example for the operator.
- `k8s/observability/podmonitor-dcore-node.yaml` — PodMonitor variant for headless StatefulSet pods.
- `docs/observability/prometheus.md` — full Prometheus integration guide.
