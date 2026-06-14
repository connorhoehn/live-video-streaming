# Runbook Index — live-video-streaming

13 runbooks covering all Prometheus alert groups defined in
`k8s/base/prometheus-rules.yaml`. Each entry lists the runbook name,
the alert(s) or symptom it covers, and when to reach for it.

---

## Alert → Runbook table

| Alert name | Severity | Runbook |
|---|---|---|
| `SfuWhipSuccessRateLow` | warning | [RUNBOOK-WHIP-SUCCESS-RATE-LOW.md](RUNBOOK-WHIP-SUCCESS-RATE-LOW.md) |
| `SfuWhepSuccessRateLow` | warning | [RUNBOOK-WHIP-SUCCESS-RATE-LOW.md](RUNBOOK-WHIP-SUCCESS-RATE-LOW.md) |
| `SfuAdmissionGateSaturated` | warning | [RUNBOOK-ADMISSION-GATE-SATURATED.md](RUNBOOK-ADMISSION-GATE-SATURATED.md) |
| `SfuConsumerWiringSkew` | warning | [RUNBOOK-FANOUT-SKEW.md](RUNBOOK-FANOUT-SKEW.md) |
| `SfuHlsSegmentsNotRolling` | warning | [RUNBOOK-HLS-SEGMENTS-NOT-ROLLING.md](RUNBOOK-HLS-SEGMENTS-NOT-ROLLING.md) |
| `MeshFilterFallbackAll` | critical | [RUNBOOK-MESH-FILTER-FALLBACK.md](RUNBOOK-MESH-FILTER-FALLBACK.md) |
| `MeshFilterMembershipUnknownRate` | warning | [RUNBOOK-MESH-FILTER-FALLBACK.md](RUNBOOK-MESH-FILTER-FALLBACK.md) |
| `PipeOrphanTargets` | warning | [RUNBOOK-PIPE-ORPHAN-TARGETS.md](RUNBOOK-PIPE-ORPHAN-TARGETS.md) |
| `SfuClaimRedirectLoopRising` | warning | [RUNBOOK-CLAIM-REDIRECT-LOOPS.md](RUNBOOK-CLAIM-REDIRECT-LOOPS.md) |
| `SfuProxyHopErrorRate` | warning | [RUNBOOK-PROXY-HOP-ERRORS.md](RUNBOOK-PROXY-HOP-ERRORS.md) |
| `SfuAdmissionRedirectChainTooLong` | warning | [RUNBOOK-ADMISSION-REDIRECT-CHAIN.md](RUNBOOK-ADMISSION-REDIRECT-CHAIN.md) |
| `RecordingFinalizeSlow` | warning | [RUNBOOK-RECORDING-FINALIZE.md](RUNBOOK-RECORDING-FINALIZE.md) |
| `RecordingUploadFailureRate` | warning | [RUNBOOK-RECORDING-FINALIZE.md](RUNBOOK-RECORDING-FINALIZE.md) |
| `SingletonLeaderMissing` | critical | [RUNBOOK-RECORDING-FINALIZE.md](RUNBOOK-RECORDING-FINALIZE.md) |
| `RecordingCrashRateHigh` | warning | [RUNBOOK-RECORDING-CRASH-RECOVERY.md](RUNBOOK-RECORDING-CRASH-RECOVERY.md) |
| `MediasoupWorkerRestarting` | critical | [RUNBOOK-POD-DRAIN.md](RUNBOOK-POD-DRAIN.md) |
| _(no alert — symptom-driven)_ | — | [RUNBOOK-CORRELATE-FAILED-JOIN.md](RUNBOOK-CORRELATE-FAILED-JOIN.md) |
| _(no alert — symptom-driven)_ | — | [RUNBOOK-RECORDING-NOT-PLAYABLE.md](RUNBOOK-RECORDING-NOT-PLAYABLE.md) |

---

## Runbook catalogue

### RUNBOOK-ADMISSION-GATE-SATURATED.md

