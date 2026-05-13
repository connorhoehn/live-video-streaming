# Spin-off Workload Contract

> **Audience**: Teams creating a new service that will be managed by the
> distributed-core operator. Read this before touching Helm or Dockerfiles.

A *spin-off* is any repository that registers its workload with the
distributed-core operator via the **Workload CR**. The operator watches
Workload CRs and creates/updates the corresponding Deployment or StatefulSet,
Service, probes, and scaling rules.

---

## 1. Required Helm chart shape

Every spin-off must ship a Helm chart that produces a `Workload` CR when
installed. The chart must live in `helm/<repo-name>/` and contain at minimum:

```
helm/<repo-name>/
  Chart.yaml          # name, version, appVersion
  values.yaml         # image.repository, image.tag, replicas, resources
  templates/
    workload.yaml     # Workload CR (see §2)
    service.yaml      # headless Service for StatefulSet, or ClusterIP
```

**`Chart.yaml` required fields:**

```yaml
apiVersion: v2
name: <repo-name>
version: "0.1.0"         # chart version, SemVer
appVersion: "latest"     # container image tag default
```

**`values.yaml` required fields:**

```yaml
image:
  repository: "<registry>/<repo-name>"
  tag: "latest"
replicas: 1
resources:
  requests:
    cpu: "100m"
    memory: "128Mi"
  limits:
    cpu: "500m"
    memory: "512Mi"
```

---

## 2. Workload CR template

The minimum viable `templates/workload.yaml`:

```yaml
apiVersion: core.distributed.dev/v1alpha1
kind: Workload
metadata:
  name: {{ .Release.Name }}
  namespace: {{ .Release.Namespace }}
  labels:
    core.distributed.dev/workload: {{ .Release.Name }}
    core.distributed.dev/api-version: {{ .Chart.Version | quote }}
    core.distributed.dev/owner: {{ .Values.owner | default "unknown" | quote }}
    app.kubernetes.io/managed-by: {{ .Release.Service }}
spec:
  image: "{{ .Values.image.repository }}:{{ .Values.image.tag }}"
  replicas: {{ .Values.replicas }}
  resources:
    requests:
      cpu: {{ .Values.resources.requests.cpu | quote }}
      memory: {{ .Values.resources.requests.memory | quote }}
    limits:
      cpu: {{ .Values.resources.limits.cpu | quote }}
      memory: {{ .Values.resources.limits.memory | quote }}
  # stateful: true   # uncomment to generate a StatefulSet instead of Deployment
  # storage:         # required when stateful: true
  #   volumeClaimTemplates:
  #     - name: data
  #       size: 10Gi
  #       storageClassName: standard
```

---

## 3. Image label convention

Every container image pushed to the registry **must** carry these OCI labels
(set in `Dockerfile` or build pipeline):

| Label | Required | Example |
|---|---|---|
| `core.distributed.dev/workload` | Yes | `my-service` |
| `core.distributed.dev/api-version` | Yes | `0.3.1` |
| `core.distributed.dev/owner` | Yes | `platform-team` |

Setting them in a `Dockerfile`:

```dockerfile
LABEL core.distributed.dev/workload="my-service"
LABEL core.distributed.dev/api-version="0.3.1"
LABEL core.distributed.dev/owner="platform-team"
```

The operator reads these labels to wire metrics scraping, ownership, and
audit trails. Builds without these labels will be accepted but flagged.

---

## 4. Mandatory `/metrics` endpoint

Every workload **must** expose a `/metrics` endpoint on port `9090` that
serves Prometheus text format produced by `MetricsRegistry.formatPrometheus()`.

**Required gauges/counters** (prefix: `dc_`):

| Metric | Type | Description |
|---|---|---|
| `dc_up` | Gauge | Always 1 while the process is running |
| `dc_build_info` | Gauge | Labels: `version`, `workload`, `owner` |
| `dc_request_total` | Counter | Labelled by `method`, `path`, `status` |
| `dc_request_duration_seconds` | Histogram | p50/p95/p99 latency |

**Minimal Node.js example:**

```typescript
import { MetricsRegistry } from 'distributed-core';
import http from 'http';

const metrics = new MetricsRegistry();
metrics.gauge('dc_up').set(1);

const server = http.createServer((req, res) => {
  if (req.url === '/metrics') {
    res.writeHead(200, { 'Content-Type': 'text/plain; version=0.0.4' });
    res.end(metrics.formatPrometheus());
    return;
  }
  res.writeHead(404);
  res.end();
});
server.listen(9090);
```

---

## 5. Liveness / readiness / startup probes

The operator automatically sets sensible defaults (see `ProbeBuilder`):

- **Readiness**: `HTTP GET /healthz:8080` — fails fast on startup until ready
- **Liveness**: `TCP socket :8080` — avoids false-positives during LLM calls
- **Startup**: `HTTP GET /healthz:8080`, `failureThreshold=30` — 5 min grace for slow boot

**Override in the Workload CR:**

```yaml
spec:
  probes:
    readiness:
      httpGet:
        path: /ready
        port: 8080
    liveness:
      exec:
        command: ["cat", "/tmp/healthy"]
    startup:
      httpGet:
        path: /healthz
        port: 8080
      failureThreshold: 60    # 10 min grace
```

Your `/healthz` endpoint should return `200 OK` when the service is
ready to accept traffic and `503` when it is not.

---

## 6. Application + Workload CRs (optional)

If your service participates in the distributed-core **Application** registry
(visible in the operator dashboard), add an `Application` CR alongside the
Workload:

```yaml
apiVersion: core.distributed.dev/v1alpha1
kind: Application
metadata:
  name: {{ .Release.Name }}
  namespace: {{ .Release.Namespace }}
spec:
  workloads:
    - {{ .Release.Name }}
  owner: {{ .Values.owner | default "unknown" | quote }}
  description: {{ .Values.description | default "" | quote }}
```

---

## 7. Optional: ResourceClaim + AlertRule CRs

**ResourceClaim** — declare managed dependencies (Redis, SQS, etc.):

```yaml
apiVersion: core.distributed.dev/v1alpha1
kind: ResourceClaim
metadata:
  name: {{ .Release.Name }}-redis
spec:
  workload: {{ .Release.Name }}
  type: redis
  tier: standard
```

**AlertRule** — register a Prometheus alert:

```yaml
apiVersion: core.distributed.dev/v1alpha1
kind: AlertRule
metadata:
  name: {{ .Release.Name }}-high-latency
spec:
  workload: {{ .Release.Name }}
  expr: 'histogram_quantile(0.95, dc_request_duration_seconds_bucket{workload="{{ .Release.Name }}"}) > 2'
  for: 5m
  severity: warning
  message: "p95 latency > 2s for {{ .Release.Name }}"
```

---

## 8. Quickstart checklist

- [ ] Helm chart in `helm/<repo-name>/` with `Chart.yaml` + `values.yaml`
- [ ] `templates/workload.yaml` producing a valid `Workload` CR
- [ ] Container image with the three `core.distributed.dev/*` OCI labels
- [ ] `/healthz` endpoint returning `200` / `503`
- [ ] `/metrics` on port `9090` serving `dc_up`, `dc_build_info`, etc.
- [ ] `Tiltfile` that calls `helm()` for your chart (see `docs/dev/tiltfile-extension.md`)

For a copy-pasteable starting point see `examples/spin-off-skeleton/`.
