# Migration guide: `dcore agent-sidecar` → K8s native workload lifecycle

**Hub task:** hub#1638  
**Date:** 2026-05-06  
**Affects:** Any consumer running `dcore agent-sidecar` (or instantiating `SidecarAgent` directly)

---

## What is changing and why

`dcore agent-sidecar` is a deprecated CLI command that connects a running process to the
distributed-core control plane over WebSocket, allowing the control plane to send SCALE,
RESTART, HEALTH_CHECK, and UPDATE_DEPENDENCY commands.

Kubernetes already provides all of these capabilities natively:

| SidecarAgent capability | K8s native equivalent |
|------------------------|----------------------|
| Process lifecycle (start/stop) | Pod / container managed by kubelet |
| Health checking | Liveness, readiness, and startup probes |
| Scaling | HPA via `ScalingPolicy` CR or `kubectl scale` |
| Restart | Rollout restart (`kubectl rollout restart`) |
| Dependency install | Init container |
| Registration with control plane | `Workload` CR watched by WorkloadController |

`SidecarAgent` and `ProcessManager` will be deleted once the `dcore-control-plane` K8s
operator ships (hub#1639). **Stop using them before that deletion lands.**

---

## Migration steps

### Step 1 — Remove `dcore agent-sidecar` from your startup sequence

If you are running `dcore agent-sidecar` as a sidecar process or in a startup script, remove
the call entirely. You do not need a replacement — the kubelet takes over process management.

Before:
```sh
# docker-compose / Procfile / supervisor entry
dcore agent-sidecar
```

After: **delete the entry.** No replacement needed.

If you relied on the agent's `startScript` to launch your app, move that launch command to
your container's `CMD` / `ENTRYPOINT` instead.

---

### Step 2 — Replace `HEALTH_CHECK` handling with kubelet probes

Before, the control plane polled the sidecar for health. Now, define probes in your
`Workload` spec or directly in your Pod/Deployment manifest:

```yaml
# Workload CR (preferred — WorkloadController generates the Pod spec)
spec:
  probes:
    readiness:
      httpGet:
        path: /healthz
        port: 8080
      initialDelaySeconds: 5
      periodSeconds: 10
    liveness:
      tcpSocket:
        port: 8080
      initialDelaySeconds: 15
      periodSeconds: 20
```

Your app must expose `/healthz` (HTTP 200 when ready) or the equivalent TCP port.

---

### Step 3 — Replace `SCALE` handling with a `ScalingPolicy` CR

Before, the control plane sent SCALE messages over the WebSocket channel. Now, create a
`ScalingPolicy` CR that references your `Workload`:

```yaml
apiVersion: distributed-core.dev/v1alpha1
kind: ScalingPolicy
metadata:
  name: my-app-scaling
spec:
  workloadRef:
    name: my-app
  minReplicas: 1
  maxReplicas: 10
  metrics:
    - type: cpu
      target: 70   # percent utilization
```

The WorkloadController reconciles this into an HPA targeting your Deployment/StatefulSet.
No code change in your application is needed.

---

### Step 4 — Replace `RESTART` handling with rollout-restart

Before, the control plane sent RESTART commands to the sidecar agent. Now, restart via:

```sh
kubectl rollout restart deployment/my-app -n <namespace>
```

Or if using GitOps, bump a pod annotation in your Workload spec:
```yaml
spec:
  podAnnotations:
    distributed-core.dev/restart-trigger: "2026-05-06T12:00:00Z"
```

---

### Step 5 — Replace `UPDATE_DEPENDENCY` with an init container

Before, the sidecar agent ran `npm install` / `yarn` / `pnpm install` before starting the
process. Now, use an init container in your Workload spec:

```yaml
spec:
  initContainers:
    - name: install-deps
      image: node:22-alpine
      command: ["npm", "ci", "--production"]
      volumeMounts:
        - name: app
          mountPath: /app
      workingDir: /app
  volumes:
    - name: app
      emptyDir: {}
```

In practice, **bake dependencies into your Docker image** at build time rather than
installing at runtime — it is faster, reproducible, and avoids network flakiness at startup.

---

### Step 6 — Remove `SidecarConfig` environment variables

The following env vars are no longer needed once you've removed the sidecar:

| Variable | Was used for |
|----------|-------------|
| `DCORE_CONTROL_PLANE_URL` | WebSocket control-plane endpoint |
| `DCORE_TOKEN` | Auth token for agent registration |
| `DCORE_AGENT_NAME` | Agent display name in dashboard |
| `DCORE_PROJECT` | Project grouping in dashboard |
| `DCORE_START_SCRIPT` | Script the agent would exec |
| `DCORE_AGENT_VERSION` | Version label for the agent |

Clean these from your `.env`, Helm values, and CI/CD configs.

---

## Internal callers (this repo only)

See `docs/migration/sidecar-agent-callers.md` for the full inventory. Two internal
callers remain:

- `src/cli/commands/agent-sidecar.ts` — deleted in hub#1639
- `test/e2e/controlplane/ControlPlaneLifecycle.e2e.test.ts` — `describe.skip` added in
  hub#1637, full deletion in hub#1639

No external consumer (`websocket-gateway`, `live-video-streaming`) imports `SidecarAgent`
directly; they only reference public exports from `src/index.ts`, which never included it.