**Alert:** `SfuAdmissionGateSaturated`

**Symptom:** A pod is carrying >90% of its `MAX_TRANSPORTS_PER_POD`
(default 1000) for 5 minutes. New WHIP/WHEP requests receive `503
POD_AT_CAPACITY`. Existing sessions on the pod are unaffected.

**When to use it:** Any "some users get 503 when joining" report, HPA
not scaling out despite load, or monotonically-rising `sfu_pod_transport_count`
that suggests a transport leak.

**Related:** [RUNBOOK-WHIP-SUCCESS-RATE-LOW.md](RUNBOOK-WHIP-SUCCESS-RATE-LOW.md),
[RUNBOOK-PROXY-HOP-ERRORS.md](RUNBOOK-PROXY-HOP-ERRORS.md),
[RUNBOOK-POD-DRAIN.md](RUNBOOK-POD-DRAIN.md)

---

### RUNBOOK-ADMISSION-REDIRECT-CHAIN.md

**Alert:** `SfuAdmissionRedirectChainTooLong`

**Symptom:** p99 of the admission-gate hop-chain length exceeds 2 hops
over a 5-minute window. Clients are bounced through 3+ pods before a
claim is accepted. User-visible as slow join spinners (3–4 seconds) or
outright timeouts at severe chain depths.

**When to use it:** Joining is slow but not failing outright; users
report multiple redirects before video appears; this is the early-warning
alarm before `SfuClaimRedirectLoopRising` fires.

**Related:** [RUNBOOK-CLAIM-REDIRECT-LOOPS.md](RUNBOOK-CLAIM-REDIRECT-LOOPS.md),
[RUNBOOK-PROXY-HOP-ERRORS.md](RUNBOOK-PROXY-HOP-ERRORS.md),
[RUNBOOK-ADMISSION-GATE-SATURATED.md](RUNBOOK-ADMISSION-GATE-SATURATED.md)

---

### RUNBOOK-CLAIM-REDIRECT-LOOPS.md

**Alert:** `SfuClaimRedirectLoopRising`

**Symptom:** The placement pipeline's redirect-loop circuit-breaker is
firing at >0.1 events/sec for 2 minutes. Pods are bouncing requests
cyclically (A→B→A); the breaker force-claims locally to break the
cycle. Usually invisible to users individually but increases join latency
and can cause non-affine pod placement.

**When to use it:** `SfuClaimRedirectLoopRising` alert fires; join
latency is elevated and `channel_claim_redirect_loop_avoided_total` is
rising; room-affinity placement appears to be ignoring the registered
owner pod.

**Related:** [RUNBOOK-ADMISSION-REDIRECT-CHAIN.md](RUNBOOK-ADMISSION-REDIRECT-CHAIN.md),
[RUNBOOK-PROXY-HOP-ERRORS.md](RUNBOOK-PROXY-HOP-ERRORS.md),
[RUNBOOK-PIPE-ORPHAN-TARGETS.md](RUNBOOK-PIPE-ORPHAN-TARGETS.md)

---

### RUNBOOK-CORRELATE-FAILED-JOIN.md

**Alert:** None (symptom-driven).

**Symptom:** A specific user reports a failed or degraded join —
publisher black-screen, viewer never connects, ICE stall, or "spinner
forever." Used to trace a single session end-to-end using the W3C
`traceparent` header injected by the websocket-gateway.

**When to use it:** Single-user join failure report with a concrete ARN
or traceparent; pre-call triage to name which of the 5 documented hangout
failure classes applies (announce-race, ARN mismatch, capacity-counter
drift, stale presence, or join-while-empty lazy-create failure).

**Related:** [RUNBOOK-FANOUT-SKEW.md](RUNBOOK-FANOUT-SKEW.md),
[RUNBOOK-WHIP-SUCCESS-RATE-LOW.md](RUNBOOK-WHIP-SUCCESS-RATE-LOW.md),
[RUNBOOK-RECORDING-NOT-PLAYABLE.md](RUNBOOK-RECORDING-NOT-PLAYABLE.md)

