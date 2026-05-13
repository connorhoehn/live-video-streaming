# ScalingPolicyController — custom metrics adapter

The `ScalingPolicyController` can trigger HPA scaling on any metric exposed
through the Kubernetes `external.metrics.k8s.io` API group.  This document
describes the required adapter and how to wire it up.

## Why a custom metrics adapter is needed

The built-in HPA only reads `metrics.k8s.io` (CPU/memory from cAdvisor)
and `custom.metrics.k8s.io` (pod/object metrics).  When a `ScalingPolicy`
spec references an application-level metric (queue depth, active connections,
p99 latency) the HPA needs to fetch it from `external.metrics.k8s.io`.

The controller's `scaleRef` target type drives this:

| `spec.trigger.type` | API group | Adapter required |
|---|---|---|
| `cpu` / `memory` | `metrics.k8s.io` | None (built-in) |
| Custom Prometheus metric | `external.metrics.k8s.io` | Prometheus Adapter |
| CloudWatch / Datadog metric | `external.metrics.k8s.io` | Cloud adapter |

## Installing Prometheus Adapter

```sh
helm repo add prometheus-community \
  https://prometheus-community.github.io/helm-charts
helm repo update

helm install prometheus-adapter \
  prometheus-community/prometheus-adapter \
  --namespace monitoring \
  --set prometheus.url=http://prometheus-operated.monitoring.svc.cluster.local \
  --set prometheus.port=9090
```

### Configuring a custom metric rule

Add to the adapter's `rules` ConfigMap (or `--config` values override):

```yaml
# Example: expose dcore_reconcile_queue_depth as an external metric
rules:
  external:
    - seriesQuery: 'dcore_reconcile_queue_depth{namespace!="",pod!=""}'
      resources:
        overrides:
          namespace: {resource: "namespace"}
          pod: {resource: "pod"}
      name:
        matches: "^dcore_(.*)$"
        as: "dcore_${1}"
      metricsQuery: 'avg(<<.Series>>{<<.LabelMatchers>>})'
```

After applying, verify the metric is visible:

```sh
kubectl get --raw \
  "/apis/external.metrics.k8s.io/v1beta1/namespaces/dcore-system/dcore_reconcile_queue_depth"
```

## ScalingPolicy spec example

```yaml
apiVersion: core.distributed.dev/v1alpha1
kind: ScalingPolicy
metadata:
  name: queue-depth-autoscale
  namespace: dcore-system
spec:
  targetRef:
    apiVersion: apps/v1
    kind: StatefulSet
    name: lvs-node
  minReplicas: 2
  maxReplicas: 10
  trigger:
    type: external
    metricName: dcore_reconcile_queue_depth
    targetAverageValue: "50"
  cooldownSeconds: 60
```

## Alternatives

| Adapter | Cloud | Notes |
|---|---|---|
| [KEDA](https://keda.sh) | Agnostic | ScaledObject CRD; many built-in scalers |
| AWS CloudWatch Adapter | AWS | EKS-native |
| GKE Custom Metrics Adapter | GCP | Stackdriver metrics |
| Datadog Cluster Agent | Any | `datadogmetric` CRD |

KEDA is the recommended default for non-CPU/memory autoscaling: it supports
Prometheus, SQS queue depth, Kafka lag, Redis list length, and 50+ other
scalers without writing a custom adapter.
