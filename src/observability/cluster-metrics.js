const log = require('../log').child({ subsystem: 'cluster-metrics' });
// Cluster-state metrics for the upcoming distributed-core integration.
//
// These metrics are defined now so Phase 1 of the migration has a baseline
// to measure against. Each metric exports as zero until wiring lands in a
// later migration phase. See:
//   docs/proposals/distributed-core-integration/MIGRATION-READINESS.md §10
//
// Metric inventory:
//   dcore_cluster_size               gauge   total cluster members visible to this node
//   dcore_failure_node_status{node}  gauge   per-node status: 0=DEAD, 1=SUSPECT, 2=ALIVE
//   dcore_router_owned_locally       gauge   resources owned by this node
//   dcore_router_orphaned_total      counter resources observed orphaned (cumulative)
//   dcore_router_duplicate_claim_total counter detected duplicate claims (split-brain canary)
//   dcore_lock_held_locally          gauge   distributed locks held by this node
//   dcore_election_leader{group}     gauge   1 if this node is the elected leader for the group, 0 otherwise
//
// Wiring lives in src/cluster/metrics-bridge.js (cluster size + status +
// owned locally) and src/cluster/singletons.js (election leader via
// _updateGauge). Lock-held wiring is per-acquirer where load-bearing.

// Defensive prom-client import. Shared stub in _promClientStub.js covers the
// rolling-deploy case where prom-client may be briefly absent from node_modules.
const promClient = require('./_promClientStub');

// Resolve the registry to attach metrics to. Prefer the shared SFU registry
// from ./metrics (so /metrics serves everything in one scrape); if that
// module isn't loadable yet (early-boot, alternate entrypoint, or the file
// hasn't been added to this branch), fall back to the prom-client global
// registry. Either way, /metrics output picks these up.
let register;
try {
  register = require('./metrics').register;
} catch (_) {
  register = promClient.register || new promClient.Registry();
}

const { Gauge, Counter } = promClient;

// Cluster membership ---------------------------------------------------------

const clusterSize = new Gauge({
  name: 'dcore_cluster_size',
  help: 'Total cluster members visible to this node',
  registers: [register]
});

const clusterMemberStatus = new Gauge({
  name: 'dcore_failure_node_status',
  help: 'Per-node status: 0=DEAD, 1=SUSPECT, 2=ALIVE',
  labelNames: ['node'],
  registers: [register]
});

// Resource ownership (router-side) ------------------------------------------

const ownedLocally = new Gauge({
  name: 'dcore_router_owned_locally',
  help: 'Resources owned by this node',
  registers: [register]
});

const orphanedTotal = new Counter({
  name: 'dcore_router_orphaned_total',
  help: 'Resources observed orphaned (cumulative)',
  registers: [register]
});

const duplicateClaimTotal = new Counter({
  name: 'dcore_router_duplicate_claim_total',
  help: 'Detected duplicate claims (split-brain canary)',
  registers: [register]
});

// Locks & elections ----------------------------------------------------------

const lockHeldLocally = new Gauge({
  name: 'dcore_lock_held_locally',
  help: 'Distributed locks held by this node',
  registers: [register]
});

const electionLeader = new Gauge({
  name: 'dcore_election_leader',
  help: '1 if this node is the elected leader for the group, 0 otherwise',
  labelNames: ['group'],
  registers: [register]
});

// Auth observability (hub#145). Tracks JWT issue + verify by algorithm so
// operators can see the HS256→RS256 rollover in flight.
const jwtSignedTotal = new Counter({
  name: 'dcore_jwt_signed_total',
  help: 'JWT participant tokens issued, by algorithm',
  labelNames: ['alg'],
  registers: [register]
});

const jwtVerifiedTotal = new Counter({
  name: 'dcore_jwt_verified_total',
  help: 'JWT participant tokens verified, by algorithm and result',
  labelNames: ['alg', 'result'],
  registers: [register]
});

