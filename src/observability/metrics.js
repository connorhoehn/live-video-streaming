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
//       sfu_mesh_pipe_bytes_total            Bytes across cross-node pipes
//       sfu_recording_duration_seconds       Recording session durations
//       sfu_recording_bytes_total            Bytes written per recording dest
//       sfu_active_transports                Live transports by type
//
// Exporting from this module directly instead of a class — metrics are
// process-global by nature (prom-client's Registry tracks references), so a
// singleton Registry keeps things simple.

// Defensive import: during rolling deploys prom-client may not yet be present
// in node_modules (e.g., Phase 5 added the dep but the running image was
// built before). Fall back to a no-op registry so the SFU boots and the worst
// case is missing metrics, not a crash loop.
let promClient;
try { promClient = require('prom-client'); }
catch (_) {
  const noop = () => {};
  const stub = { inc: noop, dec: noop, set: noop, observe: noop, labels: () => stub, reset: noop };
  class StubRegistry {
    constructor() { this.contentType = 'text/plain'; }
    registerMetric() {}
    getMetricsAsJSON() { return []; }
    metrics() { return ''; }
    resetMetrics() {}
    setDefaultLabels() {}
  }
  promClient = {
    Registry:  StubRegistry,
    Gauge:     class { inc(){} dec(){} set(){} reset(){} labels(){ return stub; } },
    Counter:   class { inc(){} reset(){}  labels(){ return stub; } },
    Histogram: class { observe(){} reset(){} labels(){ return stub; } },
    collectDefaultMetrics() {},
  };
  log.warn('prom-client not installed, metrics disabled - rebuild image to enable');
}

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
  labelNames: ['producer_id', 'kind', 'role', 'node_id'],
  registers: [register]
});

const streamPacketsLost = new promClient.Gauge({
  name: 'sfu_stream_packets_lost_total',
  // Gauge-typed because the legacy collector re-sets it each scrape from a
  // cumulative mediasoup counter (not a monotonic local counter we increment).
  // Kept as `_total` for dashboard backwards-compat.
  help: 'Per-stream cumulative lost packets (snapshot)',
  labelNames: ['producer_id', 'kind', 'role', 'node_id'],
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

const streamJitter = new promClient.Gauge({
  name: 'sfu_stream_jitter_seconds',
  help: 'Per-stream jitter in seconds',
  labelNames: ['producer_id', 'kind', 'role', 'node_id'],
  registers: [register]
});

const streamRtt = new promClient.Gauge({
  name: 'sfu_stream_rtt_seconds',
  help: 'Per-stream round-trip time in seconds',
  labelNames: ['producer_id', 'kind', 'role', 'node_id'],
  registers: [register]
});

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
  labelNames: ['node_id', 'outcome'], // outcome: success|fail
  buckets: [0.05, 0.1, 0.25, 0.5, 1, 2, 5],
  registers: [register]
});

const meshPipeBytes = new promClient.Counter({
  name: 'sfu_mesh_pipe_bytes_total',
  help: 'Bytes transferred across cross-node mesh pipes',
  labelNames: ['node_id', 'direction', 'remote_node'], // direction: in|out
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

// -------- Helper API --------

function nodeLabel() {
  return process.env.NODE_ID || 'unknown';
}

function observeDtlsHandshake(result, durationSec) {
  const valid = ['success', 'timeout', 'error'].includes(result) ? result : 'error';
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

function observeWhip(outcome, durationSec) {
  const valid = outcome === 'success' ? 'success' : 'fail';
  whipDuration.labels(nodeLabel(), valid).observe(Math.max(0, durationSec));
}

function incMeshBytes({ direction, remote_node, bytes }) {
  if (!bytes || bytes <= 0) return;
  const dir = direction === 'in' ? 'in' : 'out';
  meshPipeBytes.labels(nodeLabel(), dir, String(remote_node || 'unknown')).inc(bytes);
}

function observeRecording({ destination, durationSec, bytes }) {
  const dest = ['local', 's3', 'gcs', 'azure'].includes(destination) ? destination : 'local';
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

const webhookDelivery = new promClient.Counter({
  name: 'sfu_webhook_delivery_total',
  help: 'Outbound webhook delivery attempts by event and outcome',
  labelNames: ['node_id', 'event', 'outcome'],
  registers: [register],
});

function recordRecordingStarted(destination) {
  const dest = ['local', 's3', 'gcs', 'azure'].includes(destination) ? destination : 'local';
  try { recordingStarted.labels(nodeLabel(), dest).inc(); } catch (_) {}
}

function recordRecordingCompleted(destination, outcome /* 'ok' | 'fail' */) {
  const dest = ['local', 's3', 'gcs', 'azure'].includes(destination) ? destination : 'local';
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
  const dest = ['local', 's3', 'gcs', 'azure'].includes(destination) ? destination : 'local';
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

function observeParticipantReap(outcome) {
  const out = ['reaped', 'not_found', 'error'].includes(outcome) ? outcome : 'error';
  try { participantReap.labels(nodeLabel(), out).inc(); } catch (_) {}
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

module.exports = {
  register,
  contentType: register.contentType,
  // counters/gauges exported directly so the QoE collector can write into
  // the same registry that /api/metrics reads from.
  gauges: {
    localProducers, localConsumers, pipeCount, pipedProducers,
    nodeTotalBitrate, streamBitrate, streamPacketsLost, streamPackets,
    streamBytes, streamJitter, streamRtt, streamFps, streamKeyframeInterval,
    pipeStreamBitrate, pipeStreamPacketsLost, activeTransports, podTransportCount
  },
  counters: { icePairSelected, meshPipeBytes, recordingBytes },
  histograms: { dtlsHandshakeDuration, whipDuration, recordingDuration },
  // helpers — preferred call surface from application code
  observeDtlsHandshake,
  incIcePairSelected,
  observeWhip,
  incMeshBytes,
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
  recordWebhookDelivery,
  observeParticipantReap,
  nodeLabel
};
