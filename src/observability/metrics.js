const log = require('../log').child({ subsystem: 'metrics' });
// Central Prometheus metrics registry for the SFU. Uses the official
// prom-client library — replaces hand-written text formatting.
//
// Metric groups:
//   - Existing gauges/counters (kept verbatim so the Grafana dashboard and
//     Prometheus scrape configs keep working):
//       sfu_local_producers, sfu_local_consumers, sfu_pipe_count,
//       sfu_piped_producers, sfu_node_total_bitrate_bps,
//       sfu_stream_bitrate_bps, sfu_stream_packets_lost_total,
//       sfu_stream_packets_total, sfu_stream_bytes_total,
//       sfu_stream_jitter_seconds, sfu_stream_rtt_seconds,
//       sfu_pipe_stream_bitrate_bps, sfu_pipe_stream_packets_lost_total
//   - New Phase 5 metrics:
//       sfu_dtls_handshake_duration_seconds  DTLS handshake latency
//       sfu_ice_pair_selected                ICE pair selection events
//       sfu_whip_duration_seconds            WHIP request end-to-end latency
//       sfu_whep_duration_seconds            WHEP request end-to-end latency
//       sfu_mesh_pipe_bytes_total            Bytes across cross-node pipes
//       sfu_recording_duration_seconds       Recording session durations
//       sfu_recording_bytes_total            Bytes written per recording dest
//       sfu_active_transports                Live transports by type
//
// Exporting from this module directly instead of a class — metrics are
// process-global by nature (prom-client's Registry tracks references), so a
// singleton Registry keeps things simple.

// Defensive import: during rolling deploys prom-client may not yet be present
// in node_modules. Fall back to a no-op registry so the SFU boots and the
// worst case is missing metrics, not a crash loop.
// Shared stub lives in _promClientStub.js so all three metrics modules agree.
const promClient = require('./_promClientStub');
const { arnHash: _dcoreArnHash, BUCKETS, closedSet, createGuardedHistogram } = require('distributed-core');

const register = new promClient.Registry();
// Default label attached to every metric; can be overridden by explicit
// node_id labels on individual metric calls.
register.setDefaultLabels({
  node_id: process.env.NODE_ID || 'unknown'
});

// Optional: default Node.js process metrics (gc, event loop lag, heap, fds).
// Gives free panels on process health without hand-coding anything.
promClient.collectDefaultMetrics({ register, prefix: 'sfu_node_' });

// -------- Existing metrics (backwards-compatible shape) --------

const localProducers = new promClient.Gauge({
  name: 'sfu_local_producers',
  help: 'Number of active local producers on this node',
  labelNames: ['node_id'],
  registers: [register]
});

const localConsumers = new promClient.Gauge({
  name: 'sfu_local_consumers',
  help: 'Number of active local consumers on this node',
  labelNames: ['node_id'],
  registers: [register]
});

const pipeCount = new promClient.Gauge({
  name: 'sfu_pipe_count',
  help: 'Number of mesh pipe transports on this node',
  labelNames: ['node_id'],
  registers: [register]
});

const pipedProducers = new promClient.Gauge({
  name: 'sfu_piped_producers',
  help: 'Number of producers piped in from remote nodes',
  labelNames: ['node_id'],
  registers: [register]
});

const nodeTotalBitrate = new promClient.Gauge({
  name: 'sfu_node_total_bitrate_bps',
  help: 'Sum of per-stream bitrate on this node (bits per second)',
  labelNames: ['node_id'],
  registers: [register]
});

const streamBitrate = new promClient.Gauge({
  name: 'sfu_stream_bitrate_bps',
  help: 'Per-stream bitrate (bits per second)',
  // Wave 6 Stream C Wall 1b: spatial_layer + temporal_layer added so per-layer
  // bitrate is observable. `-1` is the sentinel for "non-simulcast or layer
  // unknown" (consumer.appData.spatialLayer hasn't been populated by a
  // layerschange event yet) — keeps a single-encoding consumer's series
  // dimensionally compatible with the simulcast case.
  labelNames: ['producer_id', 'kind', 'role', 'node_id', 'spatial_layer', 'temporal_layer'],
  registers: [register]
});

const streamPacketsLost = new promClient.Gauge({
  name: 'sfu_stream_packets_lost_total',
  // Gauge-typed because the legacy collector re-sets it each scrape from a
  // cumulative mediasoup counter (not a monotonic local counter we increment).
  // Kept as `_total` for dashboard backwards-compat.
  // Wave 8.5: arn_hash label added for per-ARN QoE cardinality eviction.
  help: 'Per-stream cumulative lost packets (snapshot)',
  labelNames: ['producer_id', 'kind', 'role', 'node_id', 'arn_hash'],
  registers: [register]
});

const streamPackets = new promClient.Gauge({
  name: 'sfu_stream_packets_total',
  help: 'Per-stream cumulative packet count (snapshot)',
  labelNames: ['producer_id', 'kind', 'role', 'node_id'],
  registers: [register]
});

const streamBytes = new promClient.Gauge({
  name: 'sfu_stream_bytes_total',
  help: 'Per-stream cumulative byte count (snapshot)',
  labelNames: ['producer_id', 'kind', 'role', 'node_id'],
  registers: [register]
});

// Wave 8.5 — converted from Gauge to Histogram with arn_hash label.
// Bucket boundaries tuned for typical WebRTC jitter (5ms–250ms range).
// Cardinality: producer_id × kind × role × node_id × arn_hash — evicted
// via _qoeArnLRU sweeper (below) to keep live series ≤ ~50K cluster-wide.
const streamJitter = new promClient.Histogram({
  name: 'sfu_stream_jitter_seconds',
  help: 'Per-stream jitter in seconds (histogram, Wave 8.5)',
  labelNames: ['producer_id', 'kind', 'role', 'node_id', 'arn_hash'],
  buckets: BUCKETS.jitter,
  registers: [register]
});

// Wave 8.5 — converted from Gauge to Histogram with arn_hash label.
// Bucket boundaries tuned for typical WebRTC RTT (25ms–1000ms range).
const streamRtt = new promClient.Histogram({
  name: 'sfu_stream_rtt_seconds',
  help: 'Per-stream round-trip time in seconds (histogram, Wave 8.5)',
  labelNames: ['producer_id', 'kind', 'role', 'node_id', 'arn_hash'],
  buckets: BUCKETS.rtt,
  registers: [register]
});

// Wave 8.5 — LRU cardinality eviction for per-ARN QoE histograms.
//
// Problem: 10K arns × 6 buckets × 3 metrics × 5 pods = ~900K Prometheus
// series cluster-wide. Above the comfortable ceiling.
//
// Solution: dcore createGuardedHistogram wires a CardinalityGuard to the
// primary histogram (streamRtt) and registers siblings (streamJitter +
// streamPacketsLost) so that a single eviction tombstones all three.
// Cap: 50K keys; TTL: 1h; sweep: 60s. (Phase 2 H2-B: ~-20 LOC vs bespoke
// CardinalityGuard + manual onEvict block.)
const _guardedRtt = createGuardedHistogram({
  histogram: streamRtt,
  guardLabel: 'arn_hash',
  siblings: [streamJitter, streamPacketsLost],
  guardOptions: {
    maxKeys: 50_000,
    ttlMs: 60 * 60 * 1000,   // 1h
    sweepIntervalMs: 60_000,  // 60s
  },
});
// Expose the guard directly so tests can call .size() / .sweep() on it.
const qoeGuard = _guardedRtt.guard;

/**
 * Observe jitter for a stream. `arn` is the full ARN string; it's hashed
 * internally. `producerId`, `kind`, `role` mirror the existing label set.
 * The guard touch keeps the arn_hash alive in the sweeper; eviction via
 * _guardedRtt removes all three QoE metrics for the ARN.
 */
function observeQoeJitter({ producerId, kind, role, arn, jitterSec }) {
  if (typeof jitterSec !== 'number' || !isFinite(jitterSec) || jitterSec < 0) return;
  const h = arnHash(arn);
  qoeGuard.touch(h);
  try {
    streamJitter.labels(producerId || 'unknown', kind || 'unknown', role || 'unknown', nodeLabel(), h)
      .observe(jitterSec);
  } catch (_) {}
}

/**
 * Observe RTT for a stream. Same shape as observeQoeJitter.
 * Delegates to _guardedRtt.observe() which does guard.touch() + histogram.observe()
 * in one call.
 */
function observeQoeRtt({ producerId, kind, role, arn, rttSec }) {
  if (typeof rttSec !== 'number' || !isFinite(rttSec) || rttSec < 0) return;
  const h = arnHash(arn);
  try {
    _guardedRtt.observe({
      producer_id: producerId || 'unknown',
      kind: kind || 'unknown',
      role: role || 'unknown',
      node_id: nodeLabel(),
      arn_hash: h,
    }, rttSec);
  } catch (_) {}
}

// hub#801: Framerate and keyframe interval monitoring
const streamFps = new promClient.Gauge({
  name: 'sfu_stream_fps',
  help: 'Per-stream frames per second',
  labelNames: ['producer_id', 'kind', 'role', 'node_id'],
  registers: [register]
});

const streamKeyframeInterval = new promClient.Gauge({
  name: 'sfu_stream_keyframe_interval_seconds',
  help: 'Per-stream keyframe interval in seconds',
  labelNames: ['producer_id', 'kind', 'role', 'node_id'],
  registers: [register]
});

const pipeStreamBitrate = new promClient.Gauge({
  name: 'sfu_pipe_stream_bitrate_bps',
  help: 'Per-piped-stream bitrate (bits per second)',
  labelNames: ['producer_id', 'kind', 'remote_node', 'node_id'],
  registers: [register]
});

const pipeStreamPacketsLost = new promClient.Gauge({
  name: 'sfu_pipe_stream_packets_lost_total',
  help: 'Per-piped-stream cumulative lost packets (snapshot)',
  labelNames: ['producer_id', 'kind', 'remote_node', 'node_id'],
  registers: [register]
});

// -------- New Phase 5 metrics --------