// Admission gate (in-flight WHIP/WHEP signaling cap)
const admissionGateInflight = new Gauge({
  name: 'lvs_admission_gate_inflight',
  help: 'Concurrent WHIP/WHEP signaling negotiations currently in flight',
  registers: [register]
});

const admissionGateCapacity = new Gauge({
  name: 'lvs_admission_gate_capacity',
  help: 'Configured maximum concurrent admission slots',
  registers: [register]
});

const admissionGateRejectedTotal = new Counter({
  name: 'lvs_admission_gate_rejected_total',
  help: 'Cumulative WHIP/WHEP requests rejected by the admission gate',
  registers: [register]
});

// Recording-upload durable retry queue (Block 22). Labels:
//   success — upload retried and eventually succeeded
//   fail    — upload attempt failed, will retry (transient)
//   dropped — exhausted maxAttempts, segment discarded
const recordingUploadRetryTotal = new Counter({
  name: 'lvs_recording_upload_retry_total',
  help: 'Recording-segment upload retry outcomes (success|fail|dropped)',
  labelNames: ['result'],
  registers: [register]
});

// Recording finalize integrity grading (hub#1275). Every finalized
// recording is graded against ffprobe:
//   ok        — exit=0, no error stderr; recording is end-to-end parseable
//   degraded  — ffprobe surfaced errors OR ffmpeg hit the 15s hard ceiling;
//               enqueued for mux-repair, integrity may flip back to ok
//   truncated — mux-repair gave up; FE renders with a warning badge.
const recordingFinalizeIntegrityTotal = new Counter({
  name: 'lvs_recording_finalize_integrity_total',
  help: 'Recording finalize integrity grades (ok|degraded|truncated)',
  labelNames: ['result'],
  registers: [register]
});

// 15s SIGKILL-resistant ffmpeg abandons (hub#1275). Increments every time
// stopRecording() walks past the hard ceiling without a clean ffmpeg exit;
// the final fragment is presumed truncated and integrity ≥ degraded.
const recordingFinalizeHardCeilingTotal = new Counter({
  name: 'lvs_recording_finalize_hard_ceiling_total',
  help: 'Recording finalize 15s hard-ceiling abandons',
  registers: [register]
});

// Recording mux-repair queue outcomes (hub#1275):
//   success   — re-mux pass completed cleanly; integrity flipped ok
//   fail      — single repair attempt threw, will retry
//   exhausted — gave up after maxAttempts; integrity stays truncated
const recordingRepairTotal = new Counter({
  name: 'lvs_recording_repair_total',
  help: 'Recording mux-repair queue outcomes (success|fail|exhausted)',
  labelNames: ['result'],
  registers: [register]
});

// Derived: in-flight / capacity ratio. 0 = idle, 1 = saturated, can exceed 1
// transiently between an acquire+reject and the gauge's next sample. This is
// the canonical autoscaling signal — sustained values approaching 1.0 mean
// the pod is at its signaling-capacity wall and HPA / OnDemandScaler should
// add replicas before the rejection rate climbs.
const admissionGateUtilization = new Gauge({
  name: 'lvs_admission_gate_utilization',
  help: 'Admission gate utilization (inflight / capacity, 0.0–1.0)',
  registers: [register]
});

// SFU-shaped autoscaling signal: total active producers + consumers on this
// pod. CPU is a bad signal for an SFU (opus-only passthrough sips CPU; VP9
// transcode pegs it at 90% with 5 streams), so HPA / OnDemandScaler should
// prefer the session-count gauge for replica decisions.
const activeSessions = new Gauge({
  name: 'lvs_active_sessions',
  help: 'Active SFU sessions on this pod (producers + consumers)',
  registers: [register]
});

