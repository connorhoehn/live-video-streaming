# Wave 7 Observability + SRE Audit

**Date:** 2026-06-12  
**Scope:** `src/observability/`, `src/log.js`, `k8s/grafana.yaml`, `k8s/base/prometheus-rules.yaml`, `docs/runbooks/`, `src/api/debug/`

---

## TL;DR

The metric surface is broad and well-instrumented across recording, fan-out, placement, and transport primitives. The three most painful on-call gaps are: **(1) no per-arn QoE percentile histograms** — jitter/RTT/loss are emitted as per-producer gauges, making it impossible to ask "what was p95 viewer RTT for this channel?" without SSH; **(2) no distributed tracing export** — `traceparent` propagation stops at log correlation; there is no OTLP/Jaeger export, so a cross-pod WHIP→mesh→WHEP trace is not reconstructable from trace IDs alone; **(3) three alert runbooks referenced in `prometheus-rules.yaml` do not exist on disk**, meaning those alerts are dead-links at 3 AM.

---

## Gap Table

### 1. Metric Coverage

| Severity | Location | Gap | Est. Effort |
|----------|----------|-----|-------------|
| P0 | `src/observability/metrics.js` | **WHEP latency histogram missing.** `sfu_whip_duration_seconds` exists; `sfu_whep_duration_seconds` does not. WHEP is the consumer join path — if it's slow, there is no Prometheus signal and no alert threshold. | 1h |
| P0 | `src/observability/metrics.js` | **No per-arn QoE percentile histograms.** `sfu_stream_jitter_seconds`, `sfu_stream_rtt_seconds`, `sfu_stream_packets_lost_total` are per-producer Gauges — they represent the latest sample, not a distribution. You cannot compute p95 viewer RTT for a given channel from Prometheus. On-call has to grep raw logs or SSH + curl `/api/qoe/streams`. | 1 day |
| P1 | `src/observability/cluster-metrics.js` (defined), `src/managers/WorkerPool.js` (not called) | **`lvs_mediasoup_worker_cpu_seconds_total` and `lvs_mediasoup_worker_cpu_pct` are defined but never emitted from WorkerPool.** The setter `setMediasoupWorkerCpuPct` exists and is called from `app.js:1421` via a per-tick CPU delta loop — but only on the legacy single-worker path. Multi-worker pods (`MEDIASOUP_WORKERS > 1`) skip the per-worker `getResourceUsage()` aggregation. Worker saturation is invisible for any production pod with N workers. | 2h |
| P1 | `src/observability/` | **No Redis health / qps metrics.** Redis is the backing store for `RoomMembership`, rate-limit, idempotency keys, lease store, peer gossip ZSET, and transcript queue. There is zero Prometheus instrumentation on Redis command latency, connection state, or error rate. A Redis slow-down or connection drop is only visible in `coordination.js` log lines — no gauge, no alert. | half-day |
| P1 | `k8s/base/prometheus-rules.yaml` | **No alert on `lvs_worker_restart_total`.** The counter is emitted via `clusterMetrics.incWorkerRestart()` in `app.js:432`. A mediasoup worker crash-loop is one of the most severe pod failure modes (all existing sessions on that worker are torn down), but there is no alert rule. Dashboard has no panel for it either. | 30m |
| P1 | `k8s/base/prometheus-rules.yaml` | **No alert on `dcore_election_leader` for singletons.** `recording-gc`, `channel-reaper`, `metrics-aggregator`, and `room-membership-sweeper` are leader-elected. If the leader pod restarts and no successor wins (e.g., Redis lease-store connectivity issue), GC and sweeper stop silently. There is no alert watching `dcore_election_leader{group=~"recording-gc|channel-reaper"} == 0` for >N minutes. | 30m |
| P1 | `k8s/base/prometheus-rules.yaml` | **No alert on recording finalization stall.** `sfu_recording_finalize_seconds` histogram is emitted and even referenced in `docs/runbooks/RUNBOOK-RECORDING-NOT-PLAYABLE.md` as the surface for `RecordingFinalizationStalled` — but that alert rule does not exist in `prometheus-rules.yaml`. The runbook has no corresponding page. | 30m |
| P2 | `src/observability/metrics.js` | **No recording-upload failure rate alert or dedicated counter for S3 upload failures.** `sfu_recording_upload_seconds{outcome="fail"}` exists but there is no alert rule watching for sustained upload failure rates (e.g., S3 outage, IAM role expiry). The DLQ counter exists for transcription but not for recording upload retries. | 1h |
| P2 | `src/observability/metrics.js` | **`sfu_stream_fps` and `sfu_stream_keyframe_interval_seconds` are defined (hub#801) but no Grafana panel or alert uses them.** Defined in metrics as gauges, populated by the QoE collector — but the Overview dashboard and Routing Health dashboard do not surface these, making "publisher is encoding at 1 fps" an invisible degradation. | 30m |
| P2 | `src/observability/cluster-metrics.js` | **`lvs_active_sessions` gauge is defined** but the comment says it aggregates producers + consumers — it is a scalar, not broken out by arn or kind. There is no per-arn session count gauge in Prometheus (only in the `/api/qoe/streams` JSON API). This means "how many viewers does channel X have right now?" requires a runtime HTTP call. | half-day |

---

### 2. Distributed Tracing

| Severity | Location | Gap | Est. Effort |
|----------|----------|-----|-------------|
| P0 | `src/middleware/traceContext.js` | **`traceparent` is propagated in logs only — no OTLP export.** The middleware reads/generates W3C `traceparent`, binds it to per-request `req.log` child loggers, and echoes it in the response header. There is no OpenTelemetry SDK, no OTLP exporter, no Jaeger/Tempo backend. The full WHIP → mesh fan-out → WHEP hop chain cannot be reconstructed as a trace waterfall; on-call must grep logs across pods by trace ID. | 1-2 days |
| P1 | `src/ws/stageWsServer.js`, `src/chat/chatWsServer.js` | **`traceparent` propagation is wired into WebSocket upgrade via `traceContextFromHeader`** but it is log-only. Stage-WS and Chat-WS events that trigger cross-pod operations (stream-events unicast, mesh fan-out kicks) carry no trace context into those downstream operations. Each internal hop generates a fresh trace ID, breaking the chain. | 1 day |
| P1 | `src/api/channels/pickoff.js` | **Cross-pod proxy hops (WHIP/WHEP 307 redirects) do not forward `traceparent`.** When a pod proxies a WHIP/WHEP request to a peer via `channel_forward_proxied`, the forwarded HTTP request needs to carry the original `traceparent` so the receiving pod's logs correlate to the originating request. Gap found: `pickoff.js` references `traceparent` but needs audit on the actual `http.request` call path. | 2h |
| P2 | All | **No trace sampling strategy.** Even if OTLP were wired, there is no sampler config (head-based at 10%, tail-based on error). Every request would produce a span at 100% rate — unmanageable at 1000-channel scale. | 1 day |

---

### 3. Log Structure

| Severity | Location | Gap | Est. Effort |
|----------|----------|-----|-------------|
| P1 | `src/websocket/index.js`, `src/websocket/events/callEvents.js`, `src/websocket/events/webrtcEvents.js` | **98 raw `console.log` / `console.error` calls escape pino.** 65 of these are in `src/websocket/` (the legacy Socket.IO signaling layer). These emit unstructured text with emoji prefixes (`🔌 Client connected: ...`), bypassing the JSON log pipeline. They cannot be queried with `jq`, do not carry `traceparent` / `requestId`, and are invisible to any log aggregator expecting JSON. | 2-4h |
| P2 | `src/log.js` | **No log-level guard at the module boundary.** `src/log.js` exports the root pino instance directly. Any consumer that calls `log.debug(...)` without checking `LOG_LEVEL` will have the debug string JSON-serialized before pino's level filter discards it, wasting CPU at `info`-level prod. For data-hot paths (QoE tick, RTP bridge events) this is non-trivial. pino has a `isLevelEnabled()` guard — subsystems on hot paths should wrap. | 1h |
| P2 | Various | **`subsystem` label is inconsistently set.** Core paths like `src/cluster/ChannelRouter.js` use `child({ subsystem: 'channel-router' })`. But `src/websocket/` and some `src/exporters/` files skip it entirely (or use `console.log`), making `kubectl logs ... \| jq 'select(.subsystem == "...")' ` miss large swaths of log traffic. | 2h |

---

### 4. Dashboards

Two dashboards exist in `k8s/grafana.yaml`:
- **SFU Overview** — bitrate, packet loss, pipe count, producer count, DTLS p99, ICE pairs, WHIP latency p99, recording events, active transports, mesh bytes.
- **SFU Routing Health** — placement decisions, placement latency, cross-pod proxy hops, 307 redirects, anti-stampede saves, affinity registry size, browser egress, projected DataTransfer-Out cost.

| Severity | Missing Dashboard | What Would Be On It | Est. Effort |
|----------|------------------|---------------------|-------------|
| P0 | **Per-ARN User QoE** | For a selected `arn_hash`: p50/p95/p99 of viewer RTT, jitter, loss rate over time; `sfu_session_first_media_seconds` publisher/subscriber split; `sfu_channel_ready` flag history; consumer-wiring skew. The single most useful on-call view — "is this channel actually healthy for viewers right now?" Cannot be built without adding per-arn QoE histograms (P0 metric gap above). | 1 day (metric + dashboard) |
| P1 | **Recording Pipeline Health** | `sfu_recording_active`, `sfu_recording_finalize_seconds` p95, `sfu_recording_upload_seconds{outcome}` rate, `lvs_recording_finalize_integrity_total`, `lvs_recording_silent_empty_total`, `sfu_recording_ffmpeg_exit_total{code_class=crash}`, `sfu_hls_segment_seconds_since_last_roll` max, transcription DLQ rate. Covers the "recording finished but playback 404s" class of complaints in a single view. | half-day |
| P1 | **Mediasoup Worker Health** | `lvs_mediasoup_worker_cpu_pct` per pod, `lvs_worker_restart_total` rate, `sfu_active_transports{type}` stacked, per-worker producer/consumer counts (from `WorkerPool._producerCounts`), `sfu_node_process_*` GC/heap/event-loop-lag (from `collectDefaultMetrics`). The current overview aggregates pod-level bitrate but hides worker-level saturation. | half-day |
| P2 | **Mesh-Pipe + Fan-out Health** | `sfu_mesh_pipe_open_total` by reason (viewer_bound vs fallback_all), `sfu_pipe_orphan_targets` max by pod, `sfu_session_consumer_wiring_skew` heatmap, `sfu_session_consumers_per_pod` sum by kind, cross-pod pipe bytes/s matrix. Today mesh health is spread across Overview (pipe count) and Routing Health (proxy hops) with nothing specifically for fan-out filter correctness. | half-day |
| P2 | **Cluster / Singleton Health** | `dcore_cluster_size`, `dcore_failure_node_status` heatmap, `dcore_election_leader` by group (recording-gc, channel-reaper, metrics-aggregator, room-membership-sweeper), `dcore_router_duplicate_claim_total` rate (split-brain canary), `lvs_admission_gate_utilization` per pod. Singletons and split-brain canaries are fully instrumented but have no dashboard surface. | half-day |

---

### 5. Alerting / SLOs

Current alerts (8 rules across 3 groups in `prometheus-rules.yaml`):
- `SfuWhipSuccessRateLow`, `SfuAdmissionGateSaturated`, `SfuConsumerWiringSkew`, `SfuHlsSegmentsNotRolling`
- `MeshFilterFallbackAll`, `MeshFilterMembershipUnknownRate`, `PipeOrphanTargets`
- `SfuClaimRedirectLoopRising`, `SfuProxyHopErrorRate`, `SfuAdmissionRedirectChainTooLong`

| Severity | Missing Alert | Expression Sketch | Est. Effort |
|----------|--------------|------------------|-------------|
| P0 | **Recording finalization stall** | `histogram_quantile(0.95, rate(sfu_recording_finalize_seconds_bucket[5m])) > 120` for 10m | 30m |
| P0 | **Mediasoup worker restart rate** | `rate(lvs_worker_restart_total[5m]) > 0` for 2m — any sustained restart rate should page | 15m |
| P1 | **No singleton leader elected** | `dcore_election_leader{group=~"recording-gc\|channel-reaper"} == 0` for 5m — recording GC / channel cleanup stopped | 20m |
| P1 | **Recording upload failure rate** | `rate(sfu_recording_upload_seconds_count{outcome="fail"}[5m]) / rate(sfu_recording_upload_seconds_count[5m]) > 0.1` for 5m | 20m |
| P1 | **WHEP success rate low** | Symmetrical to `SfuWhipSuccessRateLow` — should exist for the consumer join path once the WHEP duration histogram is added (P0 metric gap) | 30m |
| P2 | **Redis connectivity lost** | Alert on `clusterMetrics` / coordination log line rate + `dcore_cluster_size == 0` (cluster view went empty → likely Redis disconnect) — proxy until proper Redis client metrics land | 30m |
| P2 | **Pod restart loop** | Kube state metrics `kube_pod_container_status_restarts_total` rate — standard k8s alert, not SFU-specific, but currently absent | 15m |
| P2 | **Transcription breaker open** | `sfu_transcription_breaker_state == 1` for 2m — breaker opened means transcription jobs are silently dropped | 15m |

---

### 6. Runbook Coverage

**Existing runbooks** (8 files under `docs/runbooks/`):
- `RUNBOOK-ADMISSION-GATE-SATURATED.md` ✓
- `RUNBOOK-CORRELATE-FAILED-JOIN.md` ✓
- `RUNBOOK-FANOUT-SKEW.md` ✓
- `RUNBOOK-HLS-SEGMENTS-NOT-ROLLING.md` ✓
- `RUNBOOK-MESH-FILTER-FALLBACK.md` ✓
- `RUNBOOK-PIPE-ORPHAN-TARGETS.md` ✓
- `RUNBOOK-RECORDING-NOT-PLAYABLE.md` ✓
- `RUNBOOK-WHIP-SUCCESS-RATE-LOW.md` ✓

| Severity | Missing Runbook | Alert that references it | Notes |
|----------|----------------|--------------------------|-------|
| **P0** | `RUNBOOK-CLAIM-REDIRECT-LOOPS.md` | `SfuClaimRedirectLoopRising` | Referenced in `prometheus-rules.yaml:211` — alert fires, link is dead |
| **P0** | `RUNBOOK-PROXY-HOP-ERRORS.md` | `SfuProxyHopErrorRate` | Referenced in `prometheus-rules.yaml:233` — alert fires, link is dead |
| **P0** | `RUNBOOK-ADMISSION-REDIRECT-CHAIN.md` | `SfuAdmissionRedirectChainTooLong` | Referenced in `prometheus-rules.yaml:254` — alert fires, link is dead |
| P1 | Pod drain procedure | None (referenced narratively in several runbooks) | How to cordon + drain a pod without dropping active sessions. Mentioned in RUNBOOK-FANOUT-SKEW, RUNBOOK-ADMISSION-GATE-SATURATED, RUNBOOK-HLS-SEGMENTS-NOT-ROLLING but never defined in one canonical place |
| P1 | Tap-taking procedure | None | `src/taps/TapManager.js` ships a Whisper/Deepgram tap API. No operational doc: what HTTP call initiates a tap, how to verify it's flowing, how to detach without ending the recording |
| P1 | Split-brain recovery | `.agent/SINGLETON-SPLIT-BRAIN-2026-05-13.md` (historical) | The historical doc describes the incident and the fix path. No actionable operator runbook: "I see `dcore_router_duplicate_claim_total` rising — here are the steps." |
| P2 | Stuck recording recovery | `RUNBOOK-RECORDING-NOT-PLAYABLE.md` covers playback 404; no doc for "recording started but never stopped (orphan ffmpeg)" | How to identify orphaned ffmpeg processes per pod via `/api/debug/state`, force-stop, clean up the manifest |
| P2 | Transcription DLQ drain | None | `sfu_transcription_dlq_total` counter exists; no runbook on how to inspect the DLQ Redis key, replay jobs, or flush if the breaker is stuck open |

---

### 7. Debug API Maturity

**Existing endpoints** (`src/api/debug/`):
- `GET /api/debug/state` — per-pod snapshot: rooms, transports, producers, consumers, mesh pipes, HLS sessions
- `GET /api/debug/aggregate` — fans out `state` to all known cluster pods; returns merged JSON
- `GET /api/debug/cluster-membership` — dcore membership snapshot with lastSeen ages and failure detector config
- `GET /api/debug/ice-config` — resolved ICE listen infos per worker + misconfiguration warnings

| Severity | Missing Debug Endpoint | What It Would Surface | Est. Effort |
|----------|----------------------|----------------------|-------------|
| P1 | **`GET /api/debug/placement`** | Current `ChannelRouter` room-affinity registry entries (arn → owning pod, age), last N placement decisions with scores, redirect chain lengths. Today this requires reading `sfu_placement_decision_total` from Prometheus, which lags by scrape interval and loses the per-arn detail. | half-day |
| P1 | **`GET /api/debug/singletons`** | Per-group singleton status: which pod is leader, how long since last heartbeat, lock TTL remaining, whether the lock was reacquired recently. Currently requires correlating `dcore_election_leader` metrics across pods. | 2h |
| P2 | **`GET /api/debug/mesh`** enrichment | `state.mesh` exists but omits: pipe bandwidth (bytes/s rate), age of each pipe transport, last-message timestamp per remote node, orphan producer list. All data is accessible from `MeshPipeManager` — just not surfaced. | 2h |
| P2 | **`GET /api/debug/recordings`** | Currently `/api/debug/state` has `hls.activeSessions` (arn list only). Need: active recording count, per-recording state (arn, started_at, destination, bytes_written, ffmpeg pid), DLQ depth, finalize queue depth. | 2h |
| P2 | **`GET /api/debug/gossip`** | Neighbor list with per-peer: last gossip timestamp, age since last heartbeat, gossip-reported `cpuPct`/`egressBps`/`sessionCount`. `cluster-membership` shows failure-detector state; this would show the placement-load picture. | 2h |

---

## Prioritized Backlog (Wave 7)

1. **[P0] Create 3 missing runbooks** — `RUNBOOK-CLAIM-REDIRECT-LOOPS.md`, `RUNBOOK-PROXY-HOP-ERRORS.md`, `RUNBOOK-ADMISSION-REDIRECT-CHAIN.md`. Alerts are live and paging to dead links. Zero metric work required; purely documentation. **1 day.**

2. **[P0] Add WHEP latency histogram** — add `sfu_whep_duration_seconds` in `metrics.js`, instrument the WHEP handler at `src/api/channels/whep.js`, add a corresponding `SfuWhepSuccessRateLow` alert, and add a panel to the Overview dashboard. Symmetrical to WHIP. **1 day.**

3. **[P0] Per-ARN QoE histograms** — add `sfu_stream_jitter_seconds_hist`, `sfu_stream_rtt_seconds_hist`, `sfu_stream_loss_rate` histograms labeled by `arn_hash` + `kind` + `role`. Drive from the existing QoE collector tick. This unblocks the Per-ARN User QoE dashboard and enables a viewer-RTT SLO. **2 days.**

4. **[P1] Add missing alert rules** — recording finalization stall, worker restart rate, no-singleton-leader, transcription breaker open, recording upload failure rate. All counters/histograms exist; this is pure Prometheus YAML. **half-day.**

5. **[P1] Wire mediasoup worker CPU metrics for multi-worker pods** — `WorkerPool._restartWorker` already updates the counter; add the per-interval `getResourceUsage()` call across all workers in `WorkerPool`, emit `lvs_mediasoup_worker_cpu_seconds_total` and `lvs_mediasoup_worker_cpu_pct`. **2h.**

6. **[P1] Redis health metrics** — add a thin instrumentation shim on the ioredis/redis client used by `RoomMembership`, `RedisLeaseStore`, and the channel-ownership ZSET: connection state gauge, command latency histogram (sample `GET`/`SETEX`/`ZADD` at 1%), error counter. Wire a `RedisDisconnected` alert. **1 day.**

7. **[P1] Migrate `src/websocket/` console calls to pino** — `callEvents.js`, `webrtcEvents.js`, `index.js` have 65 raw `console.log/error` calls. Replace with `log.child({ subsystem: 'ws-call' })` etc. Unblocks log-based alerting on WS errors and makes `traceparent` follow these paths. **half-day.**

8. **[P1] Pod drain runbook + tap-taking procedure** — write `docs/runbooks/RUNBOOK-POD-DRAIN.md` and `docs/runbooks/RUNBOOK-TAP-TAKING.md`. Cross-reference from admission gate and fanout-skew runbooks. **half-day.**

9. **[P2] Ship Per-ARN QoE Grafana dashboard** — once histograms land (item 3), build the dashboard: p50/p95/p99 RTT/jitter, first-media latency, channel-ready flag history, consumer-wiring skew over time for a selected `arn_hash`. Template variable on `arn_hash`. **half-day.**

10. **[P2] `/api/debug/placement` + `/api/debug/singletons` endpoints** — surface room-affinity registry + last-N placement decisions + per-group singleton leader/TTL. Reduces MTTR for placement oscillation and split-brain incidents. **half-day.**

---

## Dashboard Wish List (Wave 7)

| Priority | Dashboard Name | Core Panels |
|----------|---------------|-------------|
| **1** | **Per-ARN User QoE** | Viewer RTT p50/p95/p99, jitter p95, packet loss %, first-media latency publisher/subscriber, consumer-wiring skew, channel-ready flag, active viewer count. Template var: `arn_hash`. *This is the dashboard that most directly answers "is this channel actually working for users?"* |
| **2** | **Recording Pipeline Health** | Active recordings gauge, finalize p95 latency, upload outcome rate (ok/fail), integrity grades (ok/degraded/truncated), silent-empty counter, HLS stall gauge, transcription DLQ rate, breaker state |
| **3** | **Mediasoup Worker Health** | Per-pod worker CPU pct (all workers stacked), worker restart rate, transport counts by type per worker, event-loop lag, GC pause time, heap usage |
| **4** | **Cluster / Singleton Health** | Cluster size over time, member status heatmap, per-group election leader (recording-gc/channel-reaper/metrics-agg/room-sweeper), duplicate-claim canary rate, admission gate utilization per pod |
| **5** | **Mesh-Pipe + Fan-out Quality** | Fan-out gate reason distribution (viewer\_bound vs fallback\_all), pipe-orphan targets max, consumer-wiring skew heatmap across pods and channels, mesh pipe bytes/s cross-pod matrix, stream-events unicast delivery rate |

---

## Summary

The metric foundation is strong — recording, placement, fan-out filter, DTLS/ICE, and HLS all have instrumentation. The critical gaps cluster in three areas: the **WHEP blind spot** (no latency histogram, no success-rate alert, no dashboard), the **per-arn QoE gap** (stream stats are gauges, not distributions — cannot compute percentiles), and the **runbook dead-links** (3 alert rules point to non-existent markdown files). Worker CPU, Redis health, and the `src/websocket/` console-log plague are P1s that make the cluster opaque under load but are not immediately paging gaps.