const dtlsHandshakeDuration = new promClient.Histogram({
  name: 'sfu_dtls_handshake_duration_seconds',
  help: 'DTLS handshake duration, from transport creation to DTLS connected/failed',
  labelNames: ['node_id', 'result'], // result: success|timeout|error
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5, 10],
  registers: [register]
});

const icePairSelected = new promClient.Counter({
  name: 'sfu_ice_pair_selected',
  help: 'ICE candidate pair selection events',
  labelNames: ['node_id', 'local_type', 'remote_type', 'protocol'],
  registers: [register]
});

const whipDuration = new promClient.Histogram({
  name: 'sfu_whip_duration_seconds',
  help: 'WHIP POST end-to-end duration (parse offer → 201 response)',
  labelNames: ['node_id', 'outcome'], // outcome: see EXCHANGE_OUTCOMES
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5],
  registers: [register]
});

const whepDuration = new promClient.Histogram({
  name: 'sfu_whep_duration_seconds',
  help: 'WHEP POST end-to-end duration (parse offer → 201 response)',
  labelNames: ['node_id', 'outcome'], // outcome: see EXCHANGE_OUTCOMES
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5],
  registers: [register]
});

const meshPipeBytes = new promClient.Counter({
  name: 'sfu_mesh_pipe_bytes_total',
  help: 'Bytes transferred across cross-node mesh pipes',
  labelNames: ['node_id', 'direction', 'remote_node'], // direction: in|out
  registers: [register]
});

// Per-pod egress bytes sent to WebRTC consumers — i.e. bytes leaving the SFU
// toward subscribers' browsers. This is the dominant AWS cost line (DataTransfer-
// Out), ~200× compute at 10K peers per the Wave-5 cost audit. Without this
// counter, optimizing the dominant cost was guesswork. Delta-accumulated from
// consumer.getStats().byteCount in the QoE collector tick. Kept low-cardinality
// (node_id + kind only) — per-peer attribution belongs in QoE traces, not prom.
const egressBytes = new promClient.Counter({
  name: 'sfu_egress_bytes_total',
  help: 'Bytes sent to WebRTC consumers (browser egress, drives DataTransfer-Out cost)',
  labelNames: ['node_id', 'kind'], // kind: audio|video|screen
  registers: [register]
});

// Fan-out filter observability — proves MESH_FANOUT_FILTER_ENABLED works
// as designed in production. Without these signals, a silently-regressed
// filter (e.g. RoomMembership leak, env flag flipped without the
// roomMembership dep wired) would degrade to fan-to-all undetected.
//
// reason ∈ {viewer_bound, fallback_all, membership_unknown, no_filter}
//   viewer_bound       — filter engaged AND viewer set non-empty (the
//                        good path; counts produce decisions filtered to
//                        viewer pods)
//   fallback_all       — filter engaged AND viewer set empty (warmup
//                        race or genuine no-viewer state; degraded mode)
//   membership_unknown — getViewerPodsForArn threw; defensive fan-to-all
//   no_filter          — flag off or roomMembership null (legacy path)
//   fenced             — fan-out refused: this pod's channel lease fenced
//                        (lane V1); nothing was piped
// 'other' included so closedSet can use it as fallback; incMeshPipeOpen
// still bumps metricLabelDropped when coerce() falls back to 'other'.
const _MESH_PIPE_OPEN_REASONS = closedSet(
  ['viewer_bound', 'fallback_all', 'membership_unknown', 'no_filter', 'fenced', 'other'],
  { fallback: 'other' }
);
const meshPipeOpenTotal = new promClient.Counter({
  name: 'sfu_mesh_pipe_open_total',
  help: 'Fan-out decisions by gate reason — measures viewer-filter effectiveness',
  labelNames: ['node_id', 'reason'],
  registers: [register]
});

// Cross-cut with sfu_session_consumers_per_pod: when this pod holds piped
// producers for an arn but has zero local consumer transports for that
// arn, the producer-side filter leaked. Sweep this gauge on the same tick
// that publishes the consumers gauge (fanoutSnapshot).
const pipeOrphanTargets = new promClient.Gauge({
  name: 'sfu_pipe_orphan_targets',
  help: 'Per-pod count of piped producers whose arn has zero local consumers (membership leak indicator)',
  labelNames: ['node_id'],
  registers: [register]
});

const recordingDuration = new promClient.Histogram({
  name: 'sfu_recording_duration_seconds',
  help: 'Recording session total duration',
  labelNames: ['node_id', 'destination'], // destination: local|s3|gcs|azure
  buckets: [1, 5, 15, 30, 60, 300, 900, 1800, 3600],
  registers: [register]
});

const recordingBytes = new promClient.Counter({
  name: 'sfu_recording_bytes_total',
  help: 'Bytes written per recording destination',
  labelNames: ['node_id', 'destination'],
  registers: [register]
});

const activeTransports = new promClient.Gauge({
  name: 'sfu_active_transports',
  help: 'Active transports on this node, broken down by type',
  labelNames: ['node_id', 'type'], // type: producer|consumer|pipe|plain-recording
  registers: [register]
});

// Pod-level admission-control gauge. Exposed so operators can see how close a
// pod is to the MAX_TRANSPORTS_PER_POD ceiling at any moment — drives autoscaler
// HPA decisions and 503 spikes on the WHIP/WHEP entry path.
const podTransportCount = new promClient.Gauge({
  name: 'sfu_pod_transport_count',
  help: 'Current number of WebRTC transports on this pod (used for admission control)',
  labelNames: ['node_id'],
  registers: [register]
});

// hub#1236 — first-media SLI. Distinguishes "WHIP returned 201" from
// "media is actually flowing." Recorded at the producer side (publisher
// transport-create → first RTP packet seen on the producer) and at the
// consumer side (consumer-create → first RTP delivered to the consumer).
// kind="screen" is set when the participantId carries the `:screen`
// sub-pid; bounded cardinality 3 kinds × 2 roles = 6 series per pod.
const sessionFirstMedia = new promClient.Histogram({
  name: 'sfu_session_first_media_seconds',
  help: 'Time from transport creation to first RTP observed at producer (publisher) or first RTP delivered at consumer (subscriber)',
  labelNames: ['node_id', 'kind', 'role'],
  buckets: [0.1, 0.25, 0.5, 1, 2, 3, 5, 10],
  registers: [register]
});

// hub#1236 — fan-out skew gauges. Per-arn (sha256(arn)[0:8] as arn_hash
// label so cardinality stays under ~64 at 1000-channel scale; a hot
// channel that should be visible to 5 viewers shows up as
// `expected=5, actual=4` until we close the gap. Drives the
// SfuConsumerWiringSkew alert (actual/expected < 0.95 for 2m).
const fanoutExpected = new promClient.Gauge({
  name: 'sfu_session_fanout_expected_consumers',
  help: 'Expected number of consumers per arn (= local producers × (room participants - 1)) — what we should see if fan-out is healthy',
  labelNames: ['node_id', 'arn_hash'],
  registers: [register]
});

const fanoutActual = new promClient.Gauge({
  name: 'sfu_session_fanout_actual_consumers',
  help: 'Actual number of consumers wired on this pod for this arn (sum of appData.consumers across consumer transports for the room)',
  labelNames: ['node_id', 'arn_hash'],
  registers: [register]
});

// Per-pod consumer-wiring completeness gauge. Formerly aliased from a
// deprecated metric that misled on-call into reading it as a
// cluster-wide fan-out balance signal — it is not.
// It measures one thing: on THIS pod, for this arn, what fraction of
// the consumer transports we should have wired are actually wired.
const consumerWiringSkew = new promClient.Gauge({
  name: 'sfu_session_consumer_wiring_skew',
  help: 'Per-arn ratio of actual / expected consumer transports wired on this pod. 1.0 means every viewer for the arn has wired a consumer to every locally-known producer for the arn. NOT a cluster fan-out balance gauge — measures per-pod wiring completeness only.',
  labelNames: ['node_id', 'arn_hash'],
  registers: [register]
});

// Per-(arn × pod × kind) consumer count. Lets operators see which pod is
// carrying the most viewers for a given arn — the existing per-arn series
// (fanoutActual) is pod-local and only reflects this pod's share, so
// summing across pods in Prometheus (`sum by (arn_hash, kind) (...)`)
// reveals the cluster-wide fan-out distribution.
//
// Cardinality: arn_hash × kind × node_id. We only emit for arns with >0
// local consumers (dead arns are removed via clearConsumersPerPod), so
// the in-practice ceiling is "active arns × 3 kinds" per pod — a
// healthy 1000-channel cluster sits around ~3000 series per pod.
const consumersPerPod = new promClient.Gauge({
  name: 'sfu_session_consumers_per_pod',
  help: 'Count of consumer transports on this pod for the given arn + kind. Multi-pod cluster sums give per-arn fan-out distribution.',
  labelNames: ['node_id', 'arn_hash', 'kind'],
  registers: [register]
});

// Per-pod gauge of currently-active screen-share publishers. The WHIP
// path increments on every screen-share WHIP open (detected via the
// `:screen` sub-pid convention) and decrements on the producer's close
// observer. A clamp to >=0 in the helpers guards against the rare
// double-dec on shutdown.
//
// Cardinality: 1 series per pod (node_id only) — keeps the gauge
// cheap at 1000-pod scale while still answering "is screen-share
// active right now?" without arn cross-cut. Sum across pods in
// Prometheus for the cluster-wide count.
const screenSharePublishersActive = new promClient.Gauge({
  name: 'sfu_screen_share_publishers_active',
  help: 'Currently-active screen-share publishers on this pod. WHIP-side gauge — increments on every :screen sub-pid WHIP open, decrements on producer close. Sum across pods for the cluster-wide concurrent screen-share count.',
  labelNames: ['node_id'],
  registers: [register]
});

