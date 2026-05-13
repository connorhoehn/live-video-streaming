# Jaeger / Grafana Tempo — distributed tracing install recipe

> **Note**: The tracing ADR (`docs/observability/tracing-adr.md`) defers OTel
> adoption. This document describes the install path for when a consumer triggers
> that decision.

## Tempo (recommended — integrates with Grafana)

### Helm install

```sh
helm repo add grafana https://grafana.github.io/helm-charts
helm repo update

helm install tempo grafana/tempo-distributed \
  --namespace observability \
  --create-namespace \
  --set storage.trace.backend=local \
  --set storage.trace.local.path=/var/tempo/traces
```

### Grafana datasource ConfigMap

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: grafana-datasource-tempo
  namespace: observability
  labels:
    grafana_datasource: "1"
data:
  tempo-datasource.yaml: |
    apiVersion: 1
    datasources:
      - name: Tempo
        type: tempo
        access: proxy
        url: http://tempo-query-frontend.observability.svc.cluster.local:3100
        uid: tempo
        jsonData:
          httpMethod: GET
          serviceMap:
            datasourceUid: prometheus
          nodeGraph:
            enabled: true
          traceQuery:
            timeShiftEnabled: true
            spanStartTimeShift: '1h'
            spanEndTimeShift: '-1h'
          tracesToLogsV2:
            datasourceUid: loki
            spanStartTimeShift: '-5m'
            spanEndTimeShift: '5m'
            filterByTraceID: true
```

Apply with:
```sh
kubectl apply -f deploy/observability/grafana-datasource-tempo.yaml
```

### Verify Tempo is receiving traces

```sh
# Port-forward Tempo query frontend
kubectl port-forward -n observability svc/tempo-query-frontend 3100:3100 &

# Check metrics
curl -s http://localhost:3100/metrics | grep tempo_distributor_spans
```

## Jaeger (alternative)

```sh
helm repo add jaegertracing https://jaegertracing.github.io/helm-charts
helm repo update

helm install jaeger jaegertracing/jaeger \
  --namespace observability \
  --create-namespace \
  --set allInOne.enabled=true \
  --set provisionDataStore.cassandra=false \
  --set storage.type=memory
```

Access the UI:
```sh
kubectl port-forward -n observability svc/jaeger-query 16686:16686
# Open http://localhost:16686
```

### Grafana datasource for Jaeger

```yaml
apiVersion: v1
kind: ConfigMap
metadata:
  name: grafana-datasource-jaeger
  namespace: observability
  labels:
    grafana_datasource: "1"
data:
  jaeger-datasource.yaml: |
    apiVersion: 1
    datasources:
      - name: Jaeger
        type: jaeger
        access: proxy
        url: http://jaeger-query.observability.svc.cluster.local:16686
        uid: jaeger
        jsonData:
          tracesToLogsV2:
            datasourceUid: loki
```

## Connecting distributed-core to the tracer

Once hub#1520 (Wire OTel SDK) is implemented:

```sh
# Set OTLP endpoint in the operator Helm values
helm upgrade dcore-operator helm/distributed-core-operator \
  --set env.OTEL_EXPORTER_OTLP_ENDPOINT=http://tempo-distributor.observability.svc.cluster.local:4317 \
  --set env.OTEL_SERVICE_NAME=dcore-operator
```

The operator and node-bootstrap will detect the env var and start exporting
spans to Tempo (or Jaeger if OTLP is configured there).

## TraceQL query examples (Tempo)

```
# All spans from the WorkloadController
{ resource.service.name = "dcore-operator" && span.reconciler = "WorkloadController" }

# Slow reconciles (>500ms)
{ resource.service.name = "dcore-operator" && duration > 500ms }

# Failed reconciles
{ resource.service.name = "dcore-operator" && status = error }
```
