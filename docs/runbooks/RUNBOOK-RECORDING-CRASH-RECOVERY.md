# RUNBOOK — Recording Crash Recovery

**Pages that land here:**
- `RecordingCrashRateHigh` — `rate(lvs_recording_orphan_adopted_total[5m]) / clamp_min(rate(sfu_recording_started_total[5m]), 0.001) > 0.01` for 5m

**What it means:** More than 1% of recording sessions are being adopted
by the sibling-pod sweeper as `failed:incomplete` (crash recovery). This
means pods are dying mid-recording faster than the normal pod-restart
budget accounts for. In user terms: "I was recording and the recording
shows as failed with no playback URL," or "recordings are missing the
last N seconds."

**Feature gate:** This path is only active when
`RECORDING_CRASH_RECOVERY_ENABLED=true`. If the flag is `false`, no
sweeper runs and no `lvs_recording_orphan_adopted_total` metric is emitted.
Check the flag first before following this runbook.

---

## Symptom

- Recordings appear in `GET /:arn/recordings` with `state=failed:incomplete`
  and a `crashRecovery: true` field.
- `reason` field is `pod-died`.
- `segments` is an empty array — the partial ffmpeg output is not
  re-muxed by the sweeper (that is `RecordingRepair`'s job, driven
  separately).
- `endedAt` matches the lease expiry timestamp (`leaseExpiredAt`),
  not a real session-end call.

---

## Alert

Recommended PromQL for the Prometheus alerting rule:

```promql
# RecordingCrashRateHigh — page when >1% of recording sessions crash
alert: RecordingCrashRateHigh
expr: |
  rate(lvs_recording_orphan_adopted_total[5m])
  /
  clamp_min(rate(sfu_recording_started_total[5m]), 0.001)
  > 0.01
for: 5m
labels:
  severity: warning
annotations:
  summary: "Recording crash-recovery rate above 1% for 5m"
  description: |
    More than 1% of active recording sessions are being adopted as
    failed:incomplete. Indicates pod instability or ffmpeg crashes
    happening faster than normal error-budget allows.
  runbook: "docs/runbooks/RUNBOOK-RECORDING-CRASH-RECOVERY.md"
```

Supporting metrics to watch alongside the alert:

```promql
# Orphan adoption rate by reason label
rate(lvs_recording_orphan_adopted_total{reason="pod_died"}[5m])

# Sweeper singleton — is the leader held?
dcore_election_leader{group="recording-sweeper"}

# Pod restarts — correlates with orphan spikes
rate(kube_pod_container_status_restarts_total{container="sfu"}[5m])
```

---

## Diagnose

### 1. Confirm the flag is on

```bash
kubectl -n live-streaming exec sfu-0 -- \
  printenv RECORDING_CRASH_RECOVERY_ENABLED
# Must be "true" for the sweeper to run.
```

If the flag is `false`, no sweeper is running and no orphans are
adopted. The alert will not fire. If you see `failed:incomplete`
records without `crashRecovery: true`, that is a different code path —
see `RUNBOOK-RECORDING-FINALIZE.md`.

### 2. Check the orphan adoption metric

```promql
# Adoption rate over last 30m
sum by (reason) (rate(lvs_recording_orphan_adopted_total[5m]))
```

A sustained non-zero rate with `reason="pod_died"` means pods are
being killed mid-recording. A spike followed by zero means a one-time
pod eviction that self-healed.

### 3. Check sweeper liveness (singleton election)

The sweeper runs leader-elected via `LeasedKVLock` under group key
`recording-sweeper`. If no pod holds the lease, no orphans are adopted
— recordings stay in limbo indefinitely.

```promql
dcore_election_leader{group="recording-sweeper"}
```

A value of `0` for 5+ minutes is a P1: recordings that crash while the
sweeper is down will never be marked `failed:incomplete` and will appear
stuck in `state=active` forever in the recordings list.

Correlate with pod logs:

```bash
kubectl logs -n live-streaming -l app=sfu --tail=5000 \
  | jq -c 'select(.subsystem=="recording-sweeper") | {pod:.node_id, msg, count}'
```