// Per-arn channel-ready gauge — flips to 1 the moment the first WHIP
// publisher transport reaches DTLS=connected for the arn (i.e. the
// channel is genuinely joinable from the SFU side), and flips back to
// 0 when RoomManager closes the room. Disambiguates the 5 hangout
// failure classes documented in
// realtime-examples/e2e/tests/hangout/FAILURE-MODES.md:
//
//   - announce-race        → channelReady=1 but gateway hasn't published
//                            the discovery event yet
//   - ARN mismatch         → channelReady absent on the arn the FE expects
//   - capacity-counter drift → channelReady=1 but transports rejected
//   - stale presence after SFU GC → channelReady was 1, now 0
//   - join-while-empty     → channelReady=0 when the FE tries to join
//
// Without this, every failure surfaces as the same generic pixel-variance
// timeout in Playwright.
const channelReady = new promClient.Gauge({
  name: 'sfu_channel_ready',
  help: 'Per-arn channel-ready flag — 1 when at least one WHIP publisher has reached DTLS=connected and the channel is genuinely joinable from this pod. 0 before that and after the room closes.',
  labelNames: ['node_id', 'arn_hash'],
  registers: [register]
});

// Counter for label values dropped due to closed-set validation. Mirrors
// the discipline applied elsewhere (producer-state outcomes, first-media
// kinds): if a future code path leaks an unexpected `kind`, it lands in a
// bounded 'other' label and bumps this counter so the leak is visible
// without exploding cardinality.
const metricLabelDropped = new promClient.Counter({
  name: 'sfu_metric_label_dropped_total',
  help: 'Metric writes whose label value was outside the closed set and was collapsed to "other"',
  labelNames: ['node_id', 'metric', 'label'],
  registers: [register]
});

// hub#1255 — recording finalize SLI. Records wall-clock from
// stopRecording() entry to the per-record manifest having been
// persisted (record returned from stopRecording). Decomposes user
// complaints like "recording finished 10min ago but playback still
// 404s" into the three observable stages (compose, upload, manifest).
// Cardinality: 4 destinations × 2 outcomes × pod count.
const recordingFinalize = new promClient.Histogram({
  name: 'sfu_recording_finalize_seconds',
  help: 'Recording finalize tail: stopRecording() entry → record persisted (compose + upload + manifest stages combined)',
  labelNames: ['node_id', 'destination', 'outcome'],
  buckets: [1, 5, 10, 30, 60, 120, 300, 600],
  registers: [register]
});

// Bug 1 + Bug 3 — transcription enqueue DLQ + circuit breaker SLIs.
// transcriptionDlqTotal: counter of jobs moved into the DLQ, labeled by
//   the reason the enqueue/processing path gave up on the live queue.
//   Reasons are a closed set: max_attempts | rate_limited |
//   validation_error | redis_error | breaker_open | unknown.
// transcriptionBreakerState: gauge for the breaker state of the
//   transcription enqueue pipeline (0=closed, 1=open, 2=half_open).
//   A single per-pod gauge keeps cardinality bounded.
const transcriptionDlqTotal = new promClient.Counter({
  name: 'sfu_transcription_dlq_total',
  help: 'Transcription jobs routed to the DLQ, labeled by reason',
  labelNames: ['node_id', 'reason'],
  registers: [register],
});
const transcriptionBreakerState = new promClient.Gauge({
  name: 'sfu_transcription_breaker_state',
  help: 'Transcription enqueue circuit-breaker state (0=closed, 1=open, 2=half_open)',
  labelNames: ['node_id'],
  registers: [register],
});

// Bug 2 — recording S3 multipart upload SLIs.
// recordingUploadBytesTotal: cumulative bytes uploaded by the S3 lib-storage
//   multipart path. Labeled by destination so a future GCS/Azure backend
//   can write to the same counter.
// recordingUploadSeconds: per-upload wall-clock latency histogram, labeled
//   by destination + outcome. Buckets sized for hangout-recording (a few
//   hundred MB) up to long-form (multi-GB).
const recordingUploadBytesTotal = new promClient.Counter({
  name: 'sfu_recording_upload_bytes_total',
  help: 'Bytes uploaded by the recording uploader (multipart-aware)',
  labelNames: ['node_id', 'destination'],
  registers: [register],
});
const recordingUploadSeconds = new promClient.Histogram({
  name: 'sfu_recording_upload_seconds',
  help: 'Recording upload wall-clock latency (multipart Upload.done())',
  labelNames: ['node_id', 'destination', 'outcome'],
  buckets: [0.1, 0.5, 1, 2, 5, 10, 30, 60, 120, 300, 600],
  registers: [register],
});

// Keep this list in sync with the reason table in
// src/recording/TranscriptionJobEnqueuer.js. It is the whole point of that
// split: every enqueue failure used to be reported as `redis_error`, and
// when the real cause was `client.rPush is not a function` the metric sent
// an operator to look at a Redis that was perfectly healthy. If a reason
// the enqueuer emits is missing here, closedSet silently coerces it to
// `unknown` and the dashboard goes back to lying — quieter than before,
// because the log line and the DLQ entry now disagree with the graph.
const _TRANSCRIPTION_DLQ_REASONS = closedSet(
  [
    // Retry/backpressure outcomes.
    'max_attempts', 'rate_limited', 'validation_error', 'breaker_open',
    // Enqueue-transport outcomes — see TranscriptionJobEnqueuer header.
    'redis_unconfigured',  // no redis handle was supplied at all
    'client_shape_error',  // handle isn't a node-redis client (rPush missing)
    'redis_disconnected',  // real client reporting itself not open
    'redis_error',         // genuine rPush failure
    'mq_error',            // message-queue transport refused/unreachable
    'unknown',
  ],
  { fallback: 'unknown' }
);
function incTranscriptionDlq(reason) {
  const r = _TRANSCRIPTION_DLQ_REASONS.coerce(reason);
  try { transcriptionDlqTotal.labels(nodeLabel(), r).inc(); } catch (_) {}
}
function setTranscriptionBreakerState(state) {
  // state: 'closed' | 'open' | 'half_open'
  const map = { closed: 0, open: 1, half_open: 2 };
  const v = Object.prototype.hasOwnProperty.call(map, state) ? map[state] : 0;
  try { transcriptionBreakerState.labels(nodeLabel()).set(v); } catch (_) {}
}
function incRecordingUploadBytes(destination, bytes) {
  if (!bytes || bytes <= 0) return;
  const dest = _DESTINATIONS.coerce(destination);
  try { recordingUploadBytesTotal.labels(nodeLabel(), dest).inc(bytes); } catch (_) {}
}
function observeRecordingUpload({ destination, durationSec, outcome }) {
  const dest = _DESTINATIONS.coerce(destination);
  const out = outcome === 'fail' ? 'fail' : 'ok';
  if (typeof durationSec === 'number' && isFinite(durationSec) && durationSec >= 0) {
    try { recordingUploadSeconds.labels(nodeLabel(), dest, out).observe(durationSec); } catch (_) {}
  }
}

// hub#1356 — HLS segment-roll SLI. Surface for "HLS playback cut off after
// the first few seconds" (hub#1354 class of bug). The gauge tracks
// seconds-since-last-segment-roll per active HLS arn; the counter
// increments each time the watchdog observes a stall threshold cross.
// Together they answer "is ffmpeg still rolling segments?" without
// requiring an SSH-into-pod-and-ls dance.
//
// Cardinality: per-arn (hashed via arnHash) — at most one entry per
// active HLS session. Removed on session cleanup via clearHlsSession.
const hlsSegmentSecondsSinceRoll = new promClient.Gauge({
  name: 'sfu_hls_segment_seconds_since_last_roll',
  help: 'Seconds since the most recent HLS segment file was written for this arn (0 = healthy; >3x hls_time = ffmpeg stalled)',
  labelNames: ['node_id', 'arn_hash'],
  registers: [register]
});
const hlsSegmentWatchdog = new promClient.Counter({
  name: 'sfu_hls_segment_watchdog_total',
  help: 'Count of HLS sessions where the segment-roll watchdog detected a stall (>3x hls_time since last write)',
  labelNames: ['node_id', 'arn_hash'],
  registers: [register]
});

// Wave 6 Stream C Wall 1b — per-consumer active simulcast layer.
//
// Tracks the current spatial/temporal layer mediasoup has selected for
// each consumer. Driven by `consumer.on('layerschange', ...)`. The label
// set is high-cardinality by `consumer_id`, but per-consumer series are
// cleaned up via `clearConsumerActiveLayer` on consumer close, so the
// in-memory footprint scales with live viewers, not lifetime viewers.
//
// `spatial`/`temporal` are stringified ints; the sentinel `-1` represents
// the "no preference / unset" state (initial value before mediasoup
// emits a layerschange — also what we set when a viewer sends no
// Prefer-Layer header at all).
const consumerActiveLayer = new promClient.Gauge({
  name: 'sfu_consumer_active_layer',
  help: 'Currently-active spatial/temporal simulcast layer per WHEP consumer (driven by mediasoup layerschange events)',
  labelNames: ['node_id', 'consumer_id', 'kind', 'spatial', 'temporal'],
  registers: [register]
});

// Track which (consumer_id) currently has an active series so
// `clearConsumerActiveLayer` can wipe every layer-tuple variant a single
// consumer wandered through (otherwise a consumer that walked s=0→s=1
// would leak both series until process exit).
const _consumerActiveLayerSeen = new Map(); // consumerId -> Set<`kind|spatial|temporal`>

function _layerStr(v) {
  if (v == null) return '-1';
  if (!Number.isFinite(v)) return '-1';
  return String(Math.trunc(v));
}

const _CONSUMER_LAYER_KINDS = closedSet(['audio', 'video', 'screen'], { fallback: 'video' });
function setConsumerActiveLayer({ consumerId, kind, spatial, temporal }) {
  if (!consumerId) return;
  const k = _CONSUMER_LAYER_KINDS.coerce(kind);
  const s = _layerStr(spatial);
  const t = _layerStr(temporal);
  // Remove the prior series for this consumer (if any) before stamping
  // the new one — without this we'd leave a stale `spatial=0` gauge
  // sitting at 1 forever after a layerswitch to spatial=1.
  const prior = _consumerActiveLayerSeen.get(consumerId);
  if (prior) {
    for (const key of prior) {
      const [pk, ps, pt] = key.split('|');
      try { consumerActiveLayer.remove(nodeLabel(), consumerId, pk, ps, pt); } catch (_) {}
    }
    prior.clear();
  }
  try { consumerActiveLayer.labels(nodeLabel(), consumerId, k, s, t).set(1); } catch (_) {}
  const set = prior || new Set();
  set.add(`${k}|${s}|${t}`);
  _consumerActiveLayerSeen.set(consumerId, set);
}

