# videonowandlater: bootstrap-as-Workload from day one — skeleton PR plan

**Status:** Planning doc — repo does not exist yet.
**Note:** videonowandlater is the working name for the video-on-demand /
"watch later" consumer. The consumer repo has not been created.

**References:**
- `docs/spinoffs/sqs-equivalent-workload-bootstrap-plan.md` — same pattern
- `docs/patterns/cross-repo-hot-reload.md` — Tilt live_update recipe

---

## Same shape as sqs-equivalent

The videonowandlater bootstrap follows the same pattern as the
sqs-equivalent plan (`sqs-equivalent-workload-bootstrap-plan.md`).
Key differences:

| Property | sqs-equivalent | videonowandlater |
|---|---|---|
| Kind | `stateful` | `stateless` (no Raft/KV) |
| HTTP port | 9200 | 9300 (TBD) |
| gRPC port | 9201 | 9301 (TBD) |
| Uses ResourceClaim? | yes (Redis queue) | no at v0.1 |
| Depends on dcore | messaging queue | cluster membership |

---

## Starter Helm chart structure

```
videonowandlater/
  helm/
    videonowandlater/
      Chart.yaml
      values.yaml
      templates/
        workload.yaml      # Workload CR, kind=stateless
        service.yaml       # ClusterIP + optional LoadBalancer for ingest
        configmap.yaml
        serviceaccount.yaml
```

### `templates/workload.yaml`

```yaml
apiVersion: distributed-core.dev/v1alpha1
kind: Workload
metadata:
  name: {{ .Release.Name }}
spec:
  kind: stateless
  replicas: {{ .Values.replicaCount }}
  image: "{{ .Values.image.repository }}:{{ .Values.image.tag }}"
  ports:
    - name: http
      containerPort: {{ .Values.service.httpPort }}
  resources:
    {{- toYaml .Values.resources | nindent 4 }}
  placement:
    zoneSpread: false     # stateless; any zone is fine
    antiAffinity: soft
  env:
    - name: VNLAL_PORT
      value: "{{ .Values.service.httpPort }}"
    - name: DCORE_SEED_NODES
      value: "{{ .Values.dcoreSeedNodes }}"
```

---

## Tiltfile wiring

Same structure as sqs-equivalent with updated names:

```python
# videonowandlater/Tiltfile
local_resource(
    'dc-build',
    cmd='cd ../distributed-core && npx tsc',
    deps=['../distributed-core/src'],
    labels=['build'],
)

docker_build(
    'videonowandlater',
    '.',
    live_update=[
        sync('../distributed-core/dist', '/app/node_modules/distributed-core/dist'),
    ],
)

k8s_yaml(helm('./helm/videonowandlater', name='vnlal'))
k8s_resource('vnlal', port_forwards=['9300:9300'], resource_deps=['dc-build'])
```

---

## Day-1 PR checklist

- [ ] Repo created: `videonowandlater` (or confirmed name)
- [ ] `helm/videonowandlater/` chart scaffolded
- [ ] `Workload` CR template (kind=stateless)
- [ ] `Service` template (ClusterIP; add LoadBalancer later for ingest)
- [ ] `Tiltfile` with dc-build live_update
- [ ] `values.yaml` with dcoreSeedNodes placeholder
- [ ] README: FQDN documented
- [ ] Filed follow-up tasks: consumers that need FQDN updates

---

## When to act on this plan

Do not implement until:
1. The videonowandlater repo is created and named.
2. Port assignments are confirmed (9300/9301 are placeholders).
3. The distributed-core Workload CRD is stable (≥ v1beta1).