---

### RUNBOOK-FANOUT-SKEW.md

**Alert:** `SfuConsumerWiringSkew`

**Symptom:** On a specific pod, the ratio of wired consumer transports
to expected consumers for a channel drops below 0.95 for 2 minutes.
User-visible as "some viewers see a black tile while others see the
publisher" — publisher media is not flowing to all viewers on this pod.

**When to use it:** `SfuConsumerWiringSkew` alert fires; partial
black-screen reports where other viewers in the same session are fine;
screen-share works for 2 of 3 viewers.

**Related:** [RUNBOOK-CORRELATE-FAILED-JOIN.md](RUNBOOK-CORRELATE-FAILED-JOIN.md),
[RUNBOOK-MESH-FILTER-FALLBACK.md](RUNBOOK-MESH-FILTER-FALLBACK.md),
[RUNBOOK-PIPE-ORPHAN-TARGETS.md](RUNBOOK-PIPE-ORPHAN-TARGETS.md)

---

### RUNBOOK-HLS-SEGMENTS-NOT-ROLLING.md

**Alert:** `SfuHlsSegmentsNotRolling`

**Symptom:** A pod's HLS playlist mtime has not advanced in >6 seconds
(3× the default 2s `-hls_time`) for 1 minute. ffmpeg is alive but not
closing segments. User-visible as "HLS playback stalls after the first
few seconds."

**When to use it:** `SfuHlsSegmentsNotRolling` fires; DVR shows one
segment and nothing further; publisher sees "live" indicator but HLS
player stalls.

**Related:** [RUNBOOK-RECORDING-NOT-PLAYABLE.md](RUNBOOK-RECORDING-NOT-PLAYABLE.md),
[RUNBOOK-WHIP-SUCCESS-RATE-LOW.md](RUNBOOK-WHIP-SUCCESS-RATE-LOW.md),
[RUNBOOK-POD-DRAIN.md](RUNBOOK-POD-DRAIN.md)

---

### RUNBOOK-MESH-FILTER-FALLBACK.md

**Alerts:** `MeshFilterFallbackAll` (critical), `MeshFilterMembershipUnknownRate` (warning)

**Symptom:** The producer-side viewer-filtered mesh fan-out has fallen
back to fan-to-all. Either the filter flag was enabled without
`RoomMembership` being wired (`fallback_all`), or Redis read errors
are causing the filter to fail open (`membership_unknown`). Observable
as higher-than-expected cross-pod bandwidth and rising idle-pod
`sfu_pod_transport_count`.

**When to use it:** Either mesh-filter alert fires; cross-pod bandwidth
didn't drop after `MESH_FANOUT_FILTER_ENABLED=true` was deployed;
cluster CPU graph looks like the filter is off.

**Related:** [RUNBOOK-PIPE-ORPHAN-TARGETS.md](RUNBOOK-PIPE-ORPHAN-TARGETS.md),
[RUNBOOK-FANOUT-SKEW.md](RUNBOOK-FANOUT-SKEW.md)

---

### RUNBOOK-PIPE-ORPHAN-TARGETS.md

**Alert:** `PipeOrphanTargets`

**Symptom:** This pod is receiving cross-pod producer pipes for a channel
that has zero local consumer transports. The viewer-filter producer-side
is targeting a stale pod entry. Observable as rising `sfu_pod_transport_count`
on a pod not admitting new WHEP requests.

**When to use it:** `PipeOrphanTargets` fires; cluster bandwidth is
higher than expected for the active session count; a `RoomMembership`
stale-entry leak is suspected after a pod restart or viewer disconnect.

**Related:** [RUNBOOK-MESH-FILTER-FALLBACK.md](RUNBOOK-MESH-FILTER-FALLBACK.md),
[RUNBOOK-FANOUT-SKEW.md](RUNBOOK-FANOUT-SKEW.md),
[RUNBOOK-CLAIM-REDIRECT-LOOPS.md](RUNBOOK-CLAIM-REDIRECT-LOOPS.md)