Look for:
- `"recording sweeper started"` — the leader pod started its tick loop.
- `"recording sweeper found orphaned sessions"` — orphans were found
  (`.count` tells you how many).
- `"recording orphan adopted — failed:incomplete record persisted"` —
  successful adoption with `arn` and `lastKnownPodId`.
- `"sweep tick failed"` or `"listOrphaned scan failed"` — sweeper is
  running but hitting Redis errors.

### 4. Inspect Redis state for orphaned sessions

```bash
# List all active-session lease keys
kubectl exec -n live-streaming deploy/redis -- \
  redis-cli KEYS 'recording:active:*'

# Inspect a specific session's lease payload
kubectl exec -n live-streaming deploy/redis -- \
  redis-cli GET 'recording:active:<sessionId>'
# Returns: {"nodeId":"sfu-2","boot":"...","arn":"arn:...","startedAt":"...","leaseUntil":<ms>}

```

The lease is the `leaseUntil` field (ms since the epoch), renewed every 10s and
30s ahead while the recording runs. The key itself stays for 7 days so a lapsed
lease can still be found; its PTTL says nothing about the lease. A key whose
`leaseUntil` is more than 90s in the past means the sweeper has not run (or the
election is vacant).

### 5. Inspect adopted records in the recordings list

```bash
ARN="arn:lvs:..."   # replace with the channel ARN
kubectl exec -n live-streaming deploy/redis -- \
  redis-cli LRANGE "recordings:$ARN" 0 -1 \
  | jq -s '.[] | fromjson | select(.crashRecovery == true) | {recordingId, state, reason, lastKnownPodId, startedAt, endedAt}'
```

---

## Triage

### Case A — Pod instability (node/kubelet issue)

**Indicators:**
- Orphan spikes correlate with pod OOMKills or node NotReady events.
- `kube_pod_container_status_restarts_total{container="sfu"}` is
  incrementing faster than normal.
- Multiple affected ARNs pointing to the same `lastKnownPodId`.

**Action:**
1. Identify the unstable node:
   ```bash
   kubectl get nodes -o wide
   kubectl describe node <node-name> | grep -A10 Conditions
   ```
2. Cordon the node to stop new pods scheduling there:
   ```bash
   kubectl cordon <node-name>
   ```
3. Drain SFU pods off the node gracefully (use pod-drain runbook —
   see Related Runbooks):
   ```bash
   kubectl drain <node-name> --ignore-daemonsets --delete-emptydir-data \
     --pod-selector app=sfu --grace-period=45
   ```
4. File a node-stability investigation with the infra team.

### Case B — ffmpeg process crashing mid-recording (codec issue)

**Indicators:**
- `lastKnownPodId` varies across failed recordings — no single pod
  responsible.
- Pod is still Running but recordings on it are being swept.
- Sweeper log shows a pod whose `nodeId` is absent from `aliveNodeIds`
  even though `kubectl get pod` shows it running.

**Action:**
1. Check ffmpeg exit codes and stderr in pod logs:
   ```bash
   kubectl logs -n live-streaming <pod-name> --tail=10000 \
     | jq 'select(.msg | test("ffmpeg.*exit|recording.*ffmpeg")) | {arn, code, signal, stderr}'
   ```
2. Check for codec/bitrate issues in the recording configuration:
   ```bash
   # List recent recording configs on the affected channel
   kubectl exec -n live-streaming deploy/redis -- \
     redis-cli HGETALL "channel:<arn>"
   ```
3. If `composePerPeer` is enabled and the xstack layout is failing,
   disable it temporarily via the admin API:
   ```bash
   kubectl exec -n live-streaming $WCLI -- \
     curl -sS -X PATCH \
     "http://<sfu-ip>:3001/api/channels/<arn-enc>/recording-config" \
     -H 'Content-Type: application/json' \
     -H "Authorization: Bearer $ADMIN_TOKEN" \
     -d '{"composePerPeer":false}'
   ```

### Case C — Sweeper election vacant

**Indicators:**
- `dcore_election_leader{group="recording-sweeper"} == 0` for 5m.
- No pod log shows `"recording sweeper started"` recently.
- `recording:active:*` keys accumulate without being DELed.