function clearConsumerActiveLayer(consumerId) {
  if (!consumerId) return;
  const prior = _consumerActiveLayerSeen.get(consumerId);
  if (!prior) return;
  for (const key of prior) {
    const [pk, ps, pt] = key.split('|');
    try { consumerActiveLayer.remove(nodeLabel(), consumerId, pk, ps, pt); } catch (_) {}
  }
  _consumerActiveLayerSeen.delete(consumerId);
}

// State-machine P0 (audit finding #3) — zombie CLAIMED channel sweep.
// Incremented each time ChannelReaper.runZombieSweep() releases a channel
// that has been CLAIMED for > ZOMBIE_TIMEOUT_MS with no active producer.
// The incident class: WHIP client drops before SDP completes → lease
// heartbeats forever → subsequent WHIPs for that ARN are 307'd to a pod
// with no room and no producer → NO_PRODUCERS loop until pod restart.
// Labeled by node_id only; cardinality is bounded (one counter per pod).
const zombieChannelReleased = new promClient.Counter({
  name: 'sfu_zombie_channel_released_total',
  help: 'CLAIMED channel leases released by the zombie-sweep (no active producer after ZOMBIE_TIMEOUT_MS)',
  labelNames: ['node_id'],
  registers: [register],
});

// Wave 9.4 / H18 — per-worker transport eviction counter (WorkerPool._restartWorker).
// Incremented each time closeTransportsForWorker() evicts a stale handle from
// TransportManager after a mediasoup worker crash and restart. Labeled by
// worker_id so per-worker crash frequency is observable in production.
// Cardinality: worker_count × pod_count — trivially bounded (typically ≤8 workers/pod).
// Alert: sustained non-zero rate indicates a worker instability pattern that may
// require per-worker resource limits or mediasoup version investigation.
const workerEvictedTransports = new promClient.Counter({
  name: 'lvs_worker_evicted_transports_total',
  help: 'WebRTC transport handles evicted from TransportManager after a mediasoup worker crash (closeTransportsForWorker)',
  labelNames: ['node_id', 'worker_id'],
  registers: [register],
});

// Wave 8 Stream 8.7 — recording crash recovery.
// Incremented by the recording-sweeper worker each time it transitions an
// orphaned recording session (pod died mid-recording) to state=failed:incomplete.
// reason ∈ {pod_died, lease_expired, unknown}.
// Cardinality: 3 reasons × pod count — trivially bounded.
// Runbook: alert when this counter is rising AND
//   lvs_recording_orphan_adopted_total / sfu_recording_started_total > 0.01
//   (>1% of recordings are crashing) — indicates pod stability issue.
const recordingOrphanAdopted = new promClient.Counter({
  name: 'lvs_recording_orphan_adopted_total',
  help: 'Recording sessions adopted by the sweeper after pod death (state=failed:incomplete)',
  labelNames: ['node_id', 'reason'],
  registers: [register],
});

function incZombieChannelReleased() {
  try { zombieChannelReleased.labels(nodeLabel()).inc(); } catch (_) { /* defensive */ }
}

// Wave 9.4 / H18 — increment the worker-evicted-transports counter.
// workerId: string or number identifying the crashed worker (typically the
// worker index). count: number of transport handles evicted (default 1).
function incWorkerEvictedTransports(workerId, count = 1) {
  const wid = workerId != null ? String(workerId) : 'unknown';
  const n = Math.max(1, Math.floor(Number(count)) || 1);
  try { workerEvictedTransports.labels(nodeLabel(), wid).inc(n); } catch (_) { /* defensive */ }
}

// Wave 8 Stream 8.7 — recording orphan adoption counter helper.
// reason ∈ {pod_died, lease_expired, unknown} — closed set enforced at call site
// (recording-sweeper.js).
function incRecordingOrphanAdopted(reason) {
  const r = typeof reason === 'string' && reason.length < 32 ? reason : 'unknown';
  try { recordingOrphanAdopted.labels(nodeLabel(), r).inc(); } catch (_) { /* defensive */ }
}

// Wave 8 Security P0 — query-param token deprecation counter.
// Counts every request that used ?token= instead of Authorization: Bearer.
// path ∈ {playback, chat_ws} — closed set; one series per endpoint per pod.
// Operator action: when this counter has been at zero for ≥1 week, flip
// LVS_LEGACY_QUERY_TOKEN_ENABLED=false to enforce header-only auth.
const authQueryTokenTotal = new promClient.Counter({
  name: 'lvs_auth_query_token_total',
  help: 'Requests that used the deprecated ?token= query param instead of Authorization: Bearer',
  labelNames: ['node_id', 'path'],
  registers: [register],
});

// Wave 7 — HS256 deprecation gate.
// Counts every HS256 token accepted while LVS_JWT_HS256_ALLOWED=true.
// Labels:
//   caller — value of the `iss` JWT claim, falling back to 'unknown'.
//   iss    — same as caller; retained as a separate dimension so existing
//             dashboards that filter by iss work without joining on caller.
// Operator action: when this counter has been at zero for ≥1 week, flip
// LVS_JWT_HS256_ALLOWED=false to enforce the RS256/JWKS-only path.
const hs256AcceptanceTotal = new promClient.Counter({
  name: 'lvs_auth_hs256_acceptance_total',
  help: 'HS256 tokens accepted while LVS_JWT_HS256_ALLOWED=true — retire HS256 when this counter is zero for a week',
  labelNames: ['node_id', 'caller', 'iss'],
  registers: [register],
});

// Wave 6 Stream D — StreamEventsHub membership-aware unicast.
// Counts each peer.sendToPeer('stream-events', ...) the local hub issued —
// i.e. one increment per (event, recipient pod). Cardinality stays at one
// series per pod (node_id only) so the cluster-wide rate is just sum() over
// the series. Used to verify the peer transport is actually delivering
// during the 'dual' phase before flipping the default to 'peer'.
const streamEventsTargetedDelivered = new promClient.Counter({
  name: 'sfu_stream_events_targeted_delivered_total',
  help: 'StreamEventsHub events sent to a specific peer pod via PeerMessaging (one per recipient per event)',
  labelNames: ['node_id'],
  registers: [register]
});

// -------- Helper API --------

function nodeLabel() {
  return process.env.NODE_ID || 'unknown';
}

const _DTLS_RESULTS = closedSet(['success', 'timeout', 'error'], { fallback: 'error' });
function observeDtlsHandshake(result, durationSec) {
  const valid = _DTLS_RESULTS.coerce(result);
  dtlsHandshakeDuration.labels(nodeLabel(), valid).observe(Math.max(0, durationSec));
}

function incIcePairSelected({ local_type, remote_type, protocol }) {
  icePairSelected.labels(
    nodeLabel(),
    String(local_type || 'unknown'),
    String(remote_type || 'unknown'),
    String(protocol || 'unknown')
  ).inc();
}

// Outcome label values for sfu_whip_duration_seconds and
// sfu_whep_duration_seconds. Each request records exactly one.
//   success           201 (or an idempotent replay of one)
//   client_error      the request was refused for the client's reasons:
//                     bad body/SDP, unsupported offer, identity/denylist,
//                     no producer yet (425/409), viewer limit, idempotency
//                     conflict or still pending
//   rejected_capacity admission gate saturated or pod at its transport cap
//   unavailable       transient routing/lifecycle refusal: pod draining,
//                     channel lease fenced, ownership elsewhere and this
//                     pod may not forward
//   redirected        307 admission-gate pickoff
//   proxied           forwarded to another pod; that pod records its own
//   server_error      anything else (5xx)
// Success rate (prometheus-rules.yaml) = success / (success + server_error
// + rejected_capacity).
const EXCHANGE_OUTCOMES = Object.freeze([
  'success', 'client_error', 'rejected_capacity', 'unavailable', 'redirected', 'proxied', 'server_error',
]);
const _EXCHANGE_OUTCOME_SET = new Set(EXCHANGE_OUTCOMES);

function _exchangeOutcome(outcome) {
  return _EXCHANGE_OUTCOME_SET.has(outcome) ? outcome : 'server_error';
}

/** Outcome label for a response status when no explicit outcome was set. */
function outcomeForStatus(status) {
  const code = Number(status) || 0;
  if (code >= 200 && code < 300) return 'success';
  if (code >= 300 && code < 400) return 'redirected';
  if (code >= 400 && code < 500) return 'client_error';
  return 'server_error';
}

function observeWhip(outcome, durationSec) {
  whipDuration.labels(nodeLabel(), _exchangeOutcome(outcome)).observe(Math.max(0, durationSec));
}

function observeWhep(outcome, durationSec) {
  whepDuration.labels(nodeLabel(), _exchangeOutcome(outcome)).observe(Math.max(0, durationSec));
}

function incMeshBytes({ direction, remote_node, bytes }) {
  if (!bytes || bytes <= 0) return;
  const dir = direction === 'in' ? 'in' : 'out';
  meshPipeBytes.labels(nodeLabel(), dir, String(remote_node || 'unknown')).inc(bytes);
}

// Shared recording-destination validator — used by observeRecording,
// recordRecordingStarted, recordRecordingCompleted, observeSegmentUpload,
// incRecordingUploadBytes, and observeRecordingUpload.
const _DESTINATIONS = closedSet(['local', 's3', 'gcs', 'azure'], { fallback: 'local' });

// Bump cumulative browser-egress bytes for a consumer-side sample. Kind comes
// from the mediasoup consumer.kind (audio|video) plus a 'screen' bucket the
// caller can pass when the producer is a screen-share sub-pid.
const _EGRESS_KINDS = closedSet(['audio', 'video', 'screen'], { fallback: 'video' });
function incEgressBytes({ kind, bytes }) {
  if (!bytes || bytes <= 0) return;
  const k = _EGRESS_KINDS.coerce(kind);
  egressBytes.labels(nodeLabel(), k).inc(bytes);
}

