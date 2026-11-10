# RUNBOOK — Pod Drain Without Dropping Active Sessions

**Use this when:** rolling restart, k8s node eviction, manual
`kubectl drain`, or any scenario where you need a pod to vacate
gracefully without truncating recordings or forcing viewer
reconnects.

Also covers mediasoup worker restarts that require cordoning:

- `MediasoupWorkerRestarting` — `rate(lvs_worker_restart_total[5m]) > 0` for 2m

**MTTR target:** 5 minutes from decision to confirmed clean drain.

---

## How the drain pipeline works

The drain budget is defined in `k8s/base/sfu.yaml`:

```
Total: 5s preStop + 20s recording-drain + 8s teardown + 7s margin = 40s
terminationGracePeriodSeconds: 45
```

### Phase 1 — preStop hook (0–5s)

k8s calls the `preStop` lifecycle hook before sending SIGTERM. The
hook does two things:

```sh
# From k8s/base/sfu.yaml spec.containers[0].lifecycle.preStop
curl -sfX POST \
  -H "Authorization: Bearer ${ADMIN_TOKEN}" \
  http://localhost:3001/api/admin/lifecycle/drain
sleep 5
```

1. **`POST /api/admin/lifecycle/drain`** calls `lifecycle.markDraining()`
   (`src/cluster/lifecycle.js`). This flips `state.draining = true`
   immediately. WHIP and WHEP handlers both check `lifecycle.isDraining()`
   on entry and return `503 Service Unavailable` for any new session
   requests, pushing clients to other pods.

2. **`sleep 5`** gives kube-proxy and the load balancer ~5s to
   propagate the endpoint removal and stop routing new connections to
   this pod. Existing sessions are not affected — only new WHIP/WHEP
   POSTs are blocked.

After `sleep 5` completes, k8s sends **SIGTERM**.

### Phase 2 — SIGTERM handler (5–25s)

`server.js` catches SIGTERM and calls `gracefulShutdown()` from
`src/cluster/lifecycle.js`. The sequence is:

