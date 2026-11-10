# RUNBOOK — Recording finalize slow / upload failures / singleton leader missing

**Pages that land here:**
- `RecordingFinalizeSlow` — `histogram_quantile(0.95, rate(sfu_recording_finalize_seconds_bucket[5m])) > 120` for 5m
- `RecordingUploadFailureRate` — upload fail ratio > 10% for 5m
- `SingletonLeaderMissing` — `sum by (group) (dcore_election_leader{group=~"recording-gc|channel-reaper"}) < 1` (or the gauge is absent for a group) for 5m

**What it means:** One or more recordings is either: (a) taking >2 minutes from
`stopRecording` invocation to the per-record manifest being persisted, or
(b) failing to upload segments at >10% failure rate, or (c) the background
singleton responsible for GC/reaping has lost its dcore leader lease.

In user terms: "I stopped recording and the playback URL still 404s," "the
recording shows 'processing' forever," or "old recording artefacts are
accumulating in S3."

The histogram covers the full finalize tail — three stages: **compose** →
**upload** → **manifest**. Per-stage log lines (`recording.finalize.stage`)
carry `stage`, `durationMs`, and `outcome`, so on-call can name the failing
stage in one jq pass.

---

## Triage path A — RecordingFinalizeSlow

### 1. Confirm the page is real

```promql
# p95 per pod over the last 30m
histogram_quantile(0.95,
  sum by (node_id, le) (rate(sfu_recording_finalize_seconds_bucket[5m])))
```

If only one pod is elevated, it's a node-level issue (disk I/O, S3 endpoint
distance). If multiple pods are slow simultaneously, look upstream (S3 region
degradation, Redis write latency).

### 2. Name the failing stage

```bash
kubectl logs -n live-streaming -l app=sfu --tail=20000 \
  | jq -c 'select(.msg=="recording.finalize.stage") | {arn, stage, durationMs, outcome}' \
  | jq -s 'group_by(.stage) | map({stage:.[0].stage, p95:(map(.durationMs) | sort | .[((length*95/100)|floor)]), count:length, fails:(map(select(.outcome=="fail")) | length)})'
```

#### Stage = `compose` slow

ffmpeg xstack is CPU-bound or a per-peer input file is corrupted.

```bash
# Check CPU saturation on the affected pod
kubectl top pod -n live-streaming -l app=sfu

# Look for spawn errors
kubectl logs -n live-streaming -l app=sfu --tail=5000 \
  | jq 'select(.msg | test("compose ffmpeg"))'
```