function incMeshPipeOpen(reason) {
  const r = _MESH_PIPE_OPEN_REASONS.coerce(reason);
  if (r === 'other') {
    // Unknown reason collapsed to 'other' — bump the label-drop counter so
    // the leak is observable (same discipline as setConsumersPerPod).
    try {
      metricLabelDropped.labels(nodeLabel(), 'mesh_pipe_open', 'reason').inc();
    } catch (_) { /* swallow — defensive against missing counter */ }
  }
  meshPipeOpenTotal.labels(nodeLabel(), r).inc();
}

function setPipeOrphanTargets(count) {
  if (typeof count !== 'number' || !isFinite(count) || count < 0) return;
  pipeOrphanTargets.labels(nodeLabel()).set(count);
}

function observeRecording({ destination, durationSec, bytes }) {
  const dest = _DESTINATIONS.coerce(destination);
  if (typeof durationSec === 'number' && isFinite(durationSec) && durationSec >= 0) {
    recordingDuration.labels(nodeLabel(), dest).observe(durationSec);
  }
  if (typeof bytes === 'number' && isFinite(bytes) && bytes > 0) {
    recordingBytes.labels(nodeLabel(), dest).inc(bytes);
  }
}

// P2 — recording lifecycle counters. Distinct from `observeRecording`
// (which captures byte/duration histograms on completion); these are
// outcome counters that drive alert rules like "recording success rate
// < 95%". Bounded labels: destination + outcome.
const recordingStarted = new promClient.Counter({
  name: 'sfu_recording_started_total',
  help: 'Recordings started, labeled by destination',
  labelNames: ['node_id', 'destination'],
  registers: [register],
});

const recordingCompleted = new promClient.Counter({
  name: 'sfu_recording_completed_total',
  help: 'Recordings completed, labeled by destination and outcome (ok|fail)',
  labelNames: ['node_id', 'destination', 'outcome'],
  registers: [register],
});

const recordingFfmpegExit = new promClient.Counter({
  name: 'sfu_recording_ffmpeg_exit_total',
  help: 'ffmpeg process exits by classification (normal|signal|crash)',
  labelNames: ['node_id', 'code_class'],
  registers: [register],
});

const recordingActive = new promClient.Gauge({
  name: 'sfu_recording_active',
  help: 'Number of recordings currently in progress',
  labelNames: ['node_id'],
  registers: [register],
});

const segmentUploadDuration = new promClient.Histogram({
  name: 'sfu_segment_upload_duration_seconds',
  help: 'Per-segment storage upload latency',
  labelNames: ['node_id', 'destination', 'outcome'],
  buckets: [0.01, 0.05, 0.1, 0.5, 1, 2, 5, 10, 30],
  registers: [register],
});

// ADR-001 cross-cutting #9 — observability for the new
// DirectTransport-based capture path. Two new series:
//
//   sfu_recording_rtp_gap_ms — distribution of gap durations between
//     consecutive RTP packets per leg. Alerts on mid-recording RTP loss
//     before it becomes a consumer complaint. Buckets sized for typical
//     audio (~20ms) up to "something really stalled" (~10s).
//
//   sfu_recording_reorder_drops_total — packets dropped by the
//     RtpReorderBuffer's overflow protection or as too-late. Indicates
//     either upstream packet loss bursts or reorder-window misconfig.
const recordingRtpGap = new promClient.Histogram({
  name: 'sfu_recording_rtp_gap_ms',
  help: 'Milliseconds since the previous RTP packet on a recording leg (mid-recording loss signal)',
  labelNames: ['node_id', 'kind'],
  buckets: [10, 25, 50, 100, 250, 500, 1000, 2500, 10000],
  registers: [register],
});

const recordingReorderDrops = new promClient.Counter({
  name: 'sfu_recording_reorder_drops_total',
  help: 'RTP packets dropped by the recording reorder buffer (late, duplicate, overflow, malformed)',
  labelNames: ['node_id', 'kind', 'reason'],
  registers: [register],
});

/**
 * ADR-001 — single observer fired from DirectConsumerToFfmpeg.onEvent.
 * Routes the bridge's lifecycle events to the right metrics so neither
 * the bridge nor RecordingManager need to know prom-client.
 *
 * @param {'rtp'|'send'|'gap'|'pause'|'resume'|'drop'|'send-error'} event
 * @param {object} detail  may carry { kind, reason, gapMs, ... }
 */
function observeRecordingBridge(event, detail) {
  const kind = (detail && detail.kind) || 'unknown';
  if (event === 'gap') {
    try { recordingRtpGap.labels(nodeLabel(), kind).observe(Number(detail && detail.gapMs) || 0); } catch (_) {}
    return;
  }
  if (event === 'drop') {
    const reason = (detail && detail.reason) || 'unknown';
    try { recordingReorderDrops.labels(nodeLabel(), kind, reason).inc(); } catch (_) {}
    return;
  }
  // Other events (rtp/send/pause/resume/send-error) are logged at the
  // call site but don't have their own counters yet — they'll get one
  // in Wave 2.4 if dashboards need them.
}

const webhookDelivery = new promClient.Counter({
  name: 'sfu_webhook_delivery_total',
  help: 'Outbound webhook delivery attempts by event and outcome',
  labelNames: ['node_id', 'event', 'outcome'],
  registers: [register],
});

// Cross-repo drift (Audit-4 finding #1) — which env var name is supplying
// the HMAC signing secret on this pod. var_name ∈ {LVS_WEBHOOK_SECRET,
// WEBHOOK_HMAC_SECRET, none}. Incremented once at startup so the metric
// appears in the very first scrape.  Operators can alert on var_name="none"
// to catch un-provisioned pods before a silent recording-loss incident.
const webhookSigningVar = new promClient.Counter({
  name: 'lvs_webhook_signing_var_total',
  help: 'Which env var name supplied the HMAC signing secret at startup (var_name: LVS_WEBHOOK_SECRET | WEBHOOK_HMAC_SECRET | none)',
  labelNames: ['node_id', 'var_name'],
  registers: [register],
});

function recordRecordingStarted(destination) {
  const dest = _DESTINATIONS.coerce(destination);
  try { recordingStarted.labels(nodeLabel(), dest).inc(); } catch (_) {}
}

function recordRecordingCompleted(destination, outcome /* 'ok' | 'fail' */) {
  const dest = _DESTINATIONS.coerce(destination);
  const out = outcome === 'fail' ? 'fail' : 'ok';
  try { recordingCompleted.labels(nodeLabel(), dest, out).inc(); } catch (_) {}
}

function recordFfmpegExit(code, signal) {
  let cls = 'normal';
  if (signal) cls = 'signal';
  else if (typeof code === 'number' && code !== 0 && code !== 255) cls = 'crash';
  // 255 = ffmpeg SIGTERM acknowledgement — treat as normal stop.
  try { recordingFfmpegExit.labels(nodeLabel(), cls).inc(); } catch (_) {}
}

function setActiveRecordings(count) {
  try { recordingActive.labels(nodeLabel()).set(typeof count === 'number' ? count : 0); } catch (_) {}
}

function observeSegmentUpload({ destination, durationSec, outcome }) {
  const dest = _DESTINATIONS.coerce(destination);
  const out = outcome === 'fail' ? 'fail' : 'ok';
  if (typeof durationSec === 'number' && isFinite(durationSec) && durationSec >= 0) {
    try { segmentUploadDuration.labels(nodeLabel(), dest, out).observe(durationSec); } catch (_) {}
  }
}

function recordWebhookDelivery(event, outcome) {
  const evt = typeof event === 'string' && event.length < 64 ? event : 'unknown';
  const out = outcome === 'fail' ? 'fail' : 'ok';
  try { webhookDelivery.labels(nodeLabel(), evt, out).inc(); } catch (_) {}
}

// Cross-repo drift (Audit-4 finding #1) — call once at startup to record
// which env var name provided the HMAC secret.  var_name is a closed set:
// LVS_WEBHOOK_SECRET | WEBHOOK_HMAC_SECRET | none.
const _SIGNING_VAR_NAMES = closedSet(['LVS_WEBHOOK_SECRET', 'WEBHOOK_HMAC_SECRET', 'none'], { fallback: 'none' });
function incWebhookSigningVar(varName) {
  const v = _SIGNING_VAR_NAMES.coerce(varName);
  try { webhookSigningVar.labels(nodeLabel(), v).inc(); } catch (_) { /* defensive */ }
}

// Explicit participant-reap counter (DELETE /channels/:arn/participants/:pid).
// Drives "fast-path leave" observability so we can see when platform-api fires
// the reap vs. when we fall back to ICE/DTLS timeout cleanup. Outcomes:
//   reaped     — participant found + leaveRoom() succeeded
//   not_found  — participant unknown on this pod (idempotent re-reap or
//                request landed on the wrong pod after a redirect race)
//   error      — leaveRoom() threw / unexpected exception
const participantReap = new promClient.Counter({
  name: 'sfu_participant_reap_total',
  help: 'Explicit participant-reap requests (DELETE /channels/:arn/participants/:pid)',
  labelNames: ['node_id', 'outcome'],
  registers: [register],
});

const _PARTICIPANT_REAP_OUTCOMES = closedSet(['reaped', 'not_found', 'error'], { fallback: 'error' });
function observeParticipantReap(outcome) {
  const out = _PARTICIPANT_REAP_OUTCOMES.coerce(outcome);
  try { participantReap.labels(nodeLabel(), out).inc(); } catch (_) {}
}

// Producer-state primitive (PATCH /api/channels/:arn/producers/:pid/state).
// Surfaces:
//   - patches_total{field, outcome} — every PATCH attempt by patched field
//     and outcome (changed=200 with state delta, idempotent=200 no-op,
//     denied=403, not_found=404, validation_error=400, error=5xx).
//   - fanout_total{kind} — `producer.state-changed` emits to stage-WS.
//   - patch_duration_seconds — server-side handler latency. Includes
//     producer.pause()/resume() + the stage-WS emit.
const producerStatePatches = new promClient.Counter({
  name: 'sfu_producer_state_patches_total',
  help: 'PATCH /producers/:pid/state attempts by field + outcome',
  labelNames: ['node_id', 'field', 'outcome'],
  registers: [register],
});