// Mediasoup C++ workers' CPU time, sourced from worker.getResourceUsage().
// The default `process_cpu_user_seconds_total` exporter measures only the
// Node.js process — useful for event-loop saturation but misleading as an
// SFU load signal, because transcode + SRTP + jitter-buffer + DTLS work
// happens in the C++ workers. This counter aggregates user+system CPU
// across every mediasoup worker for accurate cost-per-pod tracking.
const mediasoupWorkerCpuSecondsTotal = new Counter({
  name: 'lvs_mediasoup_worker_cpu_seconds_total',
  help: 'Total user+system CPU seconds consumed by mediasoup C++ workers (sum across workers)',
  registers: [register]
});

// Derived: instantaneous fraction-of-one-core utilization, computed from
// the counter delta over the sampling interval. 1.0 = one whole core
// pegged; > 1.0 means multiple cores at saturation. The right HPA signal
// for transcode-heavy workloads where Node CPU stays cheap but workers
// are saturated.
const mediasoupWorkerCpuPct = new Gauge({
  name: 'lvs_mediasoup_worker_cpu_pct',
  help: 'Instantaneous mediasoup worker CPU usage (sum across workers, as fraction of one core)',
  registers: [register]
});

// Per-worker placement balance (2026-10, room-affine placement). One series
// per mediasoup worker index so an operator can see whether rooms and load
// are actually spread: a pod where one worker holds every room is running
// on one core. Cardinality: workers per pod (≤ vCPUs).
const mediasoupWorkerRooms = new Gauge({
  name: 'lvs_mediasoup_worker_rooms',
  help: 'Rooms (channels) placed on each mediasoup worker',
  labelNames: ['worker'],
  registers: [register]
});
const mediasoupWorkerTransports = new Gauge({
  name: 'lvs_mediasoup_worker_transports',
  help: 'Live WebRTC transports on each mediasoup worker, by role (producer = WHIP, consumer = WHEP)',
  labelNames: ['worker', 'role'],
  registers: [register]
});
const mediasoupWorkerCpuRatio = new Gauge({
  name: 'lvs_mediasoup_worker_cpu_ratio',
  help: 'Per-worker CPU over the last sample interval, as a fraction of one core (worker.getResourceUsage)',
  labelNames: ['worker'],
  registers: [register]
});

// Mediasoup worker-died recovery. Increments every time restartWorker() in
// src/app.js completes a successful swap onto a fresh worker + router.
// Operators alert on a non-zero rate — a healthy pod restarts its worker
// zero times over its lifetime; a sustained rate means the worker is
// crashing repeatedly (OOM, segfault, native-module mismatch).
const workerRestartTotal = new Counter({
  name: 'lvs_worker_restart_total',
  help: 'Mediasoup worker restarts on this pod (cumulative)',
  registers: [register]
});

// 2026-06-02 silent-crash fix: ffmpeg recording exited (cleanly OR via
// SIGTERM after >5s) without writing >1KB of media. This is the
// load-bearing failure mode that produced 85% empty .mp4s pre-fix —
// `sfu_recording_ffmpeg_exit_total{code_class=normal}` hid it because the
// exit code was 0. Alert rule: rate > 0 over 5m → page.
const recordingSilentEmptyTotal = new Counter({
  name: 'lvs_recording_silent_empty_total',
  help: 'Recording ffmpeg exited (clean OR torn-down post-5s) without writing playable media',
  registers: [register]
});

// v3.1 — leg admitted on producerAdded but never received RTP within
// the first-RTP window (default 8s). Cause is upstream: publisher's
// browser PeerConnection failed ICE/DTLS before flowing any packets.
// Distinct from silent-empty (which is ffmpeg-side) because no ffmpeg
// child was ever spawned. Labels:
//   reason: 'no_first_rtp' | 'producer_closed_pre_rtp' (future)
const recordingDeadProducerTotal = new Counter({
  name: 'lvs_recording_dead_producer_total',
  help: 'Producer admitted to recording leg but never flowed RTP — leg reaped without spawning ffmpeg',
  labelNames: ['reason'],
  registers: [register]
});

