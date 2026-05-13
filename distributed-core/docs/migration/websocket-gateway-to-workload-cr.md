# Migration Plan: websocket-gateway → Workload CR Consumer

> **Type**: Cross-repo migration plan (hub#1600)
> **Audience**: websocket-gateway team
> **Status**: Draft — no code changes required in distributed-core

---

## Background

`websocket-gateway` currently uses the `SidecarAgent` + `ManagedServiceOrchestrator`
pattern to register itself with the distributed-core control plane and
manage its own process lifecycle. Both classes are deprecated as of
v0.15.x (hub#1553) and scheduled for removal at v0.16.x.

The replacement is the **Kubernetes Workload CR** pattern: the gateway
declares itself once via a Helm chart, and the distributed-core operator
manages its Deployment, probes, scaling, and service lifecycle.

---

## What changes

| Before (SidecarAgent) | After (Workload CR) |
|---|---|
| `dcore agent-sidecar` CLI flag in start command | Removed entirely |
| `ProcessManager` handles spawning | kubelet manages container lifecycle |
| `DependencyManager` installs packages at runtime | Dependencies baked into container image |
| `ManagedServiceOrchestrator` starts Redis/SQS | Helm chart deps or `ResourceClaim` CRs |
| WebSocket connection to control plane for health/scale | Kubernetes liveness/readiness probes |

---

## Step-by-step migration

### Step 1 — Add the Helm chart

Create `helm/websocket-gateway/` in the gateway repo following the
shape in `docs/integration/spin-off.md` §1. Minimum required files:

```
helm/websocket-gateway/
  Chart.yaml
  values.yaml
  templates/
    workload.yaml
    service.yaml
```

Use `examples/spin-off-skeleton/` as a copy-paste starting point. Key
substitutions:

- `name: my-service` → `name: websocket-gateway`
- `image.repository`: point to the gateway's registry path
- `owner`: set to the owning team name

### Step 2 — Add OCI image labels to the Dockerfile

```dockerfile
LABEL core.distributed.dev/workload="websocket-gateway"
LABEL core.distributed.dev/api-version="<chart-version>"
LABEL core.distributed.dev/owner="<team-name>"
```

### Step 3 — Expose `/healthz` and `/metrics`

The gateway must expose:

- **`GET /healthz`** on port `8080` — returns `200` when ready, `503`
  during startup or graceful drain. The operator's probe defaults use
  this endpoint (see `docs/integration/spin-off.md` §5).
- **`GET /metrics`** on port `9090` — Prometheus text format with at
  minimum `dc_up` and `dc_build_info`.

If the gateway already has a health endpoint on a different path/port,
override the probe in `workload.yaml`:

```yaml
spec:
  probes:
    readiness:
      httpGet:
        path: /health      # existing path
        port: 3000         # existing port
    liveness:
      httpGet:
        path: /health
        port: 3000
```

### Step 4 — Remove SidecarAgent invocation

Delete or guard the `dcore agent-sidecar` CLI call from the gateway's
start script. The `SidecarAgent` import and all `connect()`/`stop()`
calls should be removed.

If the gateway used `ManagedServiceOrchestrator` for local Redis/SQS,
replace with:

- **Dev**: declare `redis` and/or `sqs` as Helm chart `dependencies`
  pointing to the upstream bitnami charts.
- **Prod**: use `ResourceClaim` CRs (see `docs/integration/spin-off.md`
  §7) so the operator provisions and manages those services.

### Step 5 — Wire the Tiltfile

Add or replace the gateway's `Tiltfile` using the recipe in
`docs/dev/tiltfile-extension.md`. Set `resource_deps` to
`['distributed-core-operator']` so Tilt waits for the operator before
installing the Workload CR.

### Step 6 — Validate

```bash
# Lint the chart
helm lint helm/websocket-gateway/

# Dry-run install against the live cluster
helm install websocket-gateway helm/websocket-gateway/ \
  --namespace distributed-core \
  --dry-run --debug

# Verify the Workload CR was reconciled
kubectl get workloads -n distributed-core
kubectl get deployments -n distributed-core
kubectl describe workload websocket-gateway -n distributed-core

# Confirm probes pass
kubectl get pods -n distributed-core -l core.distributed.dev/workload=websocket-gateway
```

---

## Rollout sequencing

1. Ship the Helm chart + OCI labels + healthz/metrics behind a feature
   flag or in a staging environment first.
2. Run both the old `SidecarAgent` path and the new Workload CR in
   parallel for one release cycle to confirm parity.
3. Remove the `SidecarAgent` invocation once operator-managed pods are
   stable.

The distributed-core v0.16.x deprecation removal does not break
existing running binaries — it only removes the exported TypeScript
classes. The gateway can take its own timeline as long as it migrates
before consuming v0.16.x.

---

## Questions / blockers

Open an issue in the distributed-core repo or ping the `#platform`
channel. Reference this document and hub task #1600.