1. **Release channel ownership claims** — `ownership.releaseAll()` and
   `channelRouter.releaseAll()` drop every `channel:owner:<arn>` lease
   so peers stop forwarding ARN-scoped requests to this pod immediately
   (instead of waiting 6s for FailureDetector's deadTimeout).

2. **Signal cluster leave** — `cluster.clusterManager.signalLeaving()`
   sends an explicit gossip departure event. Peers update their
   membership within ~1s.

3. **Wait for active recordings to drain** — polls
   `RecordingManager.activeCount()` every 500ms until the count drops
   to 0, or until `DRAIN_TIMEOUT_MS` elapses (default: 20000ms, 20s).
   This gives ffmpeg time to flush its trailing MP4 fragment.

4. **Tear down singletons, mesh, and Redis connections** in the order
   defined in `App.shutdown()` (`src/app.js`).

### Phase 3 — force-exit safety net (25–40s)

`server.js` sets a hard deadline at `drainBudget + 8s` using a
`setTimeout` with `process.exit(1)`. If `gracefulShutdown()` has
not returned by then, the process is force-killed. This prevents a
stuck ffmpeg from blocking pod turnover indefinitely.

k8s sends **SIGKILL** at `terminationGracePeriodSeconds: 45` as the
absolute backstop.

---

## Tuning `DRAIN_TIMEOUT_MS`

| Scenario | Recommended value |
|---|---|
| Short hangout recordings (< 5 min) | 20000 ms (default) |
| Long-form broadcast recordings (> 30 min) | 60000 ms |
| Screen-share only (no recording) | 5000 ms |

Set via the `sfu-env-patch.yaml` overlay:

```yaml
# k8s/overlays/ec2/sfu-env-patch.yaml
- name: DRAIN_TIMEOUT_MS
  value: "60000"
```

**Also update `terminationGracePeriodSeconds`** in `k8s/base/sfu.yaml`
to cover the new budget:

```
terminationGracePeriodSeconds = 5 (preStop) + DRAIN_TIMEOUT_MS/1000 + 13 (teardown+margin)
```

For `DRAIN_TIMEOUT_MS=60000`: `terminationGracePeriodSeconds: 78`.

If `terminationGracePeriodSeconds` is smaller than the real drain
budget, k8s sends SIGKILL mid-flush and recordings will be truncated.

---

## Triage path A — Standard cordon procedure (rolling restart / node eviction)

This is the safe path. It blocks new sessions on the pod before k8s
begins the termination sequence.

```sh
# 1. Identify the pod to drain
kubectl get pods -n live-video-streaming -l app=lvs -o wide

# 2. Check how many active recordings the pod has before touching it
kubectl exec -n live-video-streaming <pod-name> -- \
  curl -sf http://localhost:3001/api/debug/state \
  | jq '.recordings.activeSessions | length'
# Or from outside the pod (auth required):
curl -sH "Authorization: Bearer $ADMIN_TOKEN" \
  http://<pod-ip>:3001/api/debug/state | jq '.recordings.activeSessions | length'
```

If `activeSessions | length` is > 0, wait for recordings to finish or
use the force-drain procedure below. Otherwise:

```sh
# 3. Pre-mark the pod as draining (optional, gives extra LB-rotation time)
curl -sfX POST \
  -H "Authorization: Bearer $ADMIN_TOKEN" \
  http://<pod-ip>:3001/api/admin/lifecycle/drain

# 4. Cordon the node (prevents new pods being scheduled here)
kubectl cordon <node-name>

# 5. Delete the pod — k8s triggers the preStop hook, then SIGTERM
kubectl delete pod <pod-name> -n live-video-streaming
# Or for a full rolling restart:
kubectl rollout restart statefulset/sfu -n live-video-streaming
```

### Mediasoup worker restart — cordon decision table

```promql
# Restart rate per pod over the last 15m
sum by (node_id) (rate(lvs_worker_restart_total[5m]))
```

```sh
kubectl logs -n live-video-streaming -l app=lvs --tail=2000 \
  | jq 'select(.subsystem=="worker-pool") | {node_id, msg, workerId, reason}'
```

| Condition | Action |
|---|---|
| Single worker restart, then stable | No action — workers auto-restart. Monitor for 5m. |
| Continuous restart loop (rate > 0 for >5m) | Cordon + drain. Scale out. |
| `OOMKilled: true` in `kubectl describe pod` | Sizing lives in `k8s/overlays/ec2/sfu-resources-patch.yaml` (3Gi limit, `--max-old-space-size=768`, 2 workers). Raise the memory limit there; keep the heap cap well under it. |
| All pods restarting | Check for regression in last deploy. Rollback: `kubectl rollout undo statefulset/sfu -n live-video-streaming`. |

---

## Triage path B — Recording-active countdown

Before draining a pod that holds active recordings, confirm the
countdown is moving:

```sh
# Watch activeCount drop in real-time via Prometheus (scrape interval ~15s)
watch -n 15 'curl -sf http://<pod-ip>:9090/metrics | grep sfu_recording_active'

# Or tail the drain log directly
kubectl logs -f -n live-video-streaming <pod-name> \
  | jq -c 'select(.subsystem == "lifecycle")'
```

The lifecycle module logs a `drain complete` structured event when
polling ends:

```json
{
  "subsystem": "lifecycle",
  "msg": "drain complete",
  "durationMs": 4200,
  "released": 3,
  "recordingsRemaining": 0,
  "timedOut": false
}
```

- `timedOut: false` + `recordingsRemaining: 0` — clean drain.
- `timedOut: true` + `recordingsRemaining: N` — ffmpeg(s) didn't
  flush in time; recording files may be truncated. See the
  force-drain procedure below.
- `released: 0` and you expected > 0 — ownership release failed;
  check Redis connectivity.

**Do NOT force-kill (`--force --grace-period=0`) a pod with active
recordings.** Force-kill truncates recordings mid-stream. If you
must kill urgently, accept the truncation and file a hub task.

---

## Manual force-drain (active recordings exceed SIGTERM timeout)

Use this when a recording has been running for hours and you cannot
wait for the default 20s flush window, OR when a drain attempt timed
out and left stranded ffmpeg processes.

### Option A — Extend the timeout and restart

Patch `DRAIN_TIMEOUT_MS` in the env overlay and do a rolling restart.
The new pods pick up the longer budget. This is the clean path when
the pod has not yet been SIGTERM'd.

### Option B — Stop recordings first, then drain

```sh
# List arns with active recordings on this pod
curl -sH "Authorization: Bearer $ADMIN_TOKEN" \
  http://<pod-ip>:3001/api/debug/state \
  | jq -r '.recordings.activeSessions[].arn'

# Stop each recording via the API (triggers ffmpeg flush + finalize)
for arn in $(curl -sH "Authorization: Bearer $ADMIN_TOKEN" \
  http://<pod-ip>:3001/api/debug/state \
  | jq -r '.recordings.activeSessions[].arn'); do
  curl -sfX DELETE \
    -H "Authorization: Bearer $ADMIN_TOKEN" \
    "http://<pod-ip>:3001/api/channels/$arn/recording"
  echo "stopped $arn"
done

# Wait for activeCount to reach 0 (should be < 5s after stopRecording)
until [ "$(curl -sf http://<pod-ip>:3001/api/debug/state \
  | jq '.recordings.activeSessions | length')" = "0" ]; do sleep 1; done
echo "all recordings stopped"

# Now delete the pod — drain will complete immediately
kubectl delete pod <pod-name> -n live-video-streaming
```

### Option C — Force-kill orphaned ffmpeg (last resort)

If `stopRecording()` itself is stuck (ffmpeg not responding to SIGTERM),
identify and kill the ffmpeg PIDs from inside the pod:

```sh
kubectl exec -n live-video-streaming <pod-name> -- \
  curl -sf http://localhost:3001/api/debug/state \
  | jq '.recordings.activeSessions[] | {arn, pid: .ffmpegPid}'

kubectl exec -n live-video-streaming <pod-name> -- kill -9 <pid>
```

After killing orphan ffmpeg processes, recording files will be truncated
at the last completed MP4 fragment. File a hub task; this is a recording
defect.

---

## Verifying drain completed cleanly

### 1. No stranded sessions in metrics

```promql
# Should drop to 0 within terminationGracePeriodSeconds
sfu_active_transports{node_id="<pod-name>"}

# Recording count — should be 0
sfu_recording_active{node_id="<pod-name>"}
```

Both gauges are process-local and will disappear from Prometheus once
the pod exits. If they remain non-zero after the pod shows `Terminating`,
the pod is stuck in the grace window — check for a deadlocked ffmpeg
or a hung `gracefulShutdown()` step in the logs.

### 2. Ownership released

```sh
# No channel:owner keys should point at the drained pod
redis-cli KEYS "channel:owner:*" \
  | xargs -I{} redis-cli GET {} \
  | grep "<pod-name>"
# Should produce no output
```

### 3. Viewer-set entries cleaned up

```sh
# After the pod exits, its entries should have expired from all viewer-sets
redis-cli SCAN 0 MATCH "lvs:room-viewers:*" COUNT 100 \
  | tail -n +2 \
  | xargs -I{} sh -c 'redis-cli SMEMBERS {} | grep -q "<pod-name>" && echo {}'
# Should produce no output within ttlSec (default 60s after last refresh)
```

If tombstones linger beyond `ttlSec * 2` (default 120s), the
room-membership-sweeper may have lost its singleton election. Check:

```promql
dcore_election_leader{group="room-membership-sweeper"}
# Should be 1 on exactly one pod
```

### 4. Drain log confirmation

```sh
kubectl logs -n live-video-streaming <pod-name> \
  | jq -c 'select(.msg == "drain complete")'
```

A `drain complete` log with `timedOut: false` is the authoritative
signal that the drain pipeline ran to completion before process exit.

### 5. No residual cluster membership

After the pod's FailureDetector TTL expires (~6s with `signalLeaving`
having fired, up to ~30s without it), the pod should be absent from
the peer load gossip ZSET:

```sh
redis-cli ZRANGE "lvs:peer-load" 0 -1 WITHSCORES | grep "<pod-name>"
# Should produce no output after ~10s
```

---

## Tuning reference

| Env var | Default | Notes |
|---|---|---|
| `DRAIN_TIMEOUT_MS` | `20000` | Max ms to wait for `RecordingManager.activeCount() == 0` during SIGTERM |
| `MEDIASOUP_WORKERS` | `os.cpus().length` | Pin to `2` on shared-CPU EC2 nodes to avoid worker proliferation |
| `NODE_OPTIONS` | base: `--max-old-space-size=512` | ec2 sets `--max-old-space-size=768` against a 3Gi container memory limit (`sfu-resources-patch.yaml`) |

---

## Related metrics

- `lvs_worker_restart_total` — counter, incremented on each WorkerPool restart
- `sfu_pod_transport_count` — admission gate utilization
- `sfu_recording_active` — live recording count (do not drain if > 0 without stopping first)
- `sfu_active_transports{type}` — breakdown of producer/consumer/pipe/plain-recording transports
- `sfu_whip_duration_seconds_count{outcome}` — WHIP success rate (did the restart cause publisher failures?)
- `dcore_election_leader{group="room-membership-sweeper"}` — sweeper singleton health

## Related runbooks

- `RUNBOOK-ADMISSION-GATE-SATURATED.md` — pod at capacity triage
- `RUNBOOK-FANOUT-SKEW.md` — if fan-out skew persists after drain (viewers on remaining pods didn't re-wire)
- `RUNBOOK-HLS-SEGMENTS-NOT-ROLLING.md` — if an HLS stall is caused by an ffmpeg on a draining pod
- `RUNBOOK-RECORDING-NOT-PLAYABLE.md` — if a recording was truncated by a force-drain and is now 404 on playback
- `RUNBOOK-WHIP-SUCCESS-RATE-LOW.md` — if the worker restart caused a WHIP failure spike

## Related source

- `src/cluster/lifecycle.js` — `gracefulShutdown()`, `markDraining()`, `isDraining()`
- `src/recording/RecordingManager.js:369` — `activeCount()` method
- `k8s/base/sfu.yaml:39-78` — `preStop` hook definition, `terminationGracePeriodSeconds`, and the budget comment
- `src/handlers/api/index.js` — `POST /api/admin/lifecycle/drain` endpoint that the preStop hook calls