---

### RUNBOOK-POD-DRAIN.md

**Alert:** `MediasoupWorkerRestarting`

**Symptom:** A mediasoup worker is restarting continuously (`lvs_worker_restart_total`
incrementing for 2+ minutes). Also covers the general pod-drain procedure
for rolling restarts, node evictions, and cordon operations where
recordings must not be truncated.

**When to use it:** `MediasoupWorkerRestarting` fires; a rolling restart
or node eviction is planned and active recordings need to drain cleanly;
a pod is being replaced after OOMKill.

**Related:** [RUNBOOK-ADMISSION-GATE-SATURATED.md](RUNBOOK-ADMISSION-GATE-SATURATED.md),
[RUNBOOK-FANOUT-SKEW.md](RUNBOOK-FANOUT-SKEW.md),
[RUNBOOK-HLS-SEGMENTS-NOT-ROLLING.md](RUNBOOK-HLS-SEGMENTS-NOT-ROLLING.md),
[RUNBOOK-RECORDING-NOT-PLAYABLE.md](RUNBOOK-RECORDING-NOT-PLAYABLE.md),
[RUNBOOK-WHIP-SUCCESS-RATE-LOW.md](RUNBOOK-WHIP-SUCCESS-RATE-LOW.md)

---

### RUNBOOK-PROXY-HOP-ERRORS.md

**Alert:** `SfuProxyHopErrorRate`

**Symptom:** More than 5% of cross-pod WHIP/WHEP proxy hops are failing
over a 5-minute window. The internal HTTP proxy from a non-owner pod to
the owner pod is returning non-2xx or timing out. User-visible as 502/504
on publish or subscribe attempts.

**When to use it:** `SfuProxyHopErrorRate` fires; "some pods are fine
but one pod is failing all cross-pod joins"; TCP timeouts between pods
observed; dcore gossip is suspected to include a zombie pod entry.

**Related:** [RUNBOOK-CLAIM-REDIRECT-LOOPS.md](RUNBOOK-CLAIM-REDIRECT-LOOPS.md),
[RUNBOOK-ADMISSION-REDIRECT-CHAIN.md](RUNBOOK-ADMISSION-REDIRECT-CHAIN.md),
[RUNBOOK-ADMISSION-GATE-SATURATED.md](RUNBOOK-ADMISSION-GATE-SATURATED.md)

---

### RUNBOOK-RECORDING-CRASH-RECOVERY.md

**Alert:** `RecordingCrashRateHigh`

**Symptom:** More than 1% of active recording sessions are being adopted
as `state=failed:incomplete` by the sibling-pod sweeper (`recording-sweeper`
singleton). Indicates pods are dying mid-recording — via OOMKill, node
eviction, or ffmpeg crashes — faster than the normal error budget allows.
Only active when `RECORDING_CRASH_RECOVERY_ENABLED=true` (Wave 8.7 feature
gate; shipped at bb15835).

**When to use it:** `RecordingCrashRateHigh` fires; users report recordings
showing `failed:incomplete` with `crashRecovery: true`; `recording:active:*`
keys accumulate in Redis without being DELed; `lvs_recording_orphan_adopted_total`
is non-zero and rising.

**Related:** [RUNBOOK-RECORDING-FINALIZE.md](RUNBOOK-RECORDING-FINALIZE.md),
[RUNBOOK-POD-DRAIN.md](RUNBOOK-POD-DRAIN.md),
[RUNBOOK-RECORDING-NOT-PLAYABLE.md](RUNBOOK-RECORDING-NOT-PLAYABLE.md)

---

### RUNBOOK-RECORDING-FINALIZE.md

**Alerts:** `RecordingFinalizeSlow`, `RecordingUploadFailureRate`, `SingletonLeaderMissing`