// Initialize unlabeled gauges/counters so /metrics shows them as 0 immediately
// rather than waiting for the first set/inc call. Labeled metrics only appear
// after their first labels() call, which is the prom-client convention.
clusterSize.set(0);
ownedLocally.set(0);
lockHeldLocally.set(0);
admissionGateInflight.set(0);
admissionGateCapacity.set(0);
admissionGateUtilization.set(0);
activeSessions.set(0);
mediasoupWorkerCpuPct.set(0);
mediasoupWorkerCpuSecondsTotal.inc(0);
// Counters start at 0 by definition once registered; touch them so they
// appear in /metrics output without needing a first inc().
orphanedTotal.inc(0);
duplicateClaimTotal.inc(0);
admissionGateRejectedTotal.inc(0);
workerRestartTotal.inc(0);
// Labeled counter — initialize each result label so /metrics shows them as
// zero immediately. Without these, the labels only appear after first inc().
recordingUploadRetryTotal.labels('success').inc(0);
recordingUploadRetryTotal.labels('fail').inc(0);
recordingUploadRetryTotal.labels('dropped').inc(0);
recordingFinalizeIntegrityTotal.labels('ok').inc(0);
recordingFinalizeIntegrityTotal.labels('degraded').inc(0);
recordingFinalizeIntegrityTotal.labels('truncated').inc(0);
recordingFinalizeHardCeilingTotal.inc(0);
recordingRepairTotal.labels('success').inc(0);
recordingRepairTotal.labels('fail').inc(0);
recordingRepairTotal.labels('exhausted').inc(0);
recordingSilentEmptyTotal.inc(0);

// Transparent channel forwarding (hub#2159 follow-up).
//
// Replaces the prior 421-Misdirected path: when a WHIP/WHEP arrives on a
// non-owning pod, the SFU proxies the request to the owner pod over HTTP
// via ChannelRouter.proxyRequestToOwner — the browser never sees a 421,
// only the eventual successful response from whichever pod it hit.
// `status='success'` means the owner returned a 2xx/3xx/4xx (proxy hop
// itself worked); `status='error'` covers 5xx upstream, transport
// failures, timeouts, and unknown-owner refusals. Sustained high
// `kind=whip,status=success` rate is the new "LB has no ownership
// affinity" signal.
const channelForwardProxiedTotal = new Counter({
  name: 'channel_forward_proxied_total',
  help: 'WHIP/WHEP requests transparently proxied to the channel owner pod',
  labelNames: ['kind', 'status'],
  registers: [register]
});
channelForwardProxiedTotal.labels('whip', 'success').inc(0);
channelForwardProxiedTotal.labels('whip', 'error').inc(0);
channelForwardProxiedTotal.labels('whep', 'success').inc(0);
channelForwardProxiedTotal.labels('whep', 'error').inc(0);

// RoomMembership cluster-aware SREM sweep. Increments every time the
// singleton-leader sweep evicts a podId that's no longer in the dcore
// ALIVE set from a `lvs:room-viewers:<arn>` SET. Behind the
// RM_DEAD_POD_SWEEP_ENABLED flag — counter stays flat at zero until
// the flag flips ON. Operators alert on the *absence* of increments
// during a known pod-loss event as a sign the sweep loop is wedged.
const roomMembershipDeadPodEvictedTotal = new Counter({
  name: 'sfu_room_membership_dead_pod_evicted_total',
  help: 'RoomMembership SREMs of dead-pod entries from viewer SETs (sweep-driven)',
  labelNames: ['node_id'],
  registers: [register]
});

// Placement-aware claim (D1 / hub#1365).
const channelClaimRedirectedTotal = new Counter({
  name: 'channel_claim_redirected_total',
  help: 'ChannelRouter.claim() short-circuited with a redirect-to-peer decision',
  labelNames: ['reason'],
  registers: [register]
});
channelClaimRedirectedTotal.labels('placement').inc(0);
channelClaimRedirectedTotal.labels('admission_pickoff').inc(0);