const producerStateFanout = new promClient.Counter({
  name: 'sfu_producer_state_fanout_total',
  help: 'producer.state-changed frames emitted to stage-WS subscribers',
  labelNames: ['node_id', 'kind'],
  registers: [register],
});

const producerStatePatchDuration = new promClient.Histogram({
  name: 'sfu_producer_state_patch_duration_seconds',
  help: 'PATCH /producers/:pid/state handler duration end-to-end',
  labelNames: ['node_id', 'outcome'],
  buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2],
  registers: [register],
});

// Outcome labels are a closed set — drop unknown values into 'error' so a
// stray code path can't blow label cardinality.
const _PRODUCER_STATE_OUTCOMES = closedSet(
  ['changed', 'idempotent', 'denied', 'not_found', 'validation_error', 'error'],
  { fallback: 'error' }
);
// 'unknown' included so closedSet accepts it as fallback (matches pre-existing behaviour).
const _PRODUCER_STATE_KINDS = closedSet(['audio', 'video', 'screen', 'unknown'], { fallback: 'unknown' });

function observeProducerStatePatch({ field, outcome, kind, durationSec }) {
  const o = _PRODUCER_STATE_OUTCOMES.coerce(outcome);
  const f = typeof field === 'string' && field.length > 0 && field.length < 32 ? field : 'unknown';
  try { producerStatePatches.labels(nodeLabel(), f, o).inc(); } catch (_) {}
  if (typeof durationSec === 'number' && isFinite(durationSec) && durationSec >= 0) {
    try { producerStatePatchDuration.labels(nodeLabel(), o).observe(durationSec); } catch (_) {}
  }
  if (outcome === 'changed' && kind) {
    const k = _PRODUCER_STATE_KINDS.coerce(kind);
    try { producerStateFanout.labels(nodeLabel(), k).inc(); } catch (_) {}
  }
}

// Session token refresh (POST /api/sessions/:id/refresh-token).
// hub#1249 server completion. Result labels:
//   minted      — fresh token issued
//   unknown     — participant not registered
//   ended       — session has been hard-ended
//   error       — sessionStore / signing failure
const sessionRefreshToken = new promClient.Counter({
  name: 'sfu_session_refresh_token_total',
  help: 'POST /api/sessions/:id/refresh-token attempts',
  labelNames: ['node_id', 'result'],
  registers: [register],
});

const _REFRESH_RESULTS = closedSet(['minted', 'unknown', 'ended', 'error'], { fallback: 'error' });

function observeSessionRefresh(result) {
  const r = _REFRESH_RESULTS.coerce(result);
  try { sessionRefreshToken.labels(nodeLabel(), r).inc(); } catch (_) {}
}

function setActiveTransports({ producer, consumer, pipe, plainRecording }) {
  const n = nodeLabel();
  activeTransports.labels(n, 'producer').set(producer || 0);
  activeTransports.labels(n, 'consumer').set(consumer || 0);
  activeTransports.labels(n, 'pipe').set(pipe || 0);
  activeTransports.labels(n, 'plain-recording').set(plainRecording || 0);
}

function setPodTransportCount(count) {
  podTransportCount.labels(nodeLabel()).set(typeof count === 'number' ? count : 0);
}

// hub#1236 — bounded arn hash for fan-out gauges. First 8 hex of sha256(arn)
// keeps label cardinality at ~64 distinct series at 1000-channel scale.
// Delegated to dcore's arnHash (4096-entry LRU cache, identical semantics).
// The null/undefined guard is preserved here: dcore throws on non-strings.
function arnHash(arn) {
  if (!arn || typeof arn !== 'string') return 'unknown';
  return _dcoreArnHash(arn);
}

// hub#1236 — `kind` validation. The label set is exactly
// {audio, video, screen}; anything else collapses to 'unknown' so a
// future code path bug can't blow cardinality. `role` is
// {publisher, subscriber}.
// 'unknown' included in both sets so closedSet accepts it as fallback (matches pre-existing behaviour).
const _FIRST_MEDIA_KINDS = closedSet(['audio', 'video', 'screen', 'unknown'], { fallback: 'unknown' });
const _FIRST_MEDIA_ROLES = closedSet(['publisher', 'subscriber', 'unknown'], { fallback: 'unknown' });
function observeFirstMedia({ kind, role, durationSec }) {
  const k = _FIRST_MEDIA_KINDS.coerce(kind);
  const r = _FIRST_MEDIA_ROLES.coerce(role);
  if (typeof durationSec !== 'number' || !isFinite(durationSec) || durationSec < 0) return;
  try {
    sessionFirstMedia.labels(nodeLabel(), k, r).observe(durationSec);
  } catch (_) { /* metrics shouldn't ever crash the request path */ }
}

// hub#1236 — fan-out snapshot. Sets the per-arn expected/actual/skew gauges
// from caller-computed totals (see src/observability/fanout-snapshot.js).
// `expected` is producers × (participants - 1); `actual` is the count of
// wired consumers on this pod for the arn. skew defaults to 1.0 when
// expected==0 (single-participant or empty room) so the alert doesn't fire
// for legitimately quiet channels.
function setFanoutCounts(arn, expected, actual) {
  if (!arn) return;
  const exp = Number.isFinite(expected) ? Math.max(0, expected) : 0;
  const act = Number.isFinite(actual) ? Math.max(0, actual) : 0;
  const skew = exp > 0 ? act / exp : 1.0;
  const h = arnHash(arn);
  try {
    fanoutExpected.labels(nodeLabel(), h).set(exp);
    fanoutActual.labels(nodeLabel(), h).set(act);
    consumerWiringSkew.labels(nodeLabel(), h).set(skew);
  } catch (_) { /* defensive */ }
}

// Per-pod active-screen-share-publisher counter. The gauge tracks the
// same number, but a module-local counter is the source of truth so
// the clamp-to-0 invariant survives a double-dec on shutdown.
let _screenSharePublisherCount = 0;

/**
 * Mark a new screen-share publisher as active. Call from the WHIP
 * handler when a `:screen` sub-pid publisher arrives (after the
 * producer is created so we don't over-count on rejected admissions).
 */
function incScreenSharePublishers() {
  _screenSharePublisherCount += 1;
  try {
    screenSharePublishersActive.labels(nodeLabel()).set(_screenSharePublisherCount);
  } catch (_) { /* defensive */ }
}

/**
 * Mark a screen-share publisher as gone. Call from the producer's
 * close observer. Clamps the counter at 0 so a duplicate close doesn't
 * push the gauge negative (visible as -1 on a dashboard, which is
 * worse than a silent no-op).
 */
function decScreenSharePublishers() {
  _screenSharePublisherCount = Math.max(0, _screenSharePublisherCount - 1);
  try {
    screenSharePublishersActive.labels(nodeLabel()).set(_screenSharePublisherCount);
  } catch (_) { /* defensive */ }
}

// Per-arn first-DTLS-connect tracking. The set lives in the metrics
// module so the idempotency guarantee survives a caller that fires
// multiple producer transports concurrently — only the first hits
// the gauge + log. Cleared by clearChannelReady() on room close so
// a recycled arn can announce again.
const _channelReadyArns = new Set();

/**
 * Mark a channel as ready (first WHIP publisher reached DTLS=connected).
 * Idempotent: returns true only on the first call per arn (per process);
 * subsequent calls return false. Callers should emit a structured
 * channel-ready log when the return value is true.
 *
 * @param {string} arn
 * @returns {boolean} true if this was the first call for this arn
 */
function markChannelReady(arn) {
  if (!arn) return false;
  if (_channelReadyArns.has(arn)) return false;
  _channelReadyArns.add(arn);
  try {
    channelReady.labels(nodeLabel(), arnHash(arn)).set(1);
  } catch (_) { /* defensive */ }
  return true;
}

/**
 * Clear the channel-ready flag for an arn (room closed / channel
 * deleted). Idempotent. After this, the next markChannelReady() for
 * the same arn will return true again — supports arn recycling.
 *
 * @param {string} arn
 */
function clearChannelReady(arn) {
  if (!arn) return;
  if (!_channelReadyArns.has(arn)) return;
  _channelReadyArns.delete(arn);
  try {
    channelReady.labels(nodeLabel(), arnHash(arn)).set(0);
  } catch (_) { /* defensive */ }
}

// compose-grid (post-processing) metrics. The on-demand POST
// /:arn/recordings/:recordingId/compose endpoint runs an async ffmpeg
// xstack job; these series let the dashboard show queue saturation,
// outcome breakdown, and per-input throughput.
const composeTotal = new promClient.Counter({
  name: 'lvs_compose_total',
  help: 'Compose-grid jobs that reached a terminal state, by outcome',
  labelNames: ['node_id', 'outcome'], // ok|failed|skipped|degraded
  registers: [register],
});
const composeDuration = new promClient.Histogram({
  name: 'lvs_compose_duration_seconds',
  help: 'Compose-grid wall-clock duration (s), labelled by input count',
  labelNames: ['node_id', 'n_inputs'],
  buckets: [1, 5, 15, 30, 60, 120, 300, 600],
  registers: [register],
});
const composeInputsTotal = new promClient.Counter({
  name: 'lvs_compose_inputs_total',
  help: 'Compose-grid input legs by triage result',
  labelNames: ['node_id', 'result'], // kept|skipped|repaired
  registers: [register],
});
const composeActive = new promClient.Gauge({
  name: 'lvs_compose_active',
  help: 'Compose-grid jobs currently running on this node',
  labelNames: ['node_id'],
  registers: [register],
});
const composeQueueDepth = new promClient.Gauge({
  name: 'lvs_compose_queue_depth',
  help: 'Compose-grid concurrency budget currently in-use (per-pod semaphore)',
  labelNames: ['node_id'],
  registers: [register],
});
const composeQueueFullTotal = new promClient.Counter({
  name: 'lvs_compose_queue_full_total',
  help: 'Compose-grid POSTs rejected because the per-pod semaphore was full',
  labelNames: ['node_id'],
  registers: [register],
});