**Symptom:** (A) Recording finalize p95 >2 minutes (compose → upload →
manifest pipeline slow). (B) Upload failure ratio >10%. (C) No pod holds
the dcore `LeasedKVLock` for `recording-gc` or `channel-reaper` for 5
minutes — orphaned S3 parts accumulate and stale channels are not
tombstoned.

**When to use it:** Any of the three alerts fires; "I stopped recording
and the playback URL still 404s"; "recording shows 'processing' forever";
S3 multipart uploads accumulating beyond expected counts; `recording-gc`
or `channel-reaper` singleton shows no elected leader.

**Related:** [RUNBOOK-RECORDING-NOT-PLAYABLE.md](RUNBOOK-RECORDING-NOT-PLAYABLE.md),
[RUNBOOK-POD-DRAIN.md](RUNBOOK-POD-DRAIN.md),
[RUNBOOK-WHIP-SUCCESS-RATE-LOW.md](RUNBOOK-WHIP-SUCCESS-RATE-LOW.md)

---

### RUNBOOK-RECORDING-NOT-PLAYABLE.md

**Alert:** None (symptom-driven; also surfaces under `RecordingFinalizeSlow`
when the finalize stall has already cleared but the playback URL is still
404).

**Symptom:** User stopped a recording but the playback URL returns 404
minutes later. "Recording shows 'processing' in the dashboard." Webhook
for `recording.completed` never fired. Covers the three finalize stages
(compose, upload, manifest) with per-stage triage.

**When to use it:** Post-finalize playback 404 triage; `recording.completed`
webhook not received; recording was on a pod that was drained or restarted
during the session (possible truncation).

**Related:** [RUNBOOK-RECORDING-FINALIZE.md](RUNBOOK-RECORDING-FINALIZE.md),
[RUNBOOK-CORRELATE-FAILED-JOIN.md](RUNBOOK-CORRELATE-FAILED-JOIN.md),
[RUNBOOK-FANOUT-SKEW.md](RUNBOOK-FANOUT-SKEW.md)

---

### RUNBOOK-WHIP-SUCCESS-RATE-LOW.md

**Alerts:** `SfuWhipSuccessRateLow`, `SfuWhepSuccessRateLow`

**Symptom:** Less than 95% of WHIP publish attempts (or WHEP subscribe
attempts) have succeeded over the last 5 minutes. Covers the full
WHIP/WHEP request paths: admission gate, SDP parse, transport create,
mediasoup produce/consume, ICE negotiation. Any failure in those paths
counts as a failed outcome.

**When to use it:** "Publishers aren't joining" / "viewers see a black
tile / never connect"; `SfuWhipSuccessRateLow` or `SfuWhepSuccessRateLow`
alert fires; gateway surfaces 503 or 500 on WHIP/WHEP calls.

**Related:** [RUNBOOK-ADMISSION-GATE-SATURATED.md](RUNBOOK-ADMISSION-GATE-SATURATED.md),
[RUNBOOK-FANOUT-SKEW.md](RUNBOOK-FANOUT-SKEW.md),
[RUNBOOK-RECORDING-NOT-PLAYABLE.md](RUNBOOK-RECORDING-NOT-PLAYABLE.md),
[RUNBOOK-POD-DRAIN.md](RUNBOOK-POD-DRAIN.md)

---

## Cross-reference by failure domain