const channelClaimRedirectLoopAvoidedTotal = new Counter({
  name: 'channel_claim_redirect_loop_avoided_total',
  help: 'ChannelRouter.claim() hit the placement-hop cap and forced a local claim',
  registers: [register]
});
channelClaimRedirectLoopAvoidedTotal.inc(0);

const channelClaimPlacementSkew = new Gauge({
  name: 'channel_claim_placement_skew',
  help: 'Most-recent placement decision skew: (selfScore - chosenScore) / selfScore, in [0,1]',
  registers: [register]
});
channelClaimPlacementSkew.set(0);

// Admission-gate 307 pickoff (D2 v1, hub#1366) -----------------------------
const admissionGate307Total = new Counter({
  name: 'sfu_admission_gate_307_total',
  help: '307 pickoff redirects emitted by the AdmissionGate saturation path',
  labelNames: ['target_node', 'scope'],
  registers: [register]
});

const admissionGate307FailedTotal = new Counter({
  name: 'sfu_admission_gate_307_failed_total',
  help: 'Saturated admission-gate requests that fell through to 503 instead of 307',
  labelNames: ['reason'],
  registers: [register]
});

let Histogram;
try { Histogram = promClient.Histogram; }
catch (_) { Histogram = null; }
let admissionGateRedirectChainLength;
if (Histogram) {
  admissionGateRedirectChainLength = new Histogram({
    name: 'sfu_admission_gate_redirect_chain_length',
    help: 'Pickoff chain length when a 307 hop sequence resolves (terminal hop count)',
    buckets: [0, 1, 2, 3, 4, 5],
    registers: [register]
  });
} else {
  admissionGateRedirectChainLength = { observe: () => {} };
}
admissionGate307FailedTotal.labels('gossip_empty').inc(0);
admissionGate307FailedTotal.labels('no_eligible_peer').inc(0);
admissionGate307FailedTotal.labels('loop_detected').inc(0);
admissionGate307FailedTotal.labels('max_hops').inc(0);
admissionGate307FailedTotal.labels('no_router').inc(0);
admissionGate307FailedTotal.labels('secret_missing').inc(0);
admissionGate307FailedTotal.labels('flag_off').inc(0);

// ── ADR-003 Phase 2 — placement strategy pipeline metrics ───────────────
// Three must-ship metrics per the Phase-2 review (agent 6):
//   - sfu_placement_decision_total{outcome}: counter of pipeline outcomes
//   - sfu_placement_decision_latency_seconds{outcome}: end-to-end pipeline
//     wall-clock per claim (histogram)
//   - sfu_room_affinity_registry_size{node_id}: gauge of locally-held
//     room-affinity leases (leak detector + capacity signal)
const placementDecisionTotal = new Counter({
  name: 'sfu_placement_decision_total',
  help: 'Placement strategy pipeline decisions, labelled by winning outcome.',
  labelNames: ['outcome'],
  registers: [register],
});
let placementDecisionLatencySeconds;
if (Histogram) {
  placementDecisionLatencySeconds = new Histogram({
    name: 'sfu_placement_decision_latency_seconds',
    help: 'Wall-clock duration of runPlacementPipeline per claim.',
    labelNames: ['outcome'],
    buckets: [0.001, 0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5],
    registers: [register],
  });
} else {
  placementDecisionLatencySeconds = { observe: () => {}, labels: () => ({ observe: () => {} }) };
}
const roomAffinityRegistrySize = new Gauge({
  name: 'sfu_room_affinity_registry_size',
  help: 'Number of room-affinity leases currently held by this pod.',
  registers: [register],
});
// Pre-seed the outcome labels so dashboards always have a series.
for (const outcome of ['room_affine', 'load_only', 'overflow_buddy', 'default', 'strategy_error']) {
  placementDecisionTotal.labels(outcome).inc(0);
}