const _COMPOSE_OUTCOMES = closedSet(['ok', 'failed', 'skipped', 'degraded'], { fallback: 'failed' });
function incComposeTotal(outcome) {
  const o = _COMPOSE_OUTCOMES.coerce(outcome);
  try { composeTotal.labels(nodeLabel(), o).inc(); } catch (_) {}
}
function observeComposeDuration(nInputs, durationSec) {
  if (typeof durationSec !== 'number' || !isFinite(durationSec) || durationSec < 0) return;
  // Clamp the n_inputs label to a small bounded set so the cardinality
  // can't blow up — anything >16 buckets as '16+'.
  const n = Number.isFinite(nInputs) && nInputs >= 1
    ? (nInputs >= 16 ? '16+' : String(Math.floor(nInputs)))
    : 'unknown';
  try { composeDuration.labels(nodeLabel(), n).observe(durationSec); } catch (_) {}
}
const _COMPOSE_INPUT_RESULTS = closedSet(['kept', 'skipped', 'repaired'], { fallback: 'skipped' });
function incComposeInputs(result, n = 1) {
  const r = _COMPOSE_INPUT_RESULTS.coerce(result);
  try { composeInputsTotal.labels(nodeLabel(), r).inc(n); } catch (_) {}
}
function setComposeActive(n) {
  try { composeActive.labels(nodeLabel()).set(Number(n) || 0); } catch (_) {}
}
function setComposeQueueDepth(n) {
  try { composeQueueDepth.labels(nodeLabel()).set(Number(n) || 0); } catch (_) {}
}
function incComposeQueueFull() {
  try { composeQueueFullTotal.labels(nodeLabel()).inc(); } catch (_) {}
}

// HTTP edge hardening observability — CORS denials, body-parser rejections,
// and unhandled request errors. These exist so edge misconfiguration is a
// dashboard signal instead of a silent 500: a mistyped LVS_CORS_ORIGINS
// entry shows up as a cors_denied spike (403s, not fake SFU errors), and a
// client sending an oversized body shows up as body_rejected{too_large}
// rather than vanishing into the default express error printer.
const httpCorsDeniedTotal = new promClient.Counter({
  name: 'sfu_http_cors_denied_total',
  help: 'Requests rejected 403 because their Origin was not in the LVS_CORS_ORIGINS allowlist',
  labelNames: ['node_id'],
  registers: [register]
});
// reason is a closed set — body-parser error types collapse into it.
const _BODY_REJECT_REASONS = closedSet(
  ['too_large', 'parse_failed', 'other'],
  { fallback: 'other' }
);
const httpBodyRejectedTotal = new promClient.Counter({
  name: 'sfu_http_body_rejected_total',
  help: 'Request bodies rejected by a body parser (413 too_large, 400 parse_failed)',
  labelNames: ['node_id', 'reason'],
  registers: [register]
});
const httpUnhandledErrorTotal = new promClient.Counter({
  name: 'sfu_http_unhandled_error_total',
  help: 'Requests that reached the final error handler with an unclassified error (responded 500)',
  labelNames: ['node_id'],
  registers: [register]
});
function incHttpCorsDenied() {
  try { httpCorsDeniedTotal.labels(nodeLabel()).inc(); } catch (_) {}
}
function incHttpBodyRejected(reason) {
  const r = _BODY_REJECT_REASONS.coerce(reason);
  try { httpBodyRejectedTotal.labels(nodeLabel(), r).inc(); } catch (_) {}
}
function incHttpUnhandledError() {
  try { httpUnhandledErrorTotal.labels(nodeLabel()).inc(); } catch (_) {}
}

// hub#1255 — recording finalize observer. outcome distinguishes a clean
// `recording stopped` return from any throw inside stopRecording (caught
// at the call-site so we still record the tail latency). Bucket layout
// is tuned for the 1s–10min user-visible range; >10min should already
// have paged on the existing RecordingFinalizeSlow surface.
const _FINALIZE_OUTCOMES = closedSet(['ok', 'fail'], { fallback: 'fail' });
const _FINALIZE_DESTINATIONS = closedSet(['local', 's3', 'gcs', 'azure'], { fallback: 'local' });
function observeRecordingFinalize({ destination, outcome, durationSec }) {
  const dest = _FINALIZE_DESTINATIONS.coerce(destination);
  const out = _FINALIZE_OUTCOMES.coerce(outcome);
  if (typeof durationSec !== 'number' || !isFinite(durationSec) || durationSec < 0) return;
  try {
    recordingFinalize.labels(nodeLabel(), dest, out).observe(durationSec);
  } catch (_) { /* defensive */ }
}

// hub#1356 — HLS segment-roll SLI helpers.
function setHlsSecondsSinceRoll(arn, secondsSinceRoll) {
  if (!arn) return;
  if (typeof secondsSinceRoll !== 'number' || !isFinite(secondsSinceRoll) || secondsSinceRoll < 0) return;
  try {
    hlsSegmentSecondsSinceRoll.labels(nodeLabel(), arnHash(arn)).set(secondsSinceRoll);
  } catch (_) { /* defensive */ }
}
function incHlsSegmentWatchdog(arn) {
  if (!arn) return;
  try {
    hlsSegmentWatchdog.labels(nodeLabel(), arnHash(arn)).inc();
  } catch (_) { /* defensive */ }
}
function clearHlsSession(arn) {
  if (!arn) return;
  const h = arnHash(arn);
  try {
    hlsSegmentSecondsSinceRoll.remove(nodeLabel(), h);
  } catch (_) { /* defensive */ }
  // counter not removed — keep historical inc count for the "this channel
  // has had N watchdog hits over its lifetime" trace.
}

// Wave 6 Stream D — invoked from StreamEventsHub._publishTargeted for each
// peer.sendToPeer issued. node_id label only (the recipient pod is the
// dimension that varies but adding it would blow up cardinality at scale;
// rate aggregated per source pod is the operational signal we care about).
function incStreamEventsTargetedDelivered() {
  try { streamEventsTargetedDelivered.labels(nodeLabel()).inc(); } catch (_) { /* */ }
}

// Audit F1+F10 — DTLS fingerprint echo guard.
// Incremented when a WS client sends back the SFU's own DTLS fingerprint
// as the "remote" fingerprint in call.connect-transport or connect-transport.
// source ∈ {callEvents, webrtcEvents} — identifies which signalling path
// triggered the echo detection. Cardinality: 2 sources × pod count, trivially
// bounded. Rate rising in production indicates a client SDK bug or a proxied
// loopback; alert at any sustained non-zero rate.
const dtlsFingerprintEcho = new promClient.Counter({
  name: 'lvs_dtls_fingerprint_echo_total',
  help: 'WS connect-transport calls where the inbound dtlsParameters fingerprint matched the SFU\'s own (caller echoed sfuDtlsParameters back)',
  labelNames: ['node_id', 'source'],
  registers: [register],
});

const _DTLS_ECHO_SOURCES = closedSet(['callEvents', 'webrtcEvents'], { fallback: 'webrtcEvents' });
function incDtlsFingerprintEcho(source) {
  const s = _DTLS_ECHO_SOURCES.coerce(source);
  try { dtlsFingerprintEcho.labels(nodeLabel(), s).inc(); } catch (_) { /* defensive */ }
}

// Wave 8 Security P0 — query-param token deprecation counter helper.
// path is a closed set: 'playback' | 'chat_ws'.
// 'unknown' included so closedSet accepts it as fallback (matches pre-existing behaviour).
const _AUTH_QUERY_TOKEN_PATHS = closedSet(['playback', 'chat_ws', 'unknown'], { fallback: 'unknown' });
function incAuthQueryToken(path) {
  const p = _AUTH_QUERY_TOKEN_PATHS.coerce(path);
  try { authQueryTokenTotal.labels(nodeLabel(), p).inc(); } catch (_) { /* defensive */ }
}

// Wave 7 — HS256 acceptance counter helper.
// caller/iss are extracted from the decoded JWT payload by bearerAuth.
// Both are sanitised: truncated to 128 chars, non-string coerced to
// 'unknown' so a malformed payload can't blow label cardinality.
function incHs256Acceptance({ caller, iss } = {}) {
  const sanitize = (v) => {
    if (!v || typeof v !== 'string') return 'unknown';
    return v.slice(0, 128);
  };
  try {
    hs256AcceptanceTotal.labels(nodeLabel(), sanitize(caller), sanitize(iss)).inc();
  } catch (_) { /* defensive */ }
}

// hub#1236 — when a room fully drains we want the gauge series to disappear
// from /metrics so the SfuConsumerWiringSkew alert doesn't latch on a closed
// channel. The Gauge `.remove(...)` API takes the label values.
function clearFanoutCounts(arn) {
  if (!arn) return;
  const h = arnHash(arn);
  try {
    fanoutExpected.remove(nodeLabel(), h);
    fanoutActual.remove(nodeLabel(), h);
    consumerWiringSkew.remove(nodeLabel(), h);
  } catch (_) { /* defensive */ }
}

