# RUNBOOK — Pod drain / mediasoup worker restart

**Pages that land here:**
- `MediasoupWorkerRestarting` — `rate(lvs_worker_restart_total[5m]) > 0` for 2m

**What it means:** A mediasoup worker process on the affected SFU pod has been
restarting. During a restart window all producers and consumers on that worker
are torn down — users experience dropped publisher sessions or black viewer
tiles. The `WorkerPool` manager attempts to redistribute transports to surviving
workers, but new media must be re-established by clients.

---

## Triage path A — MediasoupWorkerRestarting

### 1. Confirm which pod and how many restarts

```promql
# Restart rate per pod over last 15m
sum by (pod) (rate(lvs_worker_restart_total[5m]))
```

```bash
kubectl logs -n live-streaming -l app=sfu --tail=2000 \
  | jq 'select(.subsystem=="worker-pool") | {pod:.node_id, msg, workerId, reason}'
```

Look for `"worker died"` or `"worker restarting"` log lines. The `reason`
field distinguishes:
- `"oom"` — worker hit the V8 heap limit; the pod needs a higher memory limit
  or fewer concurrent sessions.
- `"exit_code"` with a non-zero code — native mediasoup crash. Pull a coredump
  if configured.
- `"signal"` — worker was sent a signal externally (e.g., SIGKILL from OOM
  killer at the container level). Check `kubectl describe pod <pod>` for
  `OOMKilled: true`.

### 2. Check if the pod should be cordoned

If restarts are continuous (rate > 0 for >5m), the pod is unhealthy and
should be drained before new sessions are routed to it.

**Check active sessions before draining:**

```bash
# Count active recordings on the pod — do NOT drain if > 0
kubectl exec -n live-streaming <pod-name> -- \
  curl -s http://localhost:3001/api/admin/recordings | jq 'length'
```

**Check active transports:**

```bash
kubectl exec -n live-streaming <pod-name> -- \
  curl -s http://localhost:3001/api/debug/state | jq '.transportCount'
```

### 3. Cordon and drain the pod

```bash
# Cordon the node — prevents new pods being scheduled on this node
kubectl cordon <node-name>

# Initiate pod drain (respects preStop hook + DRAIN_TIMEOUT_MS)
kubectl delete pod -n live-streaming <pod-name>

# Confirm replacement pod is Running
kubectl get pods -n live-streaming -w
```

The `preStop` hook in `k8s/base/sfu.yaml` calls `POST /api/admin/drain` on the
pod before sending SIGTERM. The pod will:
1. Stop accepting new WHIP/WHEP requests (returns 503 + Retry-After: 15).
2. Wait up to `DRAIN_TIMEOUT_MS` (default 30s) for in-flight sessions to close.
3. Allow active recordings to finalize before exiting.

**Do NOT force-kill (`--force --grace-period=0`) a pod with active
recordings.** Force-kill truncates recordings mid-stream (hub#1275). If you
must kill urgently, accept the truncation and file a hub task.

### 4. Escalation path

| Condition | Action |
|---|---|
| Single worker restart, then stable | No action — workers auto-restart up to `MAX_WORKER_RESTARTS`. Monitor. |
| Continuous restart loop (>3 restarts/pod) | Cordon + drain. Scale out to compensate. |
| OOMKilled at container level | Raise memory limit in `k8s/overlays/ec2/sfu-env-patch.yaml` (target 1 GiB). Set `NODE_OPTIONS=--max-old-space-size=768`. |
| All pods restarting | Check for a code regression in recent deploy. Rollback: `kubectl rollout undo statefulset/sfu -n live-streaming`. |

---

## Tuning reference

| Env var | Default | Notes |
|---|---|---|
| `DRAIN_TIMEOUT_MS` | `30000` | Time given to in-flight sessions before SIGTERM is honored |
| `MEDIASOUP_WORKERS` | `os.cpus().length` | Pin to `2` on shared-CPU EC2 nodes to avoid worker proliferation |
| `NODE_OPTIONS` | _(none)_ | Set `--max-old-space-size=768` for 1 GiB container limit |

---

## Related metrics

- `lvs_worker_restart_total` — counter, incremented on each WorkerPool restart
- `sfu_pod_transport_count` — admission gate utilization (are workers overloaded?)
- `sfu_recording_active` — live recording count (do NOT drain if > 0)
- `sfu_whip_duration_seconds_count{outcome}` — WHIP success rate (did the restart cause publisher failures?)

## Related runbooks

- `RUNBOOK-ADMISSION-GATE-SATURATED.md` — pod at capacity triage
- `RUNBOOK-RECORDING-FINALIZE.md` — if recordings are mid-flight during drain
- `RUNBOOK-WHIP-SUCCESS-RATE-LOW.md` — if the worker restart caused a WHIP failure spike

**MTTR target:** 3 minutes from page to cordon decision.