module.exports = {
  // Metric objects (exposed for tests and advanced wiring; prefer setters below).
  clusterSize,
  clusterMemberStatus,
  ownedLocally,
  orphanedTotal,
  duplicateClaimTotal,
  lockHeldLocally,
  electionLeader,
  jwtSignedTotal,
  jwtVerifiedTotal,
  admissionGateInflight,
  admissionGateCapacity,
  admissionGateRejectedTotal,
  recordingUploadRetryTotal,
  recordingFinalizeIntegrityTotal,
  recordingFinalizeHardCeilingTotal,
  recordingRepairTotal,
  recordingSilentEmptyTotal,
  recordingDeadProducerTotal,
  channelForwardProxiedTotal,
  roomMembershipDeadPodEvictedTotal,
  channelClaimRedirectedTotal,
  channelClaimRedirectLoopAvoidedTotal,
  channelClaimPlacementSkew,
  placementDecisionTotal,
  placementDecisionLatencySeconds,
  roomAffinityRegistrySize,
  admissionGate307Total,
  admissionGate307FailedTotal,
  admissionGateRedirectChainLength,
  admissionGateUtilization,
  activeSessions,
  mediasoupWorkerCpuSecondsTotal,
  mediasoupWorkerCpuPct,
  workerRestartTotal,
  // Setter helpers — preferred call surface for migration-phase wiring.
  setClusterSize: (n) => clusterSize.set(n),
  setMemberStatus: (node, status) => clusterMemberStatus.labels(node).set(status),
  setOwnedLocally: (n) => ownedLocally.set(n),
  incOrphaned: () => orphanedTotal.inc(),
  incDuplicateClaim: () => duplicateClaimTotal.inc(),
  setLockHeldLocally: (n) => lockHeldLocally.set(n),
  setElectionLeader: (group, isLeader) => electionLeader.labels(group).set(isLeader ? 1 : 0),
  incJwtSigned: (alg) => jwtSignedTotal.labels(alg).inc(),
  incJwtVerified: (alg, result) => jwtVerifiedTotal.labels(alg, result).inc(),
  setAdmissionGateInflight: (n) => admissionGateInflight.set(n),
  setAdmissionGateCapacity: (n) => admissionGateCapacity.set(n),
  setAdmissionGateUtilization: (ratio) => admissionGateUtilization.set(ratio),
  incAdmissionGateRejected: () => admissionGateRejectedTotal.inc(),
  // Admission-gate 307 pickoff (D2 v1, hub#1366).
  // scope: 'whip' | 'whep'.
  incAdmissionGate307: (targetNode, scope) =>
    admissionGate307Total.labels(targetNode || 'unknown', scope || 'unknown').inc(),
  // reason: 'gossip_empty' | 'no_eligible_peer' | 'loop_detected'
  //       | 'max_hops' | 'no_router' | 'secret_missing' | 'flag_off'
  incAdmissionGate307Failed: (reason) =>
    admissionGate307FailedTotal.labels(reason || 'unknown').inc(),
  observeAdmissionGateRedirectChainLength: (hops) =>
    admissionGateRedirectChainLength.observe(Number(hops) || 0),
  // ADR-003 Phase 2 — placement pipeline observation. outcome is the
  // reason returned by the winning strategy (or 'default' when the
  // pipeline exhausts without a redirect, or 'strategy_error' on a
  // per-strategy throw/timeout). durationMs is the full pipeline
  // wall-clock, not per-strategy.
  observePlacementDecision: ({ outcome, durationMs }) => {
    const safeOutcome = typeof outcome === 'string' && outcome.length > 0 ? outcome : 'default';
    try { placementDecisionTotal.labels(safeOutcome).inc(); } catch (_) {}
    try { placementDecisionLatencySeconds.labels(safeOutcome).observe((Number(durationMs) || 0) / 1000); } catch (_) {}
  },
  setRoomAffinityRegistrySize: (n) => roomAffinityRegistrySize.set(Number(n) || 0),
  // result: 'success' | 'fail' | 'dropped'
  incRecordingUploadRetry: (result) => recordingUploadRetryTotal.labels(result).inc(),
  // result: 'ok' | 'degraded' | 'truncated'
  incRecordingFinalizeIntegrity: (result) => recordingFinalizeIntegrityTotal.labels(result).inc(),
  incRecordingFinalizeHardCeiling: () => recordingFinalizeHardCeilingTotal.inc(),
  // result: 'success' | 'fail' | 'exhausted'
  incRecordingRepair: (result) => recordingRepairTotal.labels(result).inc(),
  // 2026-06-02 silent-crash fix: ffmpeg exited (clean OR torn-down) with
  // no playable media. Operator alerts on rate > 0 / 5m.
  incRecordingSilentEmpty: () => recordingSilentEmptyTotal.inc(),
  // reason: 'no_first_rtp'
  incRecordingDeadProducer: (reason) => recordingDeadProducerTotal.labels(reason || 'no_first_rtp').inc(),
  // Transparent proxy hop. kind: 'whip' | 'whep'. status: 'success' | 'error'.
  // See `channelForwardProxiedTotal` declaration for the success/error
  // semantics (success = proxy hop worked end-to-end; error = transport
  // failure, 5xx upstream, timeout, or no known owner).
  incChannelForwardProxied: (kind, status) => channelForwardProxiedTotal.labels(kind, status).inc(),
  // RoomMembership cluster sweep evicted a dead pod from a viewer SET.
  // Operators should see this count climb during a rolling deploy
  // (briefly, until gossip converges) and during pod-loss incidents.
  incRoomMembershipDeadPodEvicted: (nodeId) =>
    roomMembershipDeadPodEvictedTotal.labels(nodeId || 'unknown').inc(),
  // Placement-aware claim (D1). reason: 'placement' | 'admission_pickoff'.
  incChannelClaimRedirected: (reason) =>
    channelClaimRedirectedTotal.labels(reason || 'placement').inc(),
  // Hop-cap tripped — placement step skipped for this claim.
  incChannelClaimRedirectLoopAvoided: () => channelClaimRedirectLoopAvoidedTotal.inc(),
  // Most-recent (selfScore - chosenScore) / selfScore. Clamp callers to [0,1].
  setChannelClaimPlacementSkew: (skew) => {
    const v = Number(skew);
    if (!Number.isFinite(v)) return;
    channelClaimPlacementSkew.set(Math.max(0, Math.min(1, v)));
  },
  setActiveSessions: (n) => activeSessions.set(n),
  // Pass the per-interval delta (seconds of CPU consumed since last sample).
  // Counter is monotonic; gauge is instantaneous fraction-of-one-core.
  incMediasoupWorkerCpuSeconds: (deltaSeconds) => mediasoupWorkerCpuSecondsTotal.inc(deltaSeconds),
  setMediasoupWorkerCpuPct: (pct) => mediasoupWorkerCpuPct.set(pct),
  incWorkerRestart: () => workerRestartTotal.inc(),
  // Per-worker placement balance. `snapshot` is WorkerPool.getLoadSnapshot().
  setWorkerPlacement: (snapshot) => {
    for (const w of snapshot || []) {
      const worker = String(w.index);
      mediasoupWorkerRooms.labels(worker).set(Number(w.rooms) || 0);
      mediasoupWorkerTransports.labels(worker, 'producer').set(Number(w.producers) || 0);
      mediasoupWorkerTransports.labels(worker, 'consumer').set(Number(w.consumers) || 0);
    }
  },
  setWorkerCpuRatio: (index, ratio) => mediasoupWorkerCpuRatio.labels(String(index)).set(ratio),
  mediasoupWorkerRooms,
  mediasoupWorkerTransports,
  mediasoupWorkerCpuRatio,
  // Re-export the shared register so callers can reach it without a second import.
  register
};
