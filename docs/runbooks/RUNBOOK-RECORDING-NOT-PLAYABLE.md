# RUNBOOK — recording not playable

**Page**: `RecordingFinalizationStalled` — `histogram_quantile(0.95, rate(sfu_recording_finalize_seconds_bucket[5m])) > 120` for 10m.

**What it means**: One or more recordings is taking >2 minutes from `stopRecording` invocation to the per-record manifest being persisted. In user terms: "the user finished recording but playback URL still 404s." The histogram covers the full finalize tail — three stages: compose, upload, manifest. The per-stage `recording.finalize.stage` log lines + the enriched `recording stopped` log line carry the per-stage breakdown so on-call can name the failing stage in seconds.

This metric is **distinct** from:
- `sfu_segment_upload_duration_seconds` — per-segment upload latency (one stage of "upload")
- `sfu_recording_duration_seconds` — total session duration (not finalize tail)
- `sfu_recording_completed_total{outcome="ok|fail"}` — count of successful finalizes (no latency dimension)
- `RecordingFinalizeIntegrity` counter — counts truncated MP4 grades (hub#1275), orthogonal to tail latency

## Symptoms a user reports
- "I stopped recording 10 minutes ago but the playback URL gives 404."
- "Recording shows 'processing' in the dashboard for >5 minutes."
- "Webhook for recording.completed never fired."

If the user has the recording ID from the gateway response, the fastest path is to grep the SFU logs for that recording ID + arn:

```bash
kubectl logs -n live-streaming -l app=sfu --tail=10000 \
  | jq 'select(.recordingId=="<id>")'
```

## Triage — 3 steps

### 1. Confirm the page is real (not a flake)

```promql
# Per-pod finalize p95 over the last 30m
histogram_quantile(0.95,
  sum by (node_id, le) (rate(sfu_recording_finalize_seconds_bucket[5m])))
```

If only one pod shows the slow tail, it's a node-level issue (disk/IO/network) — proceed to the per-pod log filter below. If multiple pods are slow at the same time, you're looking at an upstream dependency (S3 region degradation, channel-store latency).

### 2. Identify the failing stage

Filter the per-stage events for the affected pod over the alert window:

```bash
kubectl logs -n live-streaming -l app=sfu --tail=20000 \
  | jq 'select(.msg=="recording.finalize.stage") | {arn, stage, durationMs, outcome}' \
  | jq -s 'group_by(.stage) | map({stage:.[0].stage, p95:(map(.durationMs) | sort | .[((length*95/100)|floor)]), count:length, fails:(map(select(.outcome=="fail")) | length)})'
```

Output names the stage with the highest p95 (`compose`, `upload`, or `manifest`) and its failure count. Pivot decision tree:

#### A. Stage = `upload` slow
- Most common cause. Sub-stage: per-segment final-flush upload. Check `sfu_segment_upload_duration_seconds{destination="<dest>", outcome="ok"}` p95 — if also elevated, it's the storage backend (S3/GCS throttling, region latency, IAM tail).
- Check `s.uploadInFlight.size` per session via the active-recording snapshot (`/api/admin/recordings`).
- Mitigate: nothing on the LVS side — escalate to storage owner. The recording will still finalize eventually; the alert may auto-clear when the backlog drains.

#### B. Stage = `compose` slow
- ffmpeg xstack is CPU-bound. Check `sfu_node_cpu_*` for the pod; if pegged, this is overload.
- Look for `compose ffmpeg spawn threw` warns — a thrown spawn means the pod is out of FDs or the binary moved.
- Check `composeStageOutcome === 'fail'` in the per-stage log — if true, ffmpeg ran but produced no `composed.mp4`. Pull the per-peer file list from `s.perPeerOutputs` — usually a corrupted per-peer input.
- Mitigate: disable `composePerPeer` on the affected channel(s) — the recording still lands as `segments[0].url`. Re-enable when the load subsides.

#### C. Stage = `manifest` slow
- `_persistRecord` is doing the heavy lifting here. Likely culprits:
  - Channel store / Redis write latency — cross-check `redis_command_duration_seconds_bucket{cmd="HSET"}` p95 from the cluster-metrics surface.
  - Webhook dispatcher backpressure — cross-check `sfu_webhook_delivery_total{event="recording.completed", outcome="fail"}` rate.
  - Integrity probe (`probeAll`) stuck — long probe latency means ffprobe is being slow on a malformed file. Look for `integrity probe threw` warns.
- Mitigate: temporarily disable the integrity probe via the recording feature flag if and only if the probe is stuck across multiple recordings.

### 3. Decide: mitigate or escalate

- **Single user complaint, one channel affected**: file a defect, no page-out. The recording probably DID finalize — the alert tracks p95, individual long tails are expected.
- **Multiple channels affected, single pod**: cordon the pod and let it drain. New recordings on this channel will land on a healthy pod via `routeChannel`.
- **All pods affected**: page the storage owner OR the channel-store owner depending on which stage was named in step 2. Don't mitigate by killing pods — that creates `truncated` recordings (hub#1275).

## What "outcome=fail" means

In `sfu_recording_finalize_seconds{outcome="fail"}` or `recording.finalize.stage{outcome="fail"}`:
- For the histogram: `stopRecording()` threw mid-finalize. The record may or may not exist in the channel store; check `_persistRecord` logs for the same recording ID.
- For the per-stage line: that specific stage hit a known failure mode. The recording may still finalize through fallback paths — check the next stage's log line before paging.

## Recording disk full, and releasing uploaded files

An S3 recording's files stay under `RECORDING_DIR` (an emptyDir) after upload unless one of two switches is on: `RECORDING_DELETE_LOCAL_AFTER_UPLOAD=true` (release right after the last local work) or `RECORDING_LOCAL_JANITOR_ENABLED=true` (per-pod sweep after `RECORDING_LOCAL_JANITOR_GRACE_MS`). Both are off by default. A file is only deleted when the record says storage holds it at the same size and nothing is outstanding (upload, compose, mux-repair); a `local` destination is never touched. `docs/CONFIGURATION.md` ("Releasing local recording files") lists every reader.

**Safe to turn on** when the deployment does not use DVR, on-demand re-compose of old recordings, or the admin orphan cleanup:
- playback through `/recordings/:id/segments/:file` and `thumbnail.jpg` redirects to presigned S3 URLs;
- compose after finalize and the compose reaper fetch missing legs from S3 into `RECORDING_STAGE_DIR` (bounded by `RECORDING_STAGE_MAX_BYTES`; scratch of a dead process is removed at the next start);
- mux-repair repairs a copy fetched from S3, and records the repaired size so the file can be released afterwards;
- clips fetch their source from S3.

**Still needs the local files** (do not turn the switches on if these are used):
- DVR playlist and segments — until the routes call `src/api/channels/dvr.js`;
- `POST /recordings/:id/compose` for a released recording — refused with 409 `SOURCE_LEGS_NOT_LOCAL` until the route uses `classifyComposeSources`;
- `/api/admin/cleanup/recordings` and `/api/admin/cleanup/all` — they delete index entries whose local `recording_*.mp4` is missing, which after release is every released recording of that pod.

**Checks after enabling**
```bash
# What release kept, and why (size mismatch, not in storage, ...)
kubectl logs -n live-streaming -l app=sfu --tail=20000 \
  | jq 'select(.msg=="local recording media released after upload" or .msg=="local recording files kept — not verifiably in storage") | {recordingId, removed, kept, blocker}'
# Fetches from storage (compose, mux-repair, clips)
kubectl logs -n live-streaming -l app=sfu --tail=20000 | jq 'select(.subsystem=="recording-stage")'
```
A compose that fails with `ComposeSourceUnavailable` could not read a leg from S3 (credentials, a missing object, or the stage budget); the compose reaper retries it up to `LVS_COMPOSE_MAX_RETRYABLE_FAILURES`. To roll back, unset both switches; nothing already deleted comes back, but every route above keeps working from S3.

## Related metrics
- `sfu_recording_finalize_seconds` (this alert)
- `sfu_recording_completed_total{outcome="ok|fail"}` — outcome counter, no latency
- `sfu_segment_upload_duration_seconds` — per-segment, sub-stage of "upload"
- `sfu_recording_ffmpeg_exit_total{code_class}` — distinguishes normal stop from crash
- `sfu_recording_active` — live count of in-progress recordings on the pod

## Related runbooks
- `RUNBOOK-CORRELATE-FAILED-JOIN.md` — traceparent → log filter (joins, not recordings — different SLI surface).
- `RUNBOOK-FANOUT-SKEW.md` — live-media fan-out, distinct from recording finalize.

**MTTR target**: 5 minutes from page → named stage + decision (mitigate vs escalate).