**Action:**
1. Check Redis reachability (same as for `SingletonLeaderMissing` in
   `RUNBOOK-RECORDING-FINALIZE.md`).
2. Restart one SFU pod to force a fresh election attempt:
   ```bash
   kubectl rollout restart statefulset/sfu -n live-streaming
   # Wait for rollout, then re-check the metric.
   sleep 30
   kubectl logs -n live-streaming -l app=sfu --tail=500 \
     | jq 'select(.subsystem=="recording-sweeper" and .msg=="recording sweeper started")'
   ```
3. If election still vacant after restart, check `src/cluster/singletons.js`
   for the `recording-sweeper` registration — the sweeper may not be
   registered with `SingletonManager` (configuration drift).

---

## Remediation steps

| Scenario | Immediate action | Escalate if |
|---|---|---|
| One-time pod eviction, sweeper healthy | Monitor — sweeper auto-adopts orphans within 60s. No action. | Metric doesn't clear after 2m. |
| Persistent pod OOMKills on a single node | Cordon + drain the node (Case A). | Node won't drain or keeps crashing new pods. |
| ffmpeg crashes reproducibly on specific channel config | Disable `composePerPeer` (Case B). | Crashes persist after disabling compose. |
| Sweeper election vacant | Rollout restart sfu sts (Case C). | Election still vacant 5m post-restart. |
| Redis connectivity lost | Page the storage on-call. Sweeper and heartbeats both depend on Redis. | Redis unavailable >5m. |
| All pods affected simultaneously | P1 — page infra + SFU on-call. This is a cluster-level incident. | Any pod affected >10m. |

---

## Verify recovery

After taking remediation action, confirm the sweeper is healthy:

```bash
# 1. Election is held
kubectl exec -n live-streaming deploy/redis -- \
  redis-cli GET "singleton:recording-sweeper"
# Should print a nodeId; empty means no leader.

# 2. Sweeper log shows healthy ticks
kubectl logs -n live-streaming -l app=sfu --tail=2000 \
  | jq 'select(.subsystem=="recording-sweeper") | {pod:.node_id, msg}' \
  | tail -10

# 3. No recording:active:* record with a lapsed lease
kubectl exec -n live-streaming deploy/redis -- \
  redis-cli KEYS 'recording:active:*'
# Should be empty (or only records whose leaseUntil is in the future).

# 4. Orphan adoption metric has cleared
# (PromQL — run in Grafana or via promtool)
# rate(lvs_recording_orphan_adopted_total[5m]) == 0

# 5. New recordings finalize normally
# Start a short test recording on the channel and confirm
# GET /:arn/recordings returns state=completed (not failed:incomplete).
```

---

## Escalation matrix

| On-call | Contact when |
|---|---|
| SFU owner | Sweeper election vacant >5m after restart; ffmpeg crash pattern spanning >3 channels. |
| Infra / k8s | Node instability; pod evictions; OOMKills not explainable by workload. |
| Storage (Redis) | Redis unavailable; PTTL commands timing out; leasestore write errors. |
| Recording pipeline | `RecordingRepair` not processing partial containers; `failed:incomplete` records accumulating without repair. |

---

## Related metrics

- `lvs_recording_orphan_adopted_total{reason}` — counter, adopted orphans by reason
- `sfu_recording_started_total` — denominator for crash-rate ratio
- `dcore_election_leader{group="recording-sweeper"}` — sweeper election liveness
- `dcore_election_leader{group="recording-gc"}` — GC singleton (see RUNBOOK-RECORDING-FINALIZE.md)
- `kube_pod_container_status_restarts_total{container="sfu"}` — pod stability signal

## Related runbooks

- `RUNBOOK-RECORDING-FINALIZE.md` — finalize slow / upload failures / singleton leader missing
- `RUNBOOK-POD-DRAIN.md` — graceful pod drain without dropping active recordings
- `RUNBOOK-RECORDING-NOT-PLAYABLE.md` — post-finalize playback 404 triage

**MTTR target:** 60s from page to first adopted orphan (sweeper design
guarantee). 5 minutes from page to named root cause.
