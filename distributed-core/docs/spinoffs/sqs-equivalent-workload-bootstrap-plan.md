# sqs-equivalent: bootstrap-as-Workload from day one — skeleton PR plan

**Status:** Planning doc — repo does not exist yet. This is the starter
chart plan for when the operator creates the sqs-equivalent repo.

**References:**
- `docs/spinoffs/sqs-equivalent-v0.1-design.md` — full design
- `docs/patterns/cross-repo-hot-reload.md` — Tilt live_update recipe
- distributed-core Helm charts in `helm/` — patterns to copy

---

## What this means

"Bootstrap-as-Workload from day one" means the sqs-equivalent service
deploys itself as a `distributed-core.dev/v1alpha1 Workload` CR from its
very first commit, rather than shipping a plain Deployment and migrating
later.

Benefits:
- The distributed-core operator manages lifecycle (restarts, scaling, HA).
- HPA/ScalingPolicy integration works immediately.
- The dashboard's Workloads page shows sqs-equivalent out of the box.
- No migration debt.

---

## Starter Helm chart structure

Copy the `helm/distributed-core-dashboard` chart as the base and trim:

```
sqs-equivalent/
  helm/
    sqs-equivalent/
      Chart.yaml             # name: sqs-equivalent, version: 0.1.0
      values.yaml            # see below
      templates/
        workload.yaml        # Workload CR (see below)
        service.yaml         # ClusterIP Service for gRPC + HTTP
        configmap.yaml       # runtime config
        serviceaccount.yaml  # minimal SA
        rbac.yaml            # role to list/watch Workload CRs (optional)
```

### `templates/workload.yaml`

```yaml
apiVersion: distributed-core.dev/v1alpha1
kind: Workload
metadata:
  name: {{ .Release.Name }}
  labels:
    {{- include "sqs-equivalent.labels" . | nindent 4 }}
spec:
  kind: stateful
  replicas: {{ .Values.replicaCount }}
  image: "{{ .Values.image.repository }}:{{ .Values.image.tag }}"
  ports:
    - name: http
      containerPort: {{ .Values.service.httpPort }}
    - name: grpc
      containerPort: {{ .Values.service.grpcPort }}
  resources:
    {{- toYaml .Values.resources | nindent 4 }}
  placement:
    zoneSpread: {{ .Values.placement.zoneSpread }}
    antiAffinity: {{ .Values.placement.antiAffinity }}
  env:
    - name: SQS_HTTP_PORT
      value: "{{ .Values.service.httpPort }}"
    - name: DCORE_SEED_NODES
      value: "{{ .Values.dcoreSeedNodes }}"
```

### `values.yaml` (key fields)

```yaml
replicaCount: 1
image:
  repository: sqs-equivalent
  tag: latest
service:
  httpPort: 9200
  grpcPort: 9201
dcoreSeedNodes: ""          # set to the distributed-core headless service FQDN
placement:
  zoneSpread: true
  antiAffinity: soft
resources:
  requests: { cpu: "100m", memory: "128Mi" }
  limits:   { cpu: "500m", memory: "512Mi" }
```

---

## Tiltfile wiring

```python
# sqs-equivalent/Tiltfile
load('ext://namespace', 'namespace_create')

# 1. distributed-core live reload (see docs/patterns/cross-repo-hot-reload.md)
local_resource(
    'dc-build',
    cmd='cd ../distributed-core && npx tsc',
    deps=['../distributed-core/src'],
    labels=['build'],
)

# 2. Build sqs-equivalent image
docker_build(
    'sqs-equivalent',
    '.',
    live_update=[
        sync('../distributed-core/dist', '/app/node_modules/distributed-core/dist'),
    ],
)

# 3. Render Workload CR + Service via Helm
k8s_yaml(helm('./helm/sqs-equivalent', name='sqs-eq', values=['./helm/sqs-equivalent/values.yaml']))

k8s_resource(
    'sqs-eq',
    port_forwards=['9200:9200', '9201:9201'],
    resource_deps=['dc-build'],
    labels=['sqs-equivalent'],
)
```

---

## Day-1 PR checklist

- [ ] Repo created: `sqs-equivalent`
- [ ] `helm/sqs-equivalent/` chart scaffolded (copy from distributed-core-dashboard)
- [ ] `Workload` CR template wired (kind=stateful)
- [ ] `Service` template: ClusterIP, ports 9200 (HTTP) + 9201 (gRPC)
- [ ] `Tiltfile` with dc-build + live_update + k8s_yaml(helm(...))
- [ ] `values.yaml` with dcoreSeedNodes placeholder
- [ ] README: cross-namespace FQDN documented
  (`sqs-equivalent.sqs-equivalent.svc.cluster.local:9200`)
- [ ] Filed follow-up tasks: websocket-gateway + live-video-streaming FQDN updates

---

## Cross-namespace FQDN

When the sqs-equivalent namespace convention is set:

```
http://sqs-equivalent.<namespace>.svc.cluster.local:9200
grpc://sqs-equivalent.<namespace>.svc.cluster.local:9201
```

Consumers must update their config to use the FQDN. File follow-up tasks
to the `websocket-gateway` and `live-video-streaming` agents once the
namespace is confirmed.

---

## When to act on this plan

Do not implement until:
1. The `sqs-equivalent` repo is created.
2. The operator decision is made (see `sqs-equivalent-v0.1-design.md`
   operator-decision-points section).
3. The `distributed-core` Workload CRD is stable (≥ v1beta1).