**Mitigate:** Disable `composePerPeer` on the affected channel via the admin
API — the recording still lands as `segments[0].url`. Re-enable when load
subsides. Do NOT kill the pod while a recording is active — it creates a
truncated recording (hub#1275).

#### Stage = `upload` slow

S3 or GCS is throttling or degraded.

```promql
# Per-segment upload latency
histogram_quantile(0.95,
  sum by (destination, le) (rate(sfu_segment_upload_duration_seconds_bucket[5m])))
```

Check the AWS Service Health Dashboard for the relevant S3 region. If the
S3 endpoint is reachable but slow, the recording will eventually self-heal —
the alert auto-clears when the backlog drains. Do not restart pods.

Also check for the cross-pod retry queue ENOENT bug: if another pod is
dequeuing upload retries for files on this pod's local filesystem, every retry
burns silently:

```bash
kubectl logs -n live-streaming -l app=sfu --tail=5000 \
  | jq 'select(.msg | test("ENOENT")) | {pod:.node_id, path:.localPath}'
```

If you see cross-pod `ENOENT` entries, the `recording-upload-retry` queue key
is not namespaced by nodeId (fix tracked as hub#1354).

#### Stage = `manifest` slow

`_persistRecord` is the bottleneck. Likely causes:

```promql
# Redis HSET latency
histogram_quantile(0.95,
  sum by (cmd, le) (rate(redis_command_duration_seconds_bucket{cmd="HSET"}[5m])))

# Webhook delivery failures
rate(sfu_webhook_delivery_total{event="recording.completed", outcome="fail"}[5m])
```

If the integrity probe (`probeAll`) is stuck on a malformed file, look for:

```bash
kubectl logs -n live-streaming -l app=sfu --tail=5000 \
  | jq 'select(.msg | test("integrity probe threw"))'
```

**Mitigate:** Temporarily disable the integrity probe via the recording feature
flag if and only if the probe is stuck across multiple recordings.

### 3. Decide: mitigate or escalate

| Scope | Action |
|---|---|
| Single channel, one pod | File a defect; no page-out. Alert tracks p95 — individual long tails are normal. |
| Multiple channels, one pod | Mark the pod draining (`POST /api/admin/lifecycle/drain`, RUNBOOK-POD-DRAIN.md step 2): new WHIP/WHEP go elsewhere while active recordings continue; delete the pod once they finish. `kubectl cordon <node>` only stops new pods landing on its node. New recordings land on healthy pods via `routeChannel`. |
| All pods affected | Page storage owner (upload stage) or channel-store owner (manifest stage) based on step 2. Do NOT kill recording pods mid-session. |

---

## Triage path B — RecordingUploadFailureRate

### 1. Check failure volume

```promql
# Upload fail count by destination over 5m
sum by (destination, outcome) (rate(sfu_recording_upload_seconds_count[5m]))
```

### 2. Check IAM credentials

```bash
# From any SFU pod
# The SFU image has no AWS CLI; run one under the SFU's ServiceAccount
# (ec2 overlay: sfu-eip, which carries the IRSA role) so it sees the same
# credentials.
kubectl run -n live-streaming s3-probe --rm -i --restart=Never \
  --image=amazon/aws-cli:2.15.0 \
  --overrides='{"spec":{"serviceAccountName":"sfu-eip"}}' \
  -- s3 ls s3://<RECORDING_BUCKET>/ --page-size 1
```

If this returns `AccessDenied`, the pod's IAM role has lost the S3 write
permission (role rotation, policy drift). Contact the infra owner.

### 3. Check S3 multipart upload timeouts

Large per-peer recordings use S3 multipart upload. An upload that exceeds the
part timeout (default 60s per part) is aborted by S3 and counted as `fail`.

```bash
kubectl logs -n live-streaming -l app=sfu --tail=5000 \
  | jq 'select(.msg | test("multipart")) | {arn, partNumber, err}'
```

If you see `RequestTimeout` or `SlowDown`, the S3 endpoint is throttling.
Reduce concurrent recording sessions or file an S3 quota increase request.

### 4. Manual cleanup of stuck multipart uploads

List and abort any stuck multipart uploads older than 1 hour:

```bash
aws s3api list-multipart-uploads \
  --bucket <RECORDING_BUCKET> \
  --query 'Uploads[?Initiated<`'$(date -u -v-1H +%Y-%m-%dT%H:%M:%SZ)'`]' \
  --output table

# Abort a specific stuck upload
aws s3api abort-multipart-upload \
  --bucket <RECORDING_BUCKET> \
  --key <key> \
  --upload-id <UploadId>
```

A Lifecycle rule aborting incomplete multipart uploads after 7 days should
already be in place. If the rule is missing, add it to prevent storage bloat:

```json
{
  "Rules": [{
    "ID": "abort-incomplete-multipart",
    "Status": "Enabled",
    "AbortIncompleteMultipartUpload": { "DaysAfterInitiation": 1 }
  }]
}
```

---

## Triage path C — SingletonLeaderMissing

### 1. Confirm which group lost its leader

```promql
sum by (group) (dcore_election_leader{group=~"recording-gc|channel-reaper"})
```

The gauge is per pod: 1 on the pod holding the `LeasedKVLock`, 0 on pods that
held it before and lost it. A per-group sum of `0` means no pod currently
leads; a group with no series at all means no pod has ever led it since the
scrape started (or no SFU pod is being scraped — check `up{app="sfu"}`).
`dcore_election_leader{group="..."}` without the sum shows which pod led last.

### 2. Check Redis connectivity

The LeasedKVLock uses Redis SETNX/GETEX for lease management. If Redis is
unreachable, all pods fail their heartbeat and the lock expires.

```bash
kubectl exec -n live-streaming deploy/redis -- \
  redis-cli ping
```

If `PONG` is returned, Redis is reachable — the issue is in the election logic.

### 3. Check singletons startup logs

```bash
kubectl logs -n live-streaming -l app=sfu --tail=5000 \
  | jq 'select(.subsystem=="singletons") | {pod:.node_id, msg, group, outcome}'
```

Look for:
- `"acquired leader lease"` — pod won the election (recent)
- `"heartbeat failed"` — pod is losing its hold (Redis write error)
- `"deposed"` — pod was outcompeted; a new leader should be elected within the TTL

If no pod shows `"acquired leader lease"` in the last 5m, all pods are failing
to acquire. Check the TTL and heartbeat configuration in
`src/cluster/singletons.js`:

```bash
grep -A5 'heartbeatIntervalMs\|ttlMs' src/cluster/singletons.js
```

### 4. Manual override (break-glass)

If Redis is healthy but the election is stuck, restart one SFU pod to force a
new election attempt:

```bash
# rollout restart has no --replicas flag; delete one pod instead (its
# preStop hook drains it first)
kubectl delete pod -n live-streaming sfu-0
# Wait for the pod to come up, then re-check
sleep 15
kubectl logs -n live-streaming -l app=sfu --tail=500 \
  | jq 'select(.subsystem=="singletons" and .msg=="acquired leader lease")'
```

**Note:** `recording-gc` and `channel-reaper` are load-bearing. Without a
leader, orphaned S3 parts accumulate and stale channels are not tombstoned.
Treat a sustained 5m miss as a P1 incident.

---

## Related metrics

- `sfu_recording_finalize_seconds` — histogram, covers this alert
- `sfu_recording_completed_total{outcome}` — outcome counter (no latency)
- `sfu_segment_upload_duration_seconds` — per-segment sub-stage of upload
- `sfu_recording_active` — live count of in-progress recordings per pod
- `sfu_recording_upload_seconds_count{outcome}` — upload attempt rate
- `dcore_election_leader{group}` — current leader hold (1 = held, 0 = vacant)

## Related runbooks

- `RUNBOOK-RECORDING-NOT-PLAYABLE.md` — post-finalize playback 404 triage
- `RUNBOOK-POD-DRAIN.md` — how to cordon a pod without dropping active recordings
- `RUNBOOK-WHIP-SUCCESS-RATE-LOW.md` — publisher-side failure triage

**MTTR target:** 5 minutes from page to named stage/cause + mitigation decision.
