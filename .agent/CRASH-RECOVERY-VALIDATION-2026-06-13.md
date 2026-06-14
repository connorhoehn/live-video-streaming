# Wave 8.7 — Recording Crash Recovery Cluster Validation
**Date:** 2026-06-13  
**Script:** `scripts/validate-crash-recovery.sh` (commit 90d8c56)  
**Cluster:** live-streaming / wave6-fix21  
**Operator:** automated agent run

---

## Result: FAIL (exit 1)

The script exited non-zero. **1 check passed, 1 check failed.** Crash recovery logic was NOT exercised — failure happened at step 1 (rollout).

---

## Per-assertion breakdown

| Step | Assertion | Result | Notes |
|------|-----------|--------|-------|
| 1 | `RECORDING_CRASH_RECOVERY_ENABLED=true` set on sts/sfu | PASS | `kubectl set env` succeeded |
| 1 | Rollout completes within 120s | **FAIL** | Hung — sfu-3 unschedulable (see below) |
| 2–7 | All downstream assertions | NOT REACHED | Script exited after rollout timeout |

---

## Root cause

The script failed before exercising any crash-recovery logic. The blocker is a **pre-existing cluster misconfiguration**, not a bug in the crash recovery code.

### Chain of events

1. **HPA scaled STS to `replicas=4`** roughly 10 hours before this run (visible in HPA events: `FailedGetPodsMetric` for 10h). The custom metrics API (`custom.metrics.k8s.io`) is not registered — `lvs_admission_gate_utilization`, `lvs_active_sessions`, and `lvs_mediasoup_worker_cpu_pct` are all `<unknown>`. With `ScalingActive=False` the HPA cannot recompute the desired count and is stuck at 4.

2. **Anti-affinity prevents sfu-3 from scheduling.** The STS pod spec has:
   ```yaml
   podAntiAffinity:
     requiredDuringSchedulingIgnoredDuringExecution:
       - topologyKey: kubernetes.io/hostname
   ```
   There are exactly 3 worker nodes. sfu-0, sfu-1, sfu-2 occupy one node each. sfu-3 cannot be placed anywhere. Scheduler event confirms: `0/3 nodes are available: 1 Insufficient cpu, 2 node(s) didn't match pod anti-affinity rules`.

3. **StatefulSet RollingUpdate starts from the highest ordinal.** When `kubectl set env` on the STS created a new revision, the controller tried to roll sfu-3 first (new env). sfu-3 enters a create→FailedScheduling→delete loop. sfu-2, sfu-1, sfu-0 remain on the old revision, so `RECORDING_CRASH_RECOVERY_ENABLED=true` is never live on any running pod.

4. **`kubectl rollout status` times out at 120s.** The rollout cannot make progress. Script exits 1.

### Why the crash recovery code IS in wave6-fix21

`bb15835` (feat: RecordingSessionRegistry + sweeper) is an ancestor of `1ec8a83` (deploy: wave6-fix21). The code is present in the deployed image. The feature is not a code gap — it is an infrastructure/HPA gap.

---

## Cluster state at time of failure

```
Nodes:  3 (all Ready)
sfu-0:  Running, Ready — old revision (no RECORDING_CRASH_RECOVERY_ENABLED)
sfu-1:  Running, Ready — old revision
sfu-2:  Running, Ready — old revision
sfu-3:  Pending, FailedScheduling (anti-affinity + CPU)
HPA:    desired=4, ScalingActive=False (custom metrics API offline)
```

The cleanup trap successfully reverted `RECORDING_CRASH_RECOVERY_ENABLED=false` on exit.

---

## Recommended follow-up (file as hub task)

### Blocker: HPA stuck + sfu-3 unschedulable

**Required before re-running validation:**

1. **Fix or disable HPA custom metrics adapter.** Either register the `custom.metrics.k8s.io` adapter (Prometheus adapter pointing at `lvs_admission_gate_utilization` etc.) so HPA can compute desired replicas, OR temporarily set `minReplicas=maxReplicas=3` on the HPA to pin it at 3 until the adapter is healthy.

2. **Scale STS back to 3.** Once HPA is corrected, it will scale back to 3 (no custom metrics → CPU only is at 21%, well below 70% → desired=3). Or force it: `kubectl patch hpa sfu -n live-streaming -p '{"spec":{"minReplicas":3,"maxReplicas":3}}'` temporarily, then restore once metrics adapter is up.

3. **Delete pending sfu-3.** After the STS is at `replicas=3`, delete the pending sfu-3 pod so Kubernetes doesn't keep cycling it.

4. **Re-run validation.** With sfu-0/1/2 running and STS at replicas=3, `kubectl set env` will trigger a clean 3-pod rollout in ~60s and the script will proceed to step 2.

### Hypothesis about Prometheus adapter

The custom metrics API is missing. Likely the `prometheus-adapter` or `metrics-server` custom-metrics extension was never deployed to this cluster, or was removed. The HPA has been failing to get `lvs_admission_gate_utilization` for 10+ hours. This is a separate operational gap from crash recovery — but it must be resolved for the HPA to behave correctly at scale.

---

## Code-level assessment (separate from infra)

The crash recovery code shipped at bb15835 looks correct from source review:
- `RecordingSessionRegistry` at `src/recording/RecordingSessionRegistry.js` — Redis HASH with 30s TTL, pod heartbeat refresh.
- `RecordingSweeper` at `src/workers/recording-sweeper.js` — runs every 30s, finds expired leases, writes `state=failed:incomplete + crashRecovery=true`.
- `lvs_recording_orphan_adopted_total{reason="pod_died"}` metric defined in `src/observability/metrics.js`.
- `RECORDING_CRASH_RECOVERY_ENABLED` gate at `src/app.js:1187`.
- All consistent with what the validation script expects to observe.

No code fixes are needed. The path to green is purely infrastructure: fix HPA → scale to 3 → re-run script.

---

## Re-run command (after infra fix)

```bash
ADMIN_TOKEN=$(kubectl get secret admin-token -n live-streaming -o jsonpath='{.data.token}' | base64 -d) \
NS=live-streaming \
bash scripts/validate-crash-recovery.sh
```