| Domain | Runbooks |
|---|---|
| Publisher can't join | [RUNBOOK-WHIP-SUCCESS-RATE-LOW.md](RUNBOOK-WHIP-SUCCESS-RATE-LOW.md), [RUNBOOK-ADMISSION-GATE-SATURATED.md](RUNBOOK-ADMISSION-GATE-SATURATED.md), [RUNBOOK-CORRELATE-FAILED-JOIN.md](RUNBOOK-CORRELATE-FAILED-JOIN.md) |
| Viewer sees black tile | [RUNBOOK-FANOUT-SKEW.md](RUNBOOK-FANOUT-SKEW.md), [RUNBOOK-MESH-FILTER-FALLBACK.md](RUNBOOK-MESH-FILTER-FALLBACK.md), [RUNBOOK-PIPE-ORPHAN-TARGETS.md](RUNBOOK-PIPE-ORPHAN-TARGETS.md), [RUNBOOK-CORRELATE-FAILED-JOIN.md](RUNBOOK-CORRELATE-FAILED-JOIN.md) |
| Joining is slow / multiple redirects | [RUNBOOK-ADMISSION-REDIRECT-CHAIN.md](RUNBOOK-ADMISSION-REDIRECT-CHAIN.md), [RUNBOOK-CLAIM-REDIRECT-LOOPS.md](RUNBOOK-CLAIM-REDIRECT-LOOPS.md), [RUNBOOK-PROXY-HOP-ERRORS.md](RUNBOOK-PROXY-HOP-ERRORS.md) |
| HLS playback stalls | [RUNBOOK-HLS-SEGMENTS-NOT-ROLLING.md](RUNBOOK-HLS-SEGMENTS-NOT-ROLLING.md), [RUNBOOK-POD-DRAIN.md](RUNBOOK-POD-DRAIN.md) |
| Recording playback 404 | [RUNBOOK-RECORDING-NOT-PLAYABLE.md](RUNBOOK-RECORDING-NOT-PLAYABLE.md), [RUNBOOK-RECORDING-FINALIZE.md](RUNBOOK-RECORDING-FINALIZE.md), [RUNBOOK-POD-DRAIN.md](RUNBOOK-POD-DRAIN.md) |
| Pod operations / rolling restart | [RUNBOOK-POD-DRAIN.md](RUNBOOK-POD-DRAIN.md), [RUNBOOK-ADMISSION-GATE-SATURATED.md](RUNBOOK-ADMISSION-GATE-SATURATED.md) |
| Singleton leader election lost | [RUNBOOK-RECORDING-FINALIZE.md](RUNBOOK-RECORDING-FINALIZE.md) |
| Recording crash recovery (pod-died orphans) | [RUNBOOK-RECORDING-CRASH-RECOVERY.md](RUNBOOK-RECORDING-CRASH-RECOVERY.md), [RUNBOOK-POD-DRAIN.md](RUNBOOK-POD-DRAIN.md) |
| Cross-pod bandwidth unexpectedly high | [RUNBOOK-MESH-FILTER-FALLBACK.md](RUNBOOK-MESH-FILTER-FALLBACK.md), [RUNBOOK-PIPE-ORPHAN-TARGETS.md](RUNBOOK-PIPE-ORPHAN-TARGETS.md) |

---

## Validation scripts

One-shot operator scripts that exercise a live cluster and exit 0/non-zero.
Run these after deploys or DTLS/recording fixes to confirm end-to-end behaviour.

| Script | What it validates |
|---|---|
| `scripts/validate-recording.sh` | Recording pipeline via direct pod-IP (in-cluster wcli → sfu-0 WHIP → MP4 on disk) |
| `scripts/validate-cluster-recording.sh` | Recording pipeline via external NLB (wcli → ingress → SFU → MP4 > 10 KB → ffprobe → state=finalized) |
| `scripts/validate-multi-publisher.sh` | Two concurrent WHIP publishers (red/blue lavfi) on one channel + one WHEP viewer; asserts >= MIN_BYTES received and reports per-publisher pod placement via /api/debug/state (confirms cross-pod mesh-pipe fan-out when publishers land on different pods) |
| `scripts/validate-multi-channel.sh` | 10 channels × 10 concurrent publishers × 10 concurrent WHEP viewers; asserts each viewer received >= MIN_BYTES and checks room-affinity spread (no single pod should own > 60 % of channels across a 3-pod cluster) |
| `npm run smoke:browser` | Chromium WHIP publish smoke (Wave 9.10): real browser getUserMedia → WHIP POST → ICE connected → bytesSent > 0; opt-in via `LVS_BROWSER_SMOKE_ENABLED=1 LVS_NLB_URL=... LVS_ADMIN_TOKEN=...` |