// Per-(arn × pod × kind) consumer-count gauge.
//
// Closed set for `kind`: {audio, video, screen}. Anything else collapses
// to 'other' and bumps `sfu_metric_label_dropped_total` so the leak is
// observable without inflating cardinality. The `counts` argument is a
// plain object: { audio?: number, video?: number, screen?: number, ... }
// — only entries with count > 0 are emitted, and any other keys are
// treated as 'other'.
//
// Cardinality guard: arns with no local consumers (every count is 0 or
// the object is empty) MUST be cleared via `clearConsumersPerPod` so
// dead arns drop out of /metrics. Callers that drive this from the
// fan-out snapshot already do that on room drain.
// Plain Set — not closedSet — because the loop below aggregates ALL unknown
// kinds into a single 'other' bucket rather than coercing each to a single
// fallback. closedSet.coerce() collapses many→one, but here we want a running
// sum across all unknown entries. The metricLabelDropped bump remains inline.
const _CONSUMERS_PER_POD_KINDS = new Set(['audio', 'video', 'screen']);
function setConsumersPerPod(arn, counts) {
  if (!arn || !counts || typeof counts !== 'object') return;
  const h = arnHash(arn);
  const n = nodeLabel();
  // Aggregate any unknown kinds into a single 'other' bucket; bump the
  // dropped-label counter exactly once per offending kind, not per call,
  // so the counter rate cleanly correlates with the volume of bad data.
  let otherTotal = 0;
  for (const [kind, raw] of Object.entries(counts)) {
    const v = Number.isFinite(raw) ? Math.max(0, Math.floor(raw)) : 0;
    if (_CONSUMERS_PER_POD_KINDS.has(kind)) {
      try {
        if (v > 0) consumersPerPod.labels(n, h, kind).set(v);
        else consumersPerPod.remove(n, h, kind);
      } catch (_) { /* defensive */ }
    } else {
      otherTotal += v;
      try { metricLabelDropped.labels(n, 'consumers_per_pod', 'kind').inc(); } catch (_) {}
    }
  }
  try {
    if (otherTotal > 0) consumersPerPod.labels(n, h, 'other').set(otherTotal);
    else consumersPerPod.remove(n, h, 'other');
  } catch (_) { /* defensive */ }
}

function clearConsumersPerPod(arn) {
  if (!arn) return;
  const h = arnHash(arn);
  const n = nodeLabel();
  for (const k of ['audio', 'video', 'screen', 'other']) {
    try { consumersPerPod.remove(n, h, k); } catch (_) { /* defensive */ }
  }
}

// HTTP route rate limiting (src/middleware/rateLimit.js). One increment per
// 429. Every label is a closed set: `route` is a profile route name
// (rateLimitProfiles/profiles.js ROUTES), `key_kind` is how the bucket was
// keyed (identity = verified credential, address = no or failed credential,
// transport = per WHEP transport, ceiling = per-address ceiling), `backend`
// is where the decision was made (redis = cluster-wide, memory = per-pod
// fallback, custom = an injected limiter). Anything else collapses to
// 'other' and bumps sfu_metric_label_dropped_total.
const { ROUTES: _RATE_LIMIT_ROUTES } = require('../middleware/rateLimitProfiles/profiles');
const _HTTP_RL_ROUTES = closedSet([..._RATE_LIMIT_ROUTES, 'other'], { fallback: 'other' });
const _HTTP_RL_KEY_KINDS = closedSet(['identity', 'address', 'transport', 'ceiling', 'other'], { fallback: 'other' });
const _HTTP_RL_BACKENDS = closedSet(['redis', 'memory', 'custom', 'other'], { fallback: 'other' });
const httpRateLimited = new promClient.Counter({
  name: 'lvs_http_rate_limited_total',
  help: 'HTTP requests refused with 429 by a route rate limiter',
  labelNames: ['node_id', 'route', 'key_kind', 'backend'],
  registers: [register],
});

function _closed(set, value, metric, label) {
  if (set.isValid(value)) return value;
  try { metricLabelDropped.labels(nodeLabel(), metric, label).inc(); } catch (_) { /* defensive */ }
  return set.coerce(value);
}

function incHttpRateLimited({ route, keyKind, backend } = {}) {
  const r = _closed(_HTTP_RL_ROUTES, route, 'http_rate_limited', 'route');
  const k = _closed(_HTTP_RL_KEY_KINDS, keyKind, 'http_rate_limited', 'key_kind');
  const b = _closed(_HTTP_RL_BACKENDS, backend, 'http_rate_limited', 'backend');
  try { httpRateLimited.labels(nodeLabel(), r, k, b).inc(); } catch (_) { /* defensive */ }
}

// Chat limit violations (src/chat/chatLimits.js): one increment per refused
// chat action or per socket closed by the per-user connection cap.
// `violation` is restricted to chatLimits.VIOLATIONS; an unknown value is
// not counted (it would misattribute) and bumps
// sfu_metric_label_dropped_total instead.
const { VIOLATIONS: _CHAT_VIOLATIONS } = require('../chat/chatLimits');
const _CHAT_VIOLATION_SET = closedSet(_CHAT_VIOLATIONS, { fallback: _CHAT_VIOLATIONS[0] });
const chatLimitViolations = new promClient.Counter({
  name: 'lvs_chat_limit_violations_total',
  help: 'Chat actions refused, or sockets closed, for breaking a chat limit',
  labelNames: ['node_id', 'violation'],
  registers: [register],
});

function incChatLimitViolation(violation, count = 1) {
  if (!_CHAT_VIOLATION_SET.isValid(violation)) {
    try { metricLabelDropped.labels(nodeLabel(), 'chat_limit_violations', 'violation').inc(); } catch (_) { /* defensive */ }
    return;
  }
  try { chatLimitViolations.labels(nodeLabel(), violation).inc(count); } catch (_) { /* defensive */ }
}

module.exports = {
  register,
  contentType: register.contentType,
  // counters/gauges exported directly so the QoE collector can write into
  // the same registry that /api/metrics reads from.
  gauges: {
    localProducers, localConsumers, pipeCount, pipedProducers,
    nodeTotalBitrate, streamBitrate, streamPacketsLost, streamPackets,
    streamBytes, streamFps, streamKeyframeInterval,
    pipeStreamBitrate, pipeStreamPacketsLost, activeTransports, podTransportCount,
    // hub#1236
    fanoutExpected, fanoutActual, consumerWiringSkew,
    // per-(arn × pod × kind) fan-out distribution
    consumersPerPod,
    // hub#1364 — fan-out filter observability
    pipeOrphanTargets,
    // hub#1356
    hlsSegmentSecondsSinceRoll
  },
  // Wave 8.5 — jitter + rtt are now Histograms (not Gauges); exposed on
  // histograms so callers can still reach them. The qoeCollector uses
  // observeQoeJitter / observeQoeRtt helpers instead of direct gauge writes.
  // Exposed here for test introspection.
  qoeHistograms: { streamJitter, streamRtt, streamPacketsLost },
  // Exposed for test control of the CardinalityGuard (replaces _qoeArnLRU).
  qoeGuard,
  counters: {
    icePairSelected, meshPipeBytes, egressBytes, recordingBytes,
    // closed-set label-drop tally
    metricLabelDropped,
    // hub#1364 — fan-out filter open reasons
    meshPipeOpenTotal,
    // hub#1356
    hlsSegmentWatchdog,
    // Wave 7 — HS256 deprecation gate
    hs256AcceptanceTotal,
    // Wave 8 Security P0 — query-param token deprecation
    authQueryTokenTotal,
    // Audit F1+F10 — DTLS fingerprint echo guard
    dtlsFingerprintEcho,
    httpRateLimited,
    chatLimitViolations,
  },
  histograms: {
    dtlsHandshakeDuration, whipDuration, whepDuration, recordingDuration,
    // hub#1236
    sessionFirstMedia,
    // hub#1255
    recordingFinalize
  },
  // helpers — preferred call surface from application code
  observeDtlsHandshake,
  incIcePairSelected,
  observeWhip,
  observeWhep,
  outcomeForStatus,
  EXCHANGE_OUTCOMES,
  incMeshBytes,
  incEgressBytes,
  incMeshPipeOpen,
  setPipeOrphanTargets,
  observeRecording,
  setActiveTransports,
  setPodTransportCount,
  // P2 — recording + webhook lifecycle helpers (instrumented from
  // RecordingManager + webhookDispatcher).
  recordRecordingStarted,
  recordRecordingCompleted,
  recordFfmpegExit,
  setActiveRecordings,
  observeSegmentUpload,
  observeRecordingBridge,  // ADR-001 — RtpReorderBuffer + bridge lifecycle metrics
  recordWebhookDelivery,
  incWebhookSigningVar,
  observeParticipantReap,
  // Producer-state primitive (commit f2105ee).
  observeProducerStatePatch,
  // hub#1249 server completion.
  observeSessionRefresh,
  // hub#1236 — first-media + fan-out skew SLI surface
  observeFirstMedia,
  setFanoutCounts,
  clearFanoutCounts,
  markChannelReady,
  clearChannelReady,
  incScreenSharePublishers,
  decScreenSharePublishers,
  // per-(arn × pod × kind) consumer-count gauge
  setConsumersPerPod,
  clearConsumersPerPod,
  arnHash,
  // hub#1255 — recording finalize SLI
  observeRecordingFinalize,
  // compose-grid (on-demand post-processing)
  incComposeTotal,
  incHttpCorsDenied,
  incHttpBodyRejected,
  incHttpUnhandledError,
  observeComposeDuration,
  incComposeInputs,
  setComposeActive,
  setComposeQueueDepth,
  incComposeQueueFull,
  // hub#1356 — HLS segment-roll SLI
  setHlsSecondsSinceRoll,
  incHlsSegmentWatchdog,
  clearHlsSession,
  // Bug 1 + Bug 3 — transcription enqueue DLQ + breaker SLIs
  incTranscriptionDlq,
  setTranscriptionBreakerState,
  // Bug 2 — recording upload SLIs (multipart-aware)
  incRecordingUploadBytes,
  observeRecordingUpload,
  // Wave 6 Stream D — StreamEventsHub membership-aware unicast
  incStreamEventsTargetedDelivered,
  // Wave 6 Stream C Wall 1b — per-consumer simulcast layer SLI
  setConsumerActiveLayer,
  clearConsumerActiveLayer,
  // Wave 7 — HS256 deprecation gate
  incHs256Acceptance,
  // Wave 8 Security P0 — query-param token deprecation
  incAuthQueryToken,
  // State-machine P0 — zombie CLAIMED channel sweep
  incZombieChannelReleased,
  // Wave 8 Stream 8.7 — recording crash recovery orphan adoption
  incRecordingOrphanAdopted,
  // Wave 9.4 / H18 — per-worker transport eviction on _restartWorker
  incWorkerEvictedTransports,
  // Wave 8.5 — per-ARN QoE histogram helpers (jitter + rtt)
  observeQoeJitter,
  observeQoeRtt,
  // Audit F1+F10 — DTLS fingerprint echo guard
  incDtlsFingerprintEcho,
  incHttpRateLimited,
  incChatLimitViolation,
  nodeLabel
};
