// Per-channel recording pipeline manager.
// FFmpeg writes a series of fragmented MP4 segments via `-f segment`. As each
// segment is closed by ffmpeg, a fs.watch hook detects the new file and uploads
// it to the configured storage backend (local | s3 | gcs | azure).
// On stopRecording(arn) we SIGTERM ffmpeg, wait for the last segment to flush,
// upload anything remaining, then emit recording.completed.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const dgram = require('dgram');
const { spawn } = require('child_process');
const { createBackend } = require('../storage');
const { reserveFreeUdpPort } = require('../utils/freeUdpPort');
// ADR-001 Wave 2 — DirectTransport-based capture replaces the legacy
// PlainTransport+UDP+ffmpeg-bind dance. Node receives RTP via
// consumer.on('rtp') (no UDP between mediasoup and Node) and forwards
// to ffmpeg via dgram.send() to a port ffmpeg binds. Eliminates the
// port-handoff race that produced silent-empty recordings.
const { DirectConsumerToUdp } = require('./DirectConsumerToUdp');
// Wave 3 / ADR-002 — channel recording profile registry. Replaces
// direct reads of cfg.composePerPeer / cfg.transcribe with a single
// resolution that handles both new profile-bearing rows and legacy
// flag-tuple rows (back-compat synthesis).
const {
  resolveRecordingProfile,
  RECORDING_PROFILE_REGISTRY_VERSION,
} = require('@connorhoehn/event-catalog');
const log = require('../log').child({ subsystem: 'recording' });
// P2 — recording lifecycle metrics. Required side-effect-loaded for
// Prometheus to expose the counters; helpers are no-ops if prom-client
// is missing (defensive stub in observability/metrics).
const metrics = require('../observability/metrics');
// hub#1275 — finalize integrity grading + mux-repair counter live on the
// cluster-metrics registry (the `lvs_*` namespace) so they coexist with the
// recording-upload-retry queue's metric.
const clusterMetrics = require('../observability/cluster-metrics');
const { probeAll } = require('./integrityProbe');
const {
  releaseLocalMedia,
  deleteAfterUploadEnabled,
  LocalRecordingJanitor,
} = require('./localMediaRelease');
const { getStage, isRecordingPinned } = require('./storedMediaStage');
const { classifyComposeSources, storedSourceFor } = require('./composeSources');
// Wave 8 Stream 8.7 — crash recovery registry. Optional: when present, every
// recording start registers a lease with a 30s TTL; every clean finalize
// releases it. Orphaned leases (pod died mid-recording) are adopted by the
// recording-sweeper singleton and transitioned to state=failed:incomplete.
// Gated by RECORDING_CRASH_RECOVERY_ENABLED (default false) at registry level.
// eslint-disable-next-line no-unused-vars
const RecordingSessionRegistry = require('./RecordingSessionRegistry');

// Build a credential-free snapshot of the storage backend config so
// RecordingGc can reconstruct an equivalent backend at sweep time.
// Returned shape is the inverse of `createBackend(config)` — pass it back to
// createBackend with the same destination key and it returns an equivalent
// backend (credentials filled in from env at construction).
function buildStorageSnapshot(destination, cfg, localOutputDir) {
  if (destination === 's3') {
    const s3 = (cfg && cfg.s3) || {};
    return {
      destination: 's3',
      s3: {
        bucket: s3.bucket || null,
        region: s3.region || null,
        endpoint: s3.endpoint || null,
        prefix: s3.prefix || null,
      },
    };
  }
  // 'local' (and any future destination that isn't wired into the GC yet)
  // — the GC's existing local-file path uses outputDir directly.
  return { destination: 'local', outputDir: localOutputDir };
}

// Reconnect window (like IVS's recording-reconnect window): when the last
// producer of a per-peer recording goes away, keep the recording open this
// long and continue it if a publisher returns, instead of finalizing on the
// next tick and starting a new recording. RECORDING_RECONNECT_WINDOW_SECONDS,
// default 0 = finalize at once (the previous behaviour). Channel recording
// config has no field for it (channelStore drops unknown keys). Single-file
// recordings are not held: their ffmpeg reads one producer's RTP and exits on
// its own ~10 s after that producer closes, and playback (composed-url.js,
// platform-api) plays one file per recording. A reconnect splits a
// single-file broadcast into recordings linked by broadcastId /
// previousRecordingId; the window decides whether one started after the
// previous one already ended (no producers in between) still continues it.
function recordingReconnectWindowMs() {
  const n = Number(process.env.RECORDING_RECONNECT_WINDOW_SECONDS);
  return Number.isFinite(n) && n > 0 ? Math.round(n * 1000) : 0;
}

// Owner tag on upload-retry entries enqueued by this manager; routes them
// back to it (RecordingUploadRetry.registerOwner). Every upload a recording
// makes — segments, per-peer legs, the composed output and the thumbnail —
// goes through the same queue; `kind` on the entry says which part of the
// persisted record a successful retry fills in.
const UPLOAD_RETRY_OWNER = 'recording-manager';
const UPLOAD_KINDS = new Set(['segment', 'leg', 'composed', 'thumbnail']);

// A record whose media did not all reach storage carries
//   uploadStatus: 'pending' (some keys still queued for retry)
//               | 'failed'  (nothing queued, at least one key never stored)
//               | 'ok'      (was pending, every queued key since stored)
//   pendingUploads / failedUploads: storage keys in each state — segments,
//   legs, the composed output and the thumbnail alike.
// Records that uploaded cleanly at finalize carry none of these fields.
// A leg or composed output that is not in storage also says so on its own
// entry (tracks[].uploadStatus, composedSegment.uploadStatus).

// The composed output and the thumbnail are not part of what
// recording.completed announces as the recording (compose runs after it; a
// thumbnail falls back to the pod's HTTP route), so their pending uploads do
// not hold the webhook back. Segment and leg uploads do.
function _keyGatesCompletion(key) {
  return typeof key === 'string' && !/\/(composed\.mp4|thumbnail\.jpg)$/.test(key);
}

// A leg whose upload is outstanding ('pending' / 'failed') is not in storage.
function _legStored(t) {
  return !!t && t.uploadStatus !== 'pending' && t.uploadStatus !== 'failed';
}

// True when at least one piece of the recording's media is in storage: a
// segment, or a leg whose upload is not outstanding.
function _hasStoredMedia(rec) {
  if (Array.isArray(rec.segments) && rec.segments.length > 0) return true;
  return Array.isArray(rec.tracks) && rec.tracks.some(_legStored);
}

// Put `key` in pendingUploads (queued for retry) or failedUploads (not) and
// recompute uploadStatus. Used when an upload fails after the record exists.
function _markUploadOutstanding(rec, key, queued) {
  const pending = (Array.isArray(rec.pendingUploads) ? rec.pendingUploads : []).filter((k) => k !== key);
  const failed = (Array.isArray(rec.failedUploads) ? rec.failedUploads : []).filter((k) => k !== key);
  (queued ? pending : failed).push(key);
  rec.pendingUploads = pending;
  rec.failedUploads = failed;
  rec.uploadStatus = pending.length > 0 ? 'pending' : 'failed';
  rec.uploadUpdatedAt = new Date().toISOString();
}

// Compose ffmpeg step timeout: proportional to the media duration the step
// renders, clamped to a floor and a ceiling. A step that runs past it is
// killed and the job fails retryable (the compose reaper re-drives it).
//   LVS_COMPOSE_STEP_TIMEOUT_FACTOR  (default 3 — x the step's media duration)
//   LVS_COMPOSE_STEP_TIMEOUT_MIN_MS  (default 120000)
//   LVS_COMPOSE_STEP_TIMEOUT_MAX_MS  (default 7200000)
function composeStepTimeoutMs(mediaDurationMs) {
  const num = (name, dflt) => {
    const n = Number(process.env[name]);
    return Number.isFinite(n) && n > 0 ? n : dflt;
  };
  const factor = num('LVS_COMPOSE_STEP_TIMEOUT_FACTOR', 3);
  const floor = num('LVS_COMPOSE_STEP_TIMEOUT_MIN_MS', 120000);
  const ceiling = Math.max(floor, num('LVS_COMPOSE_STEP_TIMEOUT_MAX_MS', 7200000));
  const d = Number.isFinite(mediaDurationMs) && mediaDurationMs > 0 ? mediaDurationMs : 0;
  return Math.round(Math.min(ceiling, Math.max(floor, d * factor)));
}

// A compose that failed retryable (a step timed out) leaves composeStatus
// non-terminal so the reaper re-drives it; after this many such failures the
// record is stamped 'failed'. LVS_COMPOSE_MAX_RETRYABLE_FAILURES, default 3.
function composeMaxRetryableFailures() {
  const n = parseInt(process.env.LVS_COMPOSE_MAX_RETRYABLE_FAILURES, 10);
  return Number.isFinite(n) && n > 0 ? n : 3;
}

// Recompute uploadStatus after pendingUploads/failedUploads changed.
function _settleUploadStatus(rec) {
  if (rec.uploadStatus !== 'pending' && rec.uploadStatus !== 'failed') return;
  if ((rec.pendingUploads || []).length > 0) return;
  const next = (rec.failedUploads || []).length > 0 ? 'failed' : 'ok';
  if (next !== rec.uploadStatus) {
    rec.uploadStatus = next;
    rec.uploadUpdatedAt = new Date().toISOString();
  }
}

// A record persisted while uploads were pending holds its recording.completed
// webhook (completedWebhookProfile). Release it once no segment or leg upload
// is pending and at least one segment or leg is in storage; returns the
// profile to emit with, or null. Removes the marker so the webhook is sent
// once. The transcription enqueue is held and released with it.
function _takeDeferredWebhookProfile(rec) {
  if (!rec.completedWebhookProfile) return null;
  if ((rec.pendingUploads || []).some(_keyGatesCompletion)) return null;
  if (!_hasStoredMedia(rec)) return null;
  const profile = rec.completedWebhookProfile;
  delete rec.completedWebhookProfile;
  return profile;
}

// How long a leg may sit admitted-but-silent before we call the publisher
// dead. Was a local const inside _wireProducerLifecycle (the DYNAMIC,
// mid-call cohort only); hoisted 2026-09-08 so the STATIC startup cohort
// can share the same window, and so tests can shorten it.
//
// Why the static cohort needs it at all: mediasoup producers outlive their
// publisher's socket by the ~20s ICE grace, so a recording that starts
// within that window admits producers belonging to someone who has already
// disconnected. `findAllProducersForChannel` sees them, the NO_PRODUCERS
// guard passes, and ffmpeg is handed an SDP nothing will ever send to. The
// result is a 796-byte header-only mp4 ("Could not find codec parameters
// for stream 0 ... unspecified size" / "Error during demuxing: Operation
// timed out" / "Output file is empty"), a phantom tracks[] entry carrying a
// plausible wall-clock durationMs, and a compose that correctly refuses
// with NoViableInputs. Observed on 3 of 7 local recordings 2026-09-08.
const FIRST_RTP_TIMEOUT_MS = (() => {
  const ms = parseInt(process.env.RECORDING_FIRST_RTP_TIMEOUT_MS, 10);
  return Number.isFinite(ms) && ms > 0 ? ms : 8000;
})();

// Sum of RTP packets this leg's bridges have accepted from mediasoup since
// they were started. The bridge is the canonical packet counter (ADR-001) —
// disk-truth that a packet really arrived, not a control-plane event. Any
// packet on ANY kind means the publisher is alive, so we sum rather than
// picking a watch-kind.
function _legRtpPushed(legOrAdmission) {
  let n = 0;
  for (const b of (legOrAdmission && legOrAdmission.bridges) || []) {
    try { n += (b.stats().pushed || 0); } catch (_) { /* bridge torn down */ }
  }
  return n;
}

// Recording profile `maxLegs` caps how many PARTICIPANTS a per-peer recording
// records — the registry sets dm 2, broadcast 1, hangout 12. It counts seats,
// not leg files: a participant's reconnect legs and their `:screen` share
// ride on their own seat, so a reconnect never pushes someone out of a 1:1
// call and a screen share in a DM is still recorded. Legs with no
// participantId are one seat each. A non-positive cap (profile `none`
// carries 0, and `none` channels still record — REC-2 is undecided) or a
// missing one means no cap.
function _recordingSeatCap(profile) {
  const n = profile && profile.maxLegs;
  return Number.isInteger(n) && n > 0 ? n : null;
}

function _recordingSeat(leg) {
  const pid = leg && leg.participantId;
  if (typeof pid !== 'string' || pid === '') {
    return `producer:${leg && (leg.videoProducerId || leg.audioProducerId || leg.legId)}`;
  }
  return pid.endsWith(':screen') ? pid.slice(0, -':screen'.length) : pid;
}

// Persisted as record.participantsNotRecorded: one entry per participant the
// cap kept out, at the first time they were refused (ms from start).
function _noteNotRecorded(list, leg, atMs, maxLegs) {
  const participantId = (leg && leg.participantId) || null;
  if (participantId && list.some((e) => e.participantId === participantId)) return;
  list.push({
    participantId,
    userId: (leg && leg.userId) || null,
    atMs: Math.max(0, Math.round(atMs)),
    reason: 'max-legs',
    maxLegs,
  });
}

// Disk-space pre-check before starting a recording. ffmpeg will crash hours
// in if the filesystem fills up — refusing to start when we're already under
// the floor is much cheaper than discovering it mid-stream. Default 1 GiB.
const RECORDING_MIN_FREE_BYTES = (() => {
  const gb = parseFloat(process.env.RECORDING_MIN_FREE_GB);
  return (Number.isFinite(gb) && gb >= 0 ? gb : 1) * 1024 * 1024 * 1024;
})();

// Returns bytes free under `dir`, or null if the check can't run (older node,
// missing path, fs error). We prefer fs.statfs (node 18.15+) and fall back to
// fs.statvfsSync-less platforms via a `null` return (treat as unknown — caller
// decides whether to gate).
function _bytesFreeAt(dir) {
  try {
    if (typeof fs.statfsSync === 'function') {
      const st = fs.statfsSync(dir);
      // statfs returns bsize (block size) and bavail (available blocks).
      // Multiply for bytes free to a non-root caller.
      return Number(st.bsize) * Number(st.bavail);
    }
  } catch (_) { /* swallow: handled by null return */ }
  return null;
}

// A transport whose DTLS hasn't finished is still a valid recording target —
// mediasoup queues consume() against a 'connecting' transport and starts
// pulling RTP the moment DTLS completes. Filtering 'connecting' out caused
// the NO_PRODUCERS storm: the WHIP handler's `connectTransport` call returns
// before DTLS finishes, so the immediately-following recording tick saw the
// producer's transport in 'connecting' and skipped it. Only states that
// signal an unrecoverable transport (closed, failed, disconnected) should
// disqualify a producer.
function _producerTransportUsable(transportManager, producerId) {
  const live = transportManager && transportManager.getProducer(producerId);
  if (!live || live.closed) return false;
  const tInfo = transportManager.getTransportForProducer(producerId);
  if (!tInfo || !tInfo.transport) return true;
  const dtls = tInfo.transport.dtlsState;
  // 'new' / 'connecting' / 'connected' are all OK — mediasoup will buffer
  // until DTLS is up. 'closed' / 'failed' / 'disconnected' are terminal.
  if (dtls === 'closed' || dtls === 'failed' || dtls === 'disconnected') return false;
  return true;
}

function findProducersForChannel({ roomManager, meshPipeManager, transportManager }, arn) {
  const out = { video: null, audio: null };
  const room = roomManager.getRoom(arn);
  if (room) {
    for (const part of room.participants.values()) {
      for (const p of part.producers.values()) {
        if (out.video && out.audio) break;
        if (p.kind === 'video' && !out.video) {
          if (_producerTransportUsable(transportManager, p.id)) out.video = p.id;
        }
        if (p.kind === 'audio' && !out.audio) {
          if (_producerTransportUsable(transportManager, p.id)) out.audio = p.id;
        }
      }
    }
  }
  if (meshPipeManager) {
    if (typeof meshPipeManager.pipedProducersForArn === 'function') {
      for (const { producerId: id, info } of meshPipeManager.pipedProducersForArn(arn)) {
        if (info.kind === 'video' && !out.video) out.video = id;
        if (info.kind === 'audio' && !out.audio) out.audio = id;
      }
    } else {
      // Back-compat fallback for test mocks without the secondary index.
      for (const [id, info] of meshPipeManager.pipedProducers) {
        if (info.roomId !== arn) continue;
        if (info.kind === 'video' && !out.video) out.video = id;
        if (info.kind === 'audio' && !out.audio) out.audio = id;
      }
    }
  }
  return out;
}

// A paired leg is attributable only when both recorded producers carry the
// same verified token seat and signed user. Explicit null retains a conflict
// instead of disguising conflicting proof as missing legacy metadata.
function recordingTokenIdentity(first, paired) {
  const supplied = value => value && Object.prototype.hasOwnProperty.call(value, 'tokenParticipantId');
  if (!supplied(first) && !supplied(paired)) return {};
  const valid = value => value && typeof value.tokenParticipantId === 'string'
    && value.tokenParticipantId.trim() && typeof value.userId === 'string' && value.userId.trim();
  if (!valid(first) || (paired && (!valid(paired)
    || first.tokenParticipantId !== paired.tokenParticipantId || first.userId !== paired.userId))) {
    return { tokenParticipantId: null };
  }
  return { tokenParticipantId: first.tokenParticipantId };
}

// R2 — full per-producer enumeration. findProducersForChannel returns ONLY
// the first usable video + first usable audio because the legacy single-
// ffmpeg pipeline can mux at most one of each. The compose path needs the
// FULL set: one per-peer recording leg per video producer, then xstack'd
// into a grid in the post-call compose step. Returns:
//   { videos: [{producerId, participantId}], audios: [{producerId, participantId}] }
// participantId is best-effort — mesh-piped producers don't carry one.
function findAllProducersForChannel({ roomManager, meshPipeManager, transportManager }, arn) {
  const videos = [];
  const audios = [];
  const room = roomManager.getRoom(arn);
  if (room) {
    for (const [participantId, part] of room.participants.entries()) {
      for (const p of part.producers.values()) {
        if (!_producerTransportUsable(transportManager, p.id)) continue;
        const identity = recordingTokenIdentity(p);
        if (p.kind === 'video') videos.push({ producerId: p.id, participantId, userId: p.userId, ...identity });
        else if (p.kind === 'audio') audios.push({ producerId: p.id, participantId, userId: p.userId, ...identity });
      }
    }
  }
  if (meshPipeManager) {
    if (typeof meshPipeManager.pipedProducersForArn === 'function') {
      for (const { producerId: id, info } of meshPipeManager.pipedProducersForArn(arn)) {
        if (info.kind === 'video') videos.push({ producerId: id, participantId: null });
        else if (info.kind === 'audio') audios.push({ producerId: id, participantId: null });
      }
    } else {
      for (const [id, info] of meshPipeManager.pipedProducers) {
        if (info.roomId !== arn) continue;
        if (info.kind === 'video') videos.push({ producerId: id, participantId: null });
        else if (info.kind === 'audio') audios.push({ producerId: id, participantId: null });
      }
    }
  }
  return { videos, audios };
}

/**
 * How many distinct PARTICIPANTS are publishing into a channel.
 *
 * Distinct from countProducersForChannel, which counts producers: one person
 * publishing audio+video is 2 producers but 1 participant. Recording policy
 * cares about people ("is this a conversation yet?"), not track count.
 *
 * Piped producers from peer pods count as one participant each — a remote
 * publisher is a person we cannot see the participant record for, and calling
 * them zero would let a two-pod call record as if it were solo.
 */
function countPublishingParticipants({ roomManager, meshPipeManager }, arn) {
  let n = 0;
  const room = roomManager && roomManager.getRoom(arn);
  if (room) {
    const people = new Set();
    for (const [participantId, part] of room.participants.entries()) {
      if (!part.producers || part.producers.size === 0) continue;
      // WHIP metadata carries the authenticated JWT sub; camera and screen
      // reuse it. Never derive an application identity from a pid suffix.
      const producer = [...part.producers.values()].find(p => typeof p.userId === 'string' && p.userId);
      people.add(producer ? `user:${producer.userId}` : `participant:${participantId}`);
    }
    n += people.size;
  }
  if (meshPipeManager) {
    const seen = new Set();
    if (typeof meshPipeManager.pipedProducersForArn === 'function') {
      for (const info of meshPipeManager.pipedProducersForArn(arn)) {
        const who = (info && (info.participantId || info.producerId)) || null;
        if (who && !seen.has(who)) { seen.add(who); n += 1; }
      }
    } else if (meshPipeManager.pipedProducers) {
      for (const [pid, info] of meshPipeManager.pipedProducers) {
        if (info.roomId !== arn) continue;
        const who = (info && info.participantId) || pid;
        if (who && !seen.has(who)) { seen.add(who); n += 1; }
      }
    }
  }
  return n;
}

// A single-file recording's input is gone when every producer it reads has
// left the channel (no longer in the room or the mesh-pipe index) or closed
// its consumer (mediasoup 'producerclose'). Its ffmpeg is then blocked on a
// read that only times out ~10 s later and ignores SIGTERM until it does, so
// the session must not count as running: an encoder reconnect supersedes the
// old producers and the replacement producers need a recording of their own.
// A session that does not list its producers (built before this check, or by
// a test) never counts as gone.
function singleFileInputGone({ roomManager, meshPipeManager }, arn, s) {
  if (!s || (Array.isArray(s.legSessions) && s.legSessions.length > 0)) return false;
  const ids = Array.isArray(s.recordedProducerIds) ? s.recordedProducerIds : [];
  if (ids.length === 0) return false;
  const present = new Set();
  const room = roomManager && roomManager.getRoom(arn);
  if (room) {
    for (const part of room.participants.values()) {
      for (const id of part.producers.keys()) present.add(id);
    }
  }
  if (meshPipeManager) {
    if (typeof meshPipeManager.pipedProducersForArn === 'function') {
      for (const { producerId } of meshPipeManager.pipedProducersForArn(arn)) present.add(producerId);
    } else if (meshPipeManager.pipedProducers) {
      for (const [id, info] of meshPipeManager.pipedProducers) {
        if (info && info.roomId === arn) present.add(id);
      }
    }
  }
  const consumerFor = new Map((s.consumers || []).filter(Boolean).map((c) => [c.producerId, c]));
  return ids.every((id) => {
    const c = consumerFor.get(id);
    return !present.has(id) || (c != null && c.closed === true);
  });
}

function countProducersForChannel({ roomManager, meshPipeManager }, arn) {
  let n = 0;
  const room = roomManager.getRoom(arn);
  if (room) {
    for (const part of room.participants.values()) n += part.producers.size;
  }
  if (meshPipeManager) {
    if (typeof meshPipeManager.pipedProducersForArn === 'function') {
      // O(per-arn pipes) via the secondary index.
      for (const _ of meshPipeManager.pipedProducersForArn(arn)) n += 1;
    } else {
      for (const [, info] of meshPipeManager.pipedProducers) {
        if (info.roomId === arn) n += 1;
      }
    }
  }
  return n;
}

function codecToSdpRtpmap(codec) {
  const [, name] = codec.mimeType.split('/');
  const channels = codec.channels && codec.channels > 1 ? `/${codec.channels}` : '';
  return `${name.toUpperCase()}/${codec.clockRate}${channels}`;
}

function buildSdp({ videoConsumer, videoPort, audioConsumer, audioPort }) {
  const lines = [
    'v=0',
    'o=- 0 0 IN IP4 127.0.0.1',
    's=mediasoup-recording',
    'c=IN IP4 127.0.0.1',
    't=0 0'
  ];
  if (videoConsumer) {
    const codec = videoConsumer.rtpParameters.codecs[0];
    const pt = codec.payloadType;
    lines.push(`m=video ${videoPort} RTP/AVP ${pt}`);
    lines.push(`a=rtpmap:${pt} ${codecToSdpRtpmap(codec)}`);
    lines.push('a=recvonly');
  }
  if (audioConsumer) {
    const codec = audioConsumer.rtpParameters.codecs[0];
    const pt = codec.payloadType;
    lines.push(`m=audio ${audioPort} RTP/AVP ${pt}`);
    lines.push(`a=rtpmap:${pt} ${codecToSdpRtpmap(codec)}`);
    lines.push('a=recvonly');
  }
  return lines.join('\n') + '\n';
}

function arnSafe(arn) {
  return arn.replace(/[^a-zA-Z0-9._-]/g, '_');
}

// Best-effort inverse of arnSafe() for records written before `arn` was
// stamped onto the record (see _finalizeRecording). arnSafe is lossy, so
// this only reverses the ONE shape LVS actually mints —
//   arn:local:ivs:channel/<uuid>  ->  arn_local_ivs_channel_<uuid>
// (channelStore.js:143). Anything else is returned unchanged, which is
// harmless: the caller falls back to the on-disk record.json update path,
// and only the Redis-list mirror is missed.
function _arnFromSafeDir(dir) {
  const m = /^arn_([a-z0-9-]+)_([a-z0-9-]+)_([a-z0-9-]+)_(.+)$/i.exec(dir || '');
  if (!m) return dir;
  return `arn:${m[1]}:${m[2]}:${m[3]}/${m[4]}`;
}

class RecordingManager {
  constructor({ router, routerFor, transportManager, channelStore, roomManager, meshPipeManager, webhookDispatcher, coordination, uploadRetry, recordingRepair, transcriptionEnqueuer, sessionRegistry, streamEventsHub, outputDir = '/tmp/recordings' }) {
    this.router = router;
    // Optional per-channel router resolver (app.js: transportManager.routerForRoom).
    this._routerResolver = routerFor || null;
    this.transportManager = transportManager;
    this.channelStore = channelStore;
    this.roomManager = roomManager;
    this.meshPipeManager = meshPipeManager;
    this.webhookDispatcher = webhookDispatcher;
    // Optional — when present, recording start/stop emits a
    // `recording.state.changed` frame on the per-channel signal bus so
    // stage-WS subscribers (gateway HangoutOverlay) can drop their
    // GET /:arn/recording poll loop. Cross-pod fan-out is the hub's
    // concern via clusterAdapter.pubsub.
    this.streamEventsHub = streamEventsHub || null;
    // Optional — when present, recording records are stamped with the
    // current claim epoch (TD-6 fencing). Without it, records carry no
    // epoch and validateEpoch will treat them as legacy.
    this.coordination = coordination;
    // Optional — when present, _uploadSegment enqueues failed segments into
    // a Redis-backed retry queue (Block 22) instead of dropping them. The
    // periodic drain in the retry service will re-attempt with backoff.
    this.uploadRetry = uploadRetry || null;
    // Uploads this manager enqueues (segments, legs, composed output,
    // thumbnail) are retried, and their persisted record patched, by the
    // manager itself — the generic drain function src/app.js passes to
    // start() returns no URL and knows no record.
    if (this.uploadRetry && typeof this.uploadRetry.registerOwner === 'function') {
      this.uploadRetry.registerOwner(UPLOAD_RETRY_OWNER, {
        upload: (entry) => this._uploadRetriedSegment(entry),
        onUploaded: (entry, result) => this._onRetriedSegmentUploaded(entry, result),
        onExhausted: (entry) => this._onRetriedSegmentExhausted(entry),
      });
    }
    // hub#1275 — when present, recordings whose integrity probe grades
    // `degraded` are enqueued for mux-repair. The drain runs in the
    // background and may flip the persisted record's integrity back to
    // `ok` (success) or commit it to `truncated` (gave up). Optional —
    // the manager still records the integrity grade even when the queue
    // is absent.
    this.recordingRepair = recordingRepair || null;
    // Pick 3 / Wave 8 — when present, _finalizeRecording enqueues a
    // transcription job via Redis after _persistRecord when the channel's
    // recording profile has transcribe=true. DLQ + circuit-breaker logic
    // lives entirely inside TranscriptionJobEnqueuer; a failure here never
    // blocks the finalize path (enqueue is fire-and-forget, errors logged).
    this.transcriptionEnqueuer = transcriptionEnqueuer || null;
    // Wave 8 Stream 8.7 — crash recovery. When present (and
    // RECORDING_CRASH_RECOVERY_ENABLED=true), each startRecording() registers
    // a Redis lease; each stopRecording() releases it. A sibling pod's sweeper
    // adopts orphaned leases and writes a failed:incomplete record so there is
    // always an operator-actionable signal within 60s of pod death.
    this.sessionRegistry = sessionRegistry || null;
    // Start shared heartbeat ticker once the manager is constructed. Leases
    // are keyed by recordingId (see register() in both start paths), NOT by
    // the channel ARN that keys activeRecordings — refreshing ARN keys left
    // every real lease to expire one TTL into the recording.
    if (this.sessionRegistry) {
      this.sessionRegistry.startHeartbeat(() => [...this.activeRecordings.values()]
        .map((s) => s && s.recordingId)
        .filter(Boolean));
    }
    this.outputDir = outputDir; // local scratch dir; ffmpeg always writes here first
    this.activeRecordings = new Map();
    // Interval thumbnails of active recordings (RecordingThumbnailRecorder),
    // attached by src/app.js once the ThumbnailManager exists. Null: none.
    this.thumbnailRecorder = null;
    this.pending = new Map();
    this._tickTimer = null;
    // Compose reaper (startComposeReaper) — re-drives recordings whose
    // background compose never completed. Null until started.
    this._composeReaperTimer = null;
    this._composeReaperRunning = false;
    // recordingId -> number of runComposeJob calls in flight on this pod.
    // Local media is never released while a compose reads it.
    this._composeInProgress = new Map();
    // Per-pod LocalRecordingJanitor, started with the tick loop.
    this._localJanitor = null;
    // K14: arn -> true. Set by `requestChannel(arn)` (called from WHIP
    // handler after producer-create). Tick loop retries startRecording
    // every interval until success — covers the DTLS-handshake race that
    // makes the inline startRecording call NO_PRODUCERS.
    this._wantedChannels = new Set();
    // arn -> lock handle: a finalize on THIS pod holds `recording:<arn>`.
    // A start that finds the lock taken by it may proceed under that fence
    // (no other pod can hold the lock meanwhile): the finalize of a recording
    // whose encoder dropped holds the lock for seconds, exactly when the
    // reconnected encoder needs a new recording.
    this._finalizeLocks = new Map();
    // arn -> { recordingId, broadcastId, endedAtMs } of the last single-file
    // recording finalized on this pod. A new single-file recording that
    // starts within RECORDING_RECONNECT_WINDOW_SECONDS of it continues the
    // same broadcast (broadcastId / previousRecordingId on the record).
    this._lastSingleFileEnd = new Map();
    try { fs.mkdirSync(this.outputDir, { recursive: true }); } catch (_) {}

    // compose-grid (on-demand post-processing) — per-pod concurrency
    // budget. ffmpeg xstack is CPU-bound (per-input scale + libx264) so
    // letting an arbitrary number of jobs run in parallel would starve
    // the live recording paths. Default 2; tunable via env.
    const composeCap = parseInt(process.env.LVS_COMPOSE_MAX_CONCURRENCY, 10);
    this._composeSemaphore = {
      capacity: Number.isFinite(composeCap) && composeCap > 0 ? composeCap : 2,
      inUse: 0,
    };
    // jobId -> { arn, recordingId, status, progressPct, ... } — kept in
    // Redis as the durable record; this Map is a per-pod cache used by
    // the spawn callback (stderr progress updates) so we don't read-
    // modify-write every line.
    this._composeJobs = new Map();

    // ADR-001 cross-cutting #2 — when the mediasoup router closes (worker
    // crash, intentional shutdown), all in-flight DirectTransports get
    // torn down at the C++ layer but Node-side legSessions stay live,
    // their consumers fire 'producerclose' or just go silent, and ffmpeg
    // times out waiting for RTP that will never arrive. Surface the
    // routerClosed signal here so each active recording can finalize
    // cleanly (SIGTERM → flush → upload tail) rather than dying on
    // ffmpeg's max-delay timer.
    //
    // With rooms spread over several mediasoup workers, each recording is
    // stamped with the id of the router its consumers live on and only
    // that router's close finalizes it. A session with no stamp (legacy /
    // test fixtures) belongs to the primary router, as before.
    this._watchedRouters = new WeakSet();
    this._watchRouterClose(this.router, { primary: true });
  }

  _watchRouterClose(router, { primary = false } = {}) {
    if (!router || !router.observer || typeof router.observer.on !== 'function') return;
    if (this._watchedRouters.has(router)) return;
    this._watchedRouters.add(router);
    const routerId = router.id;
    router.observer.once('close', () => {
      const arns = [];
      for (const [arn, s] of this.activeRecordings) {
        const owner = s && s.routerId;
        if (owner ? owner === routerId : primary) arns.push(arn);
      }
      log.warn({ routerId, activeRecordings: this.activeRecordings.size, finalizing: arns.length }, 'mediasoup router closed — finalizing its active recordings');
      for (const arn of arns) {
        // Fire-and-forget — stopRecording is async but we want them
        // all kicked off in parallel. Each handles its own errors.
        this.stopRecording(arn).catch((err) => {
          log.error({ arn, err: err && err.message }, 'stopRecording during routerClosed cascade failed');
        });
      }
    });
  }

  /** Stamp a session with the router its consumers live on. */
  _bindSessionRouter(arn, session) {
    const router = this._routerFor(arn);
    if (!router || !session) return;
    session.routerId = router.id;
    this._watchRouterClose(router, { primary: router === this.router });
  }

  /**
   * The router a channel's media lives on. With rooms spread across
   * mediasoup workers (WorkerPool room placement) a producer exists only
   * on its room's router, so a plain/direct transport that consumes it
   * must be created there. Falls back to the static router when no
   * resolver is wired (tests, single-router setups).
   */
  _routerFor(arn) {
    if (typeof this._routerResolver === 'function') {
      try {
        const r = this._routerResolver(arn);
        if (r) return r;
      } catch (_) { /* fall through to the static router */ }
    }
    return this.router;
  }

  // compose-grid: try to grab a semaphore slot. Returns true on success.
  // Caller MUST call _composeSemaphoreRelease() on the same pod.
  _composeSemaphoreAcquire() {
    if (this._composeSemaphore.inUse >= this._composeSemaphore.capacity) return false;
    this._composeSemaphore.inUse += 1;
    try {
      const m = require('../observability/metrics');
      m.setComposeQueueDepth(this._composeSemaphore.inUse);
      m.setComposeActive(this._composeSemaphore.inUse);
    } catch (_) {}
    return true;
  }
  _composeSemaphoreRelease() {
    if (this._composeSemaphore.inUse > 0) this._composeSemaphore.inUse -= 1;
    try {
      const m = require('../observability/metrics');
      m.setComposeQueueDepth(this._composeSemaphore.inUse);
      m.setComposeActive(this._composeSemaphore.inUse);
    } catch (_) {}
  }
  composeSemaphoreDepth() {
    return { inUse: this._composeSemaphore.inUse, capacity: this._composeSemaphore.capacity };
  }

  /**
   * Mark a channel as "we want recording for this" without waiting for DTLS.
   * Called by the WHIP handler at producer-add time. Tick loop attempts
   * startRecording until success. Idempotent. Same pattern as K11
   * (HlsMuxer.requestChannel).
   */
  requestChannel(arn) {
    if (!arn) return;
    this._wantedChannels.add(arn);
  }

  channelDir(arn) {
    return path.join(this.outputDir, arnSafe(arn));
  }

  /**
   * Attach the interval-thumbnail recorder and start its tick. Each
   * finalize then stores its summary on the record as `intervalThumbnails`.
   */
  attachThumbnailRecorder(recorder) {
    this.thumbnailRecorder = recorder || null;
    if (this.thumbnailRecorder) {
      if (typeof this.thumbnailRecorder.bind === 'function') this.thumbnailRecorder.bind(this);
      if (typeof this.thumbnailRecorder.start === 'function') this.thumbnailRecorder.start();
    }
  }

  isRunning(arn) {
    const s = this.activeRecordings.get(arn);
    if (!s) return false;
    // R3 — multi-leg session is "running" iff at least one leg ffmpeg is
    // still alive. A session can transiently have zero live legs if every
    // peer disconnected at once before stopRecording fires — finalize will
    // tear it down on the next tick.
    if (Array.isArray(s.legSessions) && s.legSessions.length > 0) {
      return s.legSessions.some((leg) => leg.proc && !leg.proc.killed && leg.proc.exitCode == null);
    }
    // A single-file ffmpeg whose producers all went away is still alive
    // (blocked on its RTP read) but records nothing: not running.
    return !!(s && s.ffmpegProc && !s.ffmpegProc.killed) && !singleFileInputGone(this, arn, s);
  }

  /**
   * Number of recordings still mid-flight on this node. Used by the
   * graceful-drain hook on SIGTERM: we wait for this to drop to 0
   * (or DRAIN_TIMEOUT_MS to elapse) before letting the process exit,
   * so ffmpeg has a chance to flush the trailing MP4 fragment.
   */
  activeCount() {
    // A recording held open for the reconnect window has no media in flight;
    // drain must not wait the window out. stopAll (shutdown) finalizes it.
    let n = 0;
    for (const s of this.activeRecordings.values()) {
      if (!(s && s._reconnectHoldSince != null)) n += 1;
    }
    return n;
  }

  /**
   * Snapshot of all spawned ffmpeg children that are still running. Used by
   * the /api/health probe (TD-17) to surface a deadlocked ffmpeg as a 503
   * before the next ARN-scoped operation hangs against it.
   *
   * Returns an array of { arn, pid, killed, exitCode, age_ms }. A child
   * with .killed=true OR a non-null .exitCode is considered "stopped" and
   * is excluded; only "should be running" children appear.
   */
  ffmpegSnapshot() {
    const out = [];
    const now = Date.now();
    for (const [arn, s] of this.activeRecordings.entries()) {
      const startedAtMs = s && s.startedAt
        ? (s.startedAt instanceof Date ? s.startedAt.getTime() : new Date(s.startedAt).getTime())
        : null;
      // R3 — multi-leg: enumerate each leg's ffmpeg proc so the health probe
      // surfaces one stuck leg even if siblings are healthy.
      if (Array.isArray(s.legSessions) && s.legSessions.length > 0) {
        for (const leg of s.legSessions) {
          const p = leg.proc;
          if (!p) continue;
          if (p.killed) continue;
          if (p.exitCode != null) continue;
          out.push({
            arn,
            legId: leg.leg.legId,
            participantId: leg.leg.participantId,
            pid: p.pid,
            killed: !!p.killed,
            exitCode: p.exitCode,
            age_ms: startedAtMs != null ? now - startedAtMs : null,
          });
        }
        continue;
      }
      const p = s && s.ffmpegProc;
      if (!p) continue;
      if (p.killed) continue;
      if (p.exitCode != null) continue;
      out.push({
        arn,
        pid: p.pid,
        killed: !!p.killed,
        exitCode: p.exitCode,
        age_ms: startedAtMs != null ? now - startedAtMs : null,
      });
    }
    return out;
  }

  _emitStateChange(arn, payload) {
    if (!this.streamEventsHub) return;
    try {
      this.streamEventsHub.emit(arn, 'recording.state.changed', payload);
    } catch (err) {
      log.warn({ arn, err: err && err.message }, 'recording.state.changed emit failed');
    }
  }

  /**
   * Emit a recording-lifecycle event on streamEventsHub. Used for the
   * post-finalize compose state machine — frontends subscribe via
   * /api/recordings/events SSE and update card badges in real-time
   * without polling. `type` is a short verb like 'compose.queued' /
   * 'compose.started' / 'compose.progress' / 'compose.completed' /
   * 'compose.failed' — namespaced under recording.* on the wire.
   */
  _emitRecordingEvent(arn, type, payload) {
    if (!this.streamEventsHub) return;
    try {
      this.streamEventsHub.emit(arn, `recording.${type}`, payload || {});
    } catch (err) {
      log.warn({ arn, type, err: err && err.message }, 'recording lifecycle emit failed');
    }
  }

  _backendFor(cfg) {
    return createBackend({
      destination: cfg.destination || 'local',
      outputDir: this.outputDir,
      s3: cfg.s3,
      gcs: cfg.gcs,
      azure: cfg.azure
    });
  }

  // Idempotent: if already recording, returns the existing session info.
  // Returns null if recording is not enabled for the channel.
  async startRecording(arn) {
    // Phase 5: distributed lock to prevent concurrent recording start/stop
    // across pods. Use tryAcquire (non-blocking) so concurrent requests fail
    // fast with 409 instead of queuing.
    let lockHandle = null;
    const useLock = this.coordination && this.coordination.lock && this.coordination.lock.isAvailable();

    if (useLock) {
      try {
        lockHandle = await this.coordination.lock.tryAcquire(`recording:${arn}`, { ttlMs: 10000 });
        // Our finalize's lease must still be live: once it lapses, a null
        // tryAcquire means someone else holds the lock.
        const finalizing = this._finalizeLocks.get(arn);
        const fencedByOurFinalize = !!finalizing
          && (typeof finalizing.isLive !== 'function' || finalizing.isLive());
        if (!lockHandle && !fencedByOurFinalize) {
          const err = new Error('recording start already in progress');
          err.code = 'CONFLICT';
          throw err;
        }
        if (!lockHandle) {
          // Held by a finalize of the previous recording on this pod — the
          // channel is fenced to this pod; start under that fence.
          log.info({ arn }, 'recording start while the previous recording finalizes — under its lock');
        }
      } catch (err) {
        if (err.code === 'CONFLICT') throw err;
        // The lock backend is configured but unreachable (Redis down):
        // starting without the fence could let two pods record the same
        // channel. Refuse; the tick keeps the channel wanted and retries.
        // (stopRecording, by contrast, proceeds — drain must stop
        // recordings while Redis is down.)
        if (err.code === 'LOCK_UNAVAILABLE') {
          log.warn({ arn, err: err.message }, 'recording start deferred — coordination lock unavailable');
          throw err;
        }
        // Any other lock error (no lock backend wired) — proceed without lock
        log.warn({ arn, err: err.message }, 'lock unavailable, proceeding without fence');
      }
    }

    try {
      if (this.isRunning(arn)) return this.activeRecordings.get(arn);
      if (this.pending.has(arn)) return this.pending.get(arn);

      // A recording held open for the reconnect window: a publisher is back,
      // and the session's producer lifecycle gives them new legs in this
      // same recording. Not a dead session — do not finalize it.
      const held = this.activeRecordings.get(arn);
      if (held && !held._stopping && held._reconnectHoldSince != null) {
        log.info({ arn, recordingId: held.recordingId }, 'recording start during the reconnect window — resuming the held recording');
        return held;
      }

      // A session whose every leg ffmpeg has exited is no longer "running"
      // but is still in activeRecordings until something stops it (the tick
      // only stops channels with zero producers; a publisher whose RTP
      // stalled keeps its producer). Starting over it replaced the map entry
      // and orphaned the old legs' DirectTransports and bridges for the life
      // of the process — seen live as 6 `direct-recording` transports from
      // two 2026-09-25 recordings on an idle SFU, each channel with a second
      // session started 30 s after the first went quiet. Finalize the dead
      // session first. With the lock already held, stopRecording takes it
      // out of activeRecordings synchronously; the rest of its finalize
      // (leg teardown, compose, manifest) runs on without delaying the new
      // recording.
      //
      // A single-file session whose producers went away (an encoder
      // reconnect superseded them) lands here too, and the new recording
      // continues its broadcast: both records carry its broadcastId.
      const stale = this.activeRecordings.get(arn);
      let continuesFrom = null;
      if (stale && !stale._stopping && singleFileInputGone(this, arn, stale)) {
        if (stale._inputGoneAt == null) stale._inputGoneAt = Date.now();
        stale.broadcastId = stale.broadcastId || stale.recordingId;
        continuesFrom = { recordingId: stale.recordingId, broadcastId: stale.broadcastId };
        log.info({ arn, recordingId: stale.recordingId },
          'single-file recording lost its producers to a reconnect — finalizing it and recording the new ones');
      } else if (stale && !stale._stopping) {
        log.warn({ arn, recordingId: stale.recordingId },
          'recording start over a session with no live legs — finalizing it first');
      }
      if (stale && !stale._stopping) {
        this.stopRecording(arn, { lockHeld: true }).catch((err) => {
          log.error({ arn, recordingId: stale.recordingId, err: err && err.message },
            'finalizing the dead session before restart failed');
        });
      }

      // ADR-001 cross-cutting #3 — per-pod leg cap. Caps the per-pod
      // concurrent recording count so a thundering-herd start (e.g.
      // 50 hangouts simultaneously) can't exhaust mediasoup transports,
      // disk, or ffmpeg processes. Set LVS_MAX_RECORDING_LEGS in prod
      // overlays based on pod CPU/RAM allocation. 0 / unset = no cap.
      const legCap = parseInt(process.env.LVS_MAX_RECORDING_LEGS, 10);
      if (Number.isFinite(legCap) && legCap > 0 && this.activeRecordings.size >= legCap) {
        const err = new Error(`recording leg cap reached: ${this.activeRecordings.size}/${legCap}`);
        err.code = 'RECORDING_CAP_EXCEEDED';
        log.warn({ arn, active: this.activeRecordings.size, cap: legCap }, 'recording refused — per-pod leg cap');
        throw err;
      }

      const promise = (async () => {
      const ch = await this.channelStore.get(arn);
      if (!ch) return null;
      const cfg = ch.recordingConfiguration || {};
      if (!cfg.enabled) {
        // W5 — every prior "empty recording mystery" started here: the bail
        // returned null with ZERO log line, so operators had no way to tell
        // whether the channel-store fetch missed the record or whether
        // recording was simply disabled. Warn level because reaching this
        // path after a requestChannel() / explicit start is a misconfiguration.
        log.warn({
          arn,
          channelHasConfig: !!ch.recordingConfiguration,
          destination: cfg.destination !== undefined ? cfg.destination : 'unset',
          enabled: !!cfg.enabled,
        }, 'recording start skipped — config disabled or missing');
        return null;
      }

      // R3 — per-peer multi-leg recording. Wave 3: resolveRecordingProfile
      // expands the channel's recordingProfile (or legacy composePerPeer
      // flag) into a materialized config. `resolved.composePerPeer` is the
      // source of truth — direct flag reads were removed.
      // Wait for the call to actually BE a call.
      //
      // Recording starts on producer-create — the instant the FIRST person
      // publishes. For a broadcast that is exactly right: one publisher is the
      // whole event. For a 1:1 call it means recording begins while the callee
      // is still ringing, so every DM recording opened with the caller sitting
      // in dead air (and, on one machine, the ringback tone bleeding back in
      // through the mic).
      //
      // LVS cannot tell a call from a broadcast, so the caller says: channels
      // created for a conversation set `startWhenParticipants: 2`. Default 1 —
      // unset behaves exactly as before, which is what every stream wants.
      //
      // Retryable on purpose: the K14 tick re-drives wanted channels, so the
      // recording starts the moment the second person publishes rather than
      // being abandoned.
      const wantParticipants = Number(cfg.startWhenParticipants) || 1;
      if (wantParticipants > 1) {
        const present = countPublishingParticipants(this, arn);
        if (present < wantParticipants) {
          log.info({ arn, present, wantParticipants }, 'recording start deferred — AWAITING_PARTICIPANTS');
          const err = new Error(`awaiting participants: ${present}/${wantParticipants}`);
          err.code = 'AWAITING_PARTICIPANTS';
          throw err;
        }
      }

      const resolvedProfile = resolveRecordingProfile(cfg);
      if (resolvedProfile.composePerPeer) {
        return await this._startPerPeerRecording(arn, ch, cfg);
      }

      const producers = findProducersForChannel(this, arn);
      if (!producers.video && !producers.audio) {
        // W5 — include room snapshot so the operator can tell whether DTLS
        // hasn't finished yet (room has participants but no producers) vs
        // the publisher silently dropped off (no participants at all).
        let roomParticipantCount = 0;
        const kinds = new Set();
        const room = this.roomManager && this.roomManager.getRoom(arn);
        if (room) {
          roomParticipantCount = room.participants.size;
          for (const part of room.participants.values()) {
            for (const p of part.producers.values()) kinds.add(p.kind);
          }
        }
        log.warn({
          arn, roomParticipantCount, producerKinds: [...kinds],
        }, 'recording start — NO_PRODUCERS');
        const err = new Error('no producers in channel');
        err.code = 'NO_PRODUCERS';
        throw err;
      }

      // Disk-space pre-check. Probe the recording parent dir (which exists,
      // unlike the per-channel dir we're about to create). Skip the check
      // silently if the platform doesn't support statfs — better to attempt
      // recording than to fail open in dev on macOS/Windows-WSL etc.
      const freeBytes = _bytesFreeAt(this.outputDir);
      if (freeBytes != null && freeBytes < RECORDING_MIN_FREE_BYTES) {
        const err = new Error(
          `insufficient disk space: ${freeBytes}B free, need ${RECORDING_MIN_FREE_BYTES}B`
        );
        err.code = 'INSUFFICIENT_DISK';
        log.error({ arn, freeBytes, minRequired: RECORDING_MIN_FREE_BYTES, outputDir: this.outputDir }, 'recording refused — insufficient disk');
        throw err;
      }

      const dir = this.channelDir(arn);
      fs.mkdirSync(dir, { recursive: true });

      const startedAt = new Date();
      const ts = startedAt.toISOString().replace(/[:.]/g, '-');
      const recordingId = `${ts}-${crypto.randomBytes(4).toString('hex')}`;
      const segDir = path.join(dir, recordingId);
      fs.mkdirSync(segDir, { recursive: true });

      // Build the storage backend (lazy: per-recording so config changes take effect).
      let backend;
      try { backend = this._backendFor(cfg); }
      catch (err) {
        log.error({ arn, err: err.message }, 'backend init failed');
        throw err;
      }

      const transports = [];
      const consumers = [];
      // 2026-06-02 silent-crash fix: hold UDP-port reservations open until
      // we're about to spawn ffmpeg, then release them inline with spawn.
      // The previous probe-and-immediately-release pattern raced with
      // concurrent recording starts + taps + mediasoup ephemeral allocation.
      const portReservations = [];
      let videoConsumer = null, videoPort = null;
      let audioConsumer = null, audioPort = null;

      try {
        // K15: create consumers PAUSED first. This lets us spawn ffmpeg
        // and wait for its UDP socket to bind BEFORE RTP starts flowing
        // — otherwise the first ~hundreds-of-ms of RTP (including any
        // initial keyframe) is sent to a dead port and dropped, leaving
        // ffmpeg with only un-decodable P-frames → 0-byte MP4.
        if (producers.video) {
          const t = await this._routerFor(arn).createPlainTransport({
            listenInfo: { protocol: 'udp', ip: '127.0.0.1', announcedAddress: '127.0.0.1' },
            rtcpMux: true,
            comedia: false
          });
          const reservation = await reserveFreeUdpPort();
          videoPort = reservation.port;
          portReservations.push(reservation);
          await t.connect({ ip: '127.0.0.1', port: videoPort });
          const c = await t.consume({
            producerId: producers.video,
            rtpCapabilities: this._routerFor(arn).rtpCapabilities,
            paused: true  // K15: don't start RTP until ffmpeg is listening
          });
          this.transportManager.transports.set(t.id, {
            transport: t, type: 'plain-recording', createdAt: new Date(), roomId: arn
          });
          transports.push(t);
          consumers.push(c);
          videoConsumer = c;
        }
        if (producers.audio) {
          const t = await this._routerFor(arn).createPlainTransport({
            listenInfo: { protocol: 'udp', ip: '127.0.0.1', announcedAddress: '127.0.0.1' },
            rtcpMux: true,
            comedia: false
          });
          const reservation = await reserveFreeUdpPort();
          audioPort = reservation.port;
          portReservations.push(reservation);
          await t.connect({ ip: '127.0.0.1', port: audioPort });
          const c = await t.consume({
            producerId: producers.audio,
            rtpCapabilities: this._routerFor(arn).rtpCapabilities,
            paused: true  // K15: see video consumer
          });
          this.transportManager.transports.set(t.id, {
            transport: t, type: 'plain-recording', createdAt: new Date(), roomId: arn
          });
          transports.push(t);
          consumers.push(c);
          audioConsumer = c;
        }

        const sdp = buildSdp({ videoConsumer, videoPort, audioConsumer, audioPort });
        const sdpPath = path.join(segDir, 'input.sdp');
        fs.writeFileSync(sdpPath, sdp);

        // Single-file MP4. Transcode to H.264/AAC for universal compatibility.
        // K15 (2026-05-13): `+delay_moov` defers writing the moov atom
        // until ffmpeg exits — requires a clean SIGINT shutdown to flush.
        // When recording's ffmpeg exited with code 255 (the common case in
        // soak runs), the moov was lost and the MP4 was 0-byte-data. Switch
        // to fragmented MP4 (`+frag_keyframe+empty_moov+default_base_moof`):
        // each keyframe starts a new fragment with its own moof header, so
        // partial recordings remain playable even on abnormal termination.
        const outFile = path.join(segDir, 'recording_00000.mp4');
        const ffmpegArgs = [
          // 2026-06-02 silent-crash fix: bump from default (info — buried
          // in a `log.debug` call) to `warning`. ffmpeg emits "bind failed"
          // / "Connection refused" / "Conversion failed!" at warn+, and
          // these are EXACTLY the lines we need visible when diagnosing a
          // silent empty recording. info-level adds the per-frame chatter
          // we don't want.
          '-loglevel', 'warning',
          '-protocol_whitelist', 'file,udp,rtp',
          // UDP-input buffer tuning. Without these ffmpeg uses tiny
          // defaults (~64KB recv buffer, ~200ms max_delay) and starts
          // dropping packets the moment the publisher's encoder bursts
          // above the consume rate — observed as "max delay reached.
          // need to consume packet" + "RTP: missed N packets" climbing
          // into the tens of thousands by end of call, then ffmpeg
          // exits with "Error during demuxing: Operation timed out".
          //   buffer_size       OS UDP recv-buffer (rmem) hint
          //   max_delay         tolerated demux gap before packet drop
          //   reorder_queue_size  RTP jitter / reorder absorption
          //   fflags +genpts    fill missing PTS when packets arrive late
          '-buffer_size', '8388608',          // 8 MB
          '-max_delay', '5000000',            // 5 s
          '-reorder_queue_size', '1000',
          '-fflags', '+genpts',
          // 2026-08-22 — analyze window. VP8 in an SDP carries no frame
          // size, so ffmpeg must DECODE a keyframe to learn dimensions.
          // Its RTP-input defaults (analyzeduration 0) give up long
          // before the first I-frame lands, and it then exits with
          // "Could not find codec parameters for stream 0 (Video: vp8,
          // yuv420p): unspecified size" — the silent empty-recording
          // class: session completes, manifest written, file is 28
          // bytes. 10s covers the keyframe retry ladder above.
          '-analyzeduration', '10000000',     // 10 s
          '-probesize', '10000000',           // 10 MB
          '-i', sdpPath,
          '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23',
          '-c:a', 'aac',
          '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
          '-f', 'mp4',
          outFile
        ];
        // 2026-06-02 silent-crash fix: release the UDP-port reservations
        // RIGHT BEFORE spawn so the window for a concurrent grabber is the
        // ~ms between socket.close() and ffmpeg's child-process UDP bind,
        // not the full setup duration (transport create + consume + SDP
        // write, which is tens of ms even on idle).
        for (const r of portReservations) r.release();
        portReservations.length = 0;

        // 2026-06-02 silent-crash fix: tee stderr to disk so future
        // failures are debuggable AFTER the recording dir is the only
        // artifact left. Without this the only signal on a silent crash is
        // an in-memory stderrBuf that vanishes with the process. The file
        // is small (ffmpeg warning-level only ~kb) and lives next to the
        // mp4 — easy to retrieve via the same /recordings/:id route.
        const stderrLogPath = path.join(segDir, 'ffmpeg.stderr.log');
        let stderrFh;
        try { stderrFh = fs.openSync(stderrLogPath, 'w'); } catch (_) { stderrFh = null; }

        const ffmpegProc = spawn('ffmpeg', ffmpegArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
        // A missing or non-executable ffmpeg emits 'error' (and never
        // 'exit') on the next tick; unhandled, it reaches uncaughtException
        // and takes the SFU down. The session is in activeRecordings by
        // then (no await between here and the set below), so finalize it —
        // with no media it is pruned and a state change is emitted.
        ffmpegProc.on('error', (err) => {
          log.error({ arn, recordingId, err: err.message, code: err.code }, 'recording ffmpeg failed to start');
          if (stderrFh != null) { try { fs.closeSync(stderrFh); } catch (_) {} stderrFh = null; }
          try { metrics.recordFfmpegExit(-1, null); } catch (_) {}
          const live = this.activeRecordings.get(arn);
          if (live && live.ffmpegProc === ffmpegProc && !live._stopping) {
            this.stopRecording(arn).catch((e) => log.error({ arn, err: e.message }, 'cleanup after ffmpeg spawn failure failed'));
          }
        });
        if (ffmpegProc.stdout) ffmpegProc.stdout.on('error', () => {});
        if (ffmpegProc.stderr) ffmpegProc.stderr.on('error', () => {});
        // W5 — accumulate the last ~5 stderr lines so the exit handler can
        // surface them. ffmpeg's interesting failure messages are always in
        // the tail (codec mismatch, EOF on UDP, "Conversion failed!"), and
        // without this buffer the only signal on a 0-byte recording is the
        // exit code — which is usually 255 regardless of root cause.
        const stderrBuf = [];
        const STDERR_BUF_MAX = 5;
        ffmpegProc.stderr.on('data', d => {
          const s = d.toString();
          if (stderrFh != null) { try { fs.writeSync(stderrFh, s); } catch (_) {} }
          const trimmed = s.trim();
          if (!trimmed) return;
          for (const line of trimmed.split('\n')) {
            if (!line) continue;
            stderrBuf.push(line);
            while (stderrBuf.length > STDERR_BUF_MAX) stderrBuf.shift();
          }
          // 2026-06-02 silent-crash fix: bump from `debug` to `info` so
          // ffmpeg warnings appear in tilt logs by default. ffmpeg with
          // `-loglevel warning` is itself quiet on healthy runs — only
          // bind failures + decoder errors come through.
          log.info({ arn, output: trimmed.split('\n').pop() }, 'ffmpeg output');
        });

        // K15: give ffmpeg ~200ms to bind its UDP sockets, then resume
        // consumers (RTP starts) and request an immediate keyframe so
        // ffmpeg's decoder has an I-frame within ~10ms of starting RTP.
        // Without this ordering, RTP can race ahead of ffmpeg's listen
        // and the first keyframe gets dropped, leaving the decoder
        // stuck waiting for the next one (~5s+ later for VP8 realtime).
        setTimeout(async () => {
          try { if (videoConsumer) await videoConsumer.resume(); } catch (_) {}
          try { if (audioConsumer) await audioConsumer.resume(); } catch (_) {}
          try { if (videoConsumer) videoConsumer.requestKeyFrame(); } catch (_) {}
        }, 200);
        // Belt-and-suspenders: repeat the keyframe request a few times
        // in case the first one was sent before RTCP was up.
        if (videoConsumer) {
          setTimeout(() => { try { videoConsumer.requestKeyFrame(); } catch (_) {} }, 700);
          setTimeout(() => { try { videoConsumer.requestKeyFrame(); } catch (_) {} }, 1500);
        }

        const session = {
          recordingId, segDir, sdpPath, startedAt,
          transports, consumers, ffmpegProc, config: cfg,
          backend,
          segments: [],
          uploadInFlight: new Map(),
          // Producers this ffmpeg reads (singleFileInputGone).
          recordedProducerIds: [producers.video, producers.audio].filter(Boolean),
          _stopping: false
        };
        // One broadcast split by an encoder reconnect: the recording this
        // one continues (superseded just now, or finalized within the
        // reconnect window).
        let continued = continuesFrom;
        const lastEnd = this._lastSingleFileEnd && this._lastSingleFileEnd.get(arn);
        if (!continued && lastEnd) {
          const windowMs = recordingReconnectWindowMs();
          if (windowMs > 0 && startedAt.getTime() - lastEnd.endedAtMs <= windowMs) continued = lastEnd;
        }
        if (this._lastSingleFileEnd) this._lastSingleFileEnd.delete(arn);
        session.broadcastId = continued ? continued.broadcastId : recordingId;
        if (continued) session.previousRecordingId = continued.recordingId;
        // Stamp when the recorded producers went away, so the record ends
        // there and not ~10 s later when the blocked ffmpeg read times out.
        for (const c of consumers) {
          if (!c || typeof c.on !== 'function') continue;
          c.on('producerclose', () => {
            if (session._inputGoneAt == null && singleFileInputGone(this, arn, session)) {
              session._inputGoneAt = Date.now();
            }
          });
        }

        ffmpegProc.on('exit', (code, sig) => {
          // Close the stderr log file handle so the on-disk tee is flushed
          // and the file is readable by /recordings/:id/ffmpeg.stderr.log.
          if (stderrFh != null) { try { fs.closeSync(stderrFh); } catch (_) {} stderrFh = null; }
          // W5 — log enough context to diagnose a bad recording from the
          // exit signal alone. stderrTail is what ffmpeg said right before
          // bailing; segmentsWritten + durationSoFarMs tell us whether ANY
          // output landed (helps distinguish "ffmpeg never wrote a byte" from
          // "ffmpeg crashed near the end after writing 5 segments").
          const durationSoFarMs = startedAt ? Date.now() - startedAt.getTime() : null;
          // 2026-06-02 silent-crash fix: check the actual output file size
          // on disk so we catch "ffmpeg exited 0 but wrote 301-byte stub"
          // (the mp4-header-only failure mode where ffmpeg opened the file
          // and wrote the moov, but never got an RTP packet to mux).
          let outBytes = null;
          try { outBytes = fs.statSync(outFile).size; } catch (_) {}
          const wroteOutput = (outBytes != null && outBytes > 1024);
          const exitInfo = {
            arn, exitCode: code, signal: sig,
            segmentsWritten: session.segments.length,
            durationSoFarMs,
            outBytes,
            stderrTail: stderrBuf.slice(),
            stderrLogPath,
          };
          // 2026-06-02 silent-crash fix: classify the THREE failure modes
          // operators care about separately, and log each LOUDLY:
          //   1. Real crash (nonzero non-255 code) — existing warn.
          //   2. Silent empty exit (clean code, output <= 1KB) — NEW error.
          //      This is the load-bearing failure mode that produced 85%
          //      empty .mp4s. Drives a new metric (incRecordingSilentEmpty)
          //      so the alert rule can fire even though exit code is 0.
          //   3. Clean exit with output — existing info.
          if (code != null && code !== 0 && code !== 255) {
            log.warn(exitInfo, 'ffmpeg exited with nonzero code');
          } else if (!wroteOutput && !session._stopping) {
            log.error(exitInfo, 'ffmpeg exited cleanly but wrote no media (silent empty recording)');
            try { clusterMetrics.incRecordingSilentEmpty(); } catch (_) {}
          } else if (!wroteOutput && session._stopping && durationSoFarMs != null && durationSoFarMs > 5000) {
            // stopRecording called after >5s with nothing written — same
            // failure mode, just torn down by the supervisor instead of
            // self-exit. Worth the same alert.
            log.error(exitInfo, 'ffmpeg torn down with no media after >5s (silent empty recording)');
            try { clusterMetrics.incRecordingSilentEmpty(); } catch (_) {}
          } else {
            log.info(exitInfo, 'ffmpeg exited');
          }
          // P2 — classify exit: normal (0/255), signal (SIGTERM after stop),
          // crash (anything else). 'crash' drives the alert rule.
          try { metrics.recordFfmpegExit(code, sig); } catch (_) {}
          if (!session._stopping) {
            this.stopRecording(arn).catch(e => log.error({ arn, err: e.message }, 'cleanup failed'));
          }
        });

        this._bindSessionRouter(arn, session);
        this.activeRecordings.set(arn, session);
        // Wave 8 Stream 8.7 — crash recovery: register the lease AFTER the
        // session is committed to activeRecordings so there is no window where
        // ffmpeg is alive but no lease exists. The heartbeat ticker started in
        // the constructor will refresh TTLs every 10s for all active sessions.
        if (this.sessionRegistry && process.env.RECORDING_CRASH_RECOVERY_ENABLED === 'true') {
          this.sessionRegistry.register(recordingId, { arn, recordingId, startedAt }).catch(() => {});
        }
        // P2 — count + gauge. Started fires once per session here; gauge
        // is updated from activeRecordings.size on every start/stop.
        try {
          metrics.recordRecordingStarted(cfg.destination || 'local');
          metrics.setActiveRecordings(this.activeRecordings.size);
        } catch (_) {}
        log.info({ arn, recordingId, segDir, destination: cfg.destination || 'local' }, 'recording started');

        if (this.webhookDispatcher) {
          this.webhookDispatcher.emit(arn, 'recording.started', {
            recordingId, startedAt: startedAt.toISOString(), destination: cfg.destination || 'local'
          }).catch(() => {});
        }

        this._emitStateChange(arn, {
          isRecording: true,
          recordingId,
          startedAt: startedAt.toISOString(),
        });

        return session;
      } catch (err) {
        for (const c of consumers) { try { c.close(); } catch (_) {} }
        for (const t of transports) {
          try { this.transportManager.transports.delete(t.id); } catch (_) {}
          try { t.close(); } catch (_) {}
        }
        // Release any still-held UDP reservations so we don't leak ports
        // on a setup failure.
        for (const r of portReservations) { try { r.release(); } catch (_) {} }
        throw err;
      }
      })().finally(() => {
        this.pending.delete(arn);
      });

      this.pending.set(arn, promise);
      return await promise;
    } finally {
      // Release lock after recording is started (or failed to start)
      if (lockHandle && useLock) {
        try {
          await this.coordination.lock.release(lockHandle);
        } catch (err) {
          log.warn({ arn, err: err.message }, 'lock release failed');
        }
      }
    }
  }

  // Called when fs.watch fires for a file in the segment dir.
  // Strategy: when ffmpeg opens segment N, the previous segment (N-1) is fully
  // written. We track which files have been "seen" and upload the predecessor.
  async _onSegmentEvent(arn, session, filename) {
    if (session.seenFiles.has(filename)) return;
    session.seenFiles.add(filename);
    const m = filename.match(/^recording_(\d+)\.mp4$/);
    if (!m) return;
    const n = parseInt(m[1], 10);
    if (n === 0) return; // wait until 0 is closed (when 1 appears)
    const prev = `recording_${String(n - 1).padStart(5, '0')}.mp4`;
    await this._uploadSegment(arn, session, prev);
  }

  _segmentKey(arn, session, filename) {
    const cfg = session.config || {};
    const prefix = (cfg.s3 && cfg.s3.prefix) ? cfg.s3.prefix.replace(/^\/|\/$/g, '') : arnSafe(arn);
    return `${prefix}/${session.recordingId}/${filename}`;
  }

  async _uploadSegment(arn, session, filename) {
    if (session.uploadInFlight.has(filename)) return session.uploadInFlight.get(filename);
    if (session.segments.find(s => s.file === filename)) return; // already done
    const local = path.join(session.segDir, filename);
    if (!fs.existsSync(local)) return;

    const cfg = session.config || {};
    const key = this._segmentKey(arn, session, filename);

    const p = (async () => {
      try {
        const { url, size } = await session.backend.putFile(key, local, 'video/mp4');
        const entry = { key, url, size, file: filename };
        session.segments.push(entry);
        if (session.failedUploads) session.failedUploads.delete(filename);
        log.info({ arn, filename, url, sizeBytes: size }, 'segment uploaded');
        return entry;
      } catch (err) {
        log.error({ arn, filename, err: err.message }, 'segment upload failed');
        // Block 22: hand off to the durable retry queue (Redis-backed) so a
        // transient S3 5xx / throttling / network blip doesn't silently lose
        // the segment when the pod terminates. `seenFiles` semantics are
        // intentionally preserved — the periodic scanner won't re-enqueue
        // and the retry service is the sole owner of recovery from here.
        // session.failedUploads (filename -> { key, queued }) tells finalize
        // that local media exists which storage does not have yet, so the
        // recording is persisted as upload-pending instead of pruned.
        if (!session.failedUploads) session.failedUploads = new Map();
        const prior = session.failedUploads.get(filename);
        let queued = !!(prior && prior.queued);
        if (!queued) {
          queued = await this._enqueueUploadRetry({
            arn,
            recordingId: session.recordingId,
            storage: buildStorageSnapshot(cfg.destination || 'local', cfg, this.outputDir),
            kind: 'segment',
            localPath: local,
            key,
            file: filename,
            contentType: 'video/mp4',
          });
        }
        session.failedUploads.set(filename, { key, queued });
        throw err;
      } finally {
        session.uploadInFlight.delete(filename);
      }
    })();
    session.uploadInFlight.set(filename, p);
    return p;
  }

  /**
   * Hand a failed upload to the durable retry queue. `kind` is one of
   * UPLOAD_KINDS and decides which part of the persisted record a successful
   * retry fills in (_onRetriedSegmentUploaded). `storage` is the recording's
   * credential-free storage snapshot. Returns true when the entry is queued;
   * false when there is no queue or the enqueue failed (the caller records
   * the key as failed and keeps the local file).
   */
  async _enqueueUploadRetry({ arn, recordingId, storage, kind, localPath, key, file, legId, contentType }) {
    if (!this.uploadRetry) return false;
    try {
      const ok = await this.uploadRetry.enqueue({
        arn,
        recordingId,
        localPath,
        s3Bucket: (storage && storage.s3 && storage.s3.bucket) || null,
        s3Key: key,
        owner: UPLOAD_RETRY_OWNER,
        file: file || path.basename(localPath),
        storage,
        kind,
        ...(legId ? { legId } : {}),
        contentType: contentType || 'video/mp4',
      });
      return ok !== false;
    } catch (e) {
      log.error({ arn, recordingId, kind, key, err: e.message }, 'retry enqueue failed');
      return false;
    }
  }

  // `lockHeld`: the caller (startRecording finalizing a dead session) already
  // holds `recording:<arn>`; taking it again would fail with CONFLICT.
  async stopRecording(arn, { lockHeld = false } = {}) {
    // hub#1255 — finalize SLI. Wall-clock start; per-stage timers
    // accumulate below so the final `recording stopped` log carries
    // {composeMs, uploadMs, manifestMs, totalMs} and the
    // sfu_recording_finalize_seconds histogram observes from here.
    const finalizeStartedAt = Date.now();
    let stageComposeMs = 0;
    let stageUploadMs = 0;
    let stageManifestMs = 0;
    let finalizeDestination = 'local';
    const _emitStage = (stage, durationMs, outcome) => {
      try {
        log.info({
          arn,
          msg: 'recording.finalize.stage',
          stage,
          durationMs,
          outcome,
        }, 'recording.finalize.stage');
      } catch (_) {}
    };

    // Phase 5: distributed lock to prevent concurrent recording start/stop
    let lockHandle = null;
    const useLock = !lockHeld && this.coordination && this.coordination.lock && this.coordination.lock.isAvailable();

    if (useLock) {
      try {
        lockHandle = await this.coordination.lock.tryAcquire(`recording:${arn}`, { ttlMs: 10000 });
        if (!lockHandle) {
          const err = new Error('recording stop already in progress');
          err.code = 'CONFLICT';
          throw err;
        }
        this._finalizeLocks.set(arn, lockHandle);
      } catch (err) {
        if (err.code === 'CONFLICT') throw err;
        log.warn({ arn, err: err.message }, 'lock unavailable, proceeding without fence');
      }
    }

    try {
      const s = this.activeRecordings.get(arn);
      if (!s) return null;
      if (s._stopping) return null;
      // Stop the media clock before waiting for demuxers, uploads, or thumbnails.
      // A blocked ffmpeg read can take ten seconds to exit after SIGINT; counting
      // that drain as content falsely marks a healthy composition as truncated.
      // A recording held open for the reconnect window captured nothing after
      // its last producer left: it ends there, not when the window lapsed
      // (or drain stopped it).
      // Likewise a single-file recording whose producers went away
      // (_inputGoneAt) ends there, not when its blocked ffmpeg times out.
      const captureStoppedAtMs = Math.max(s.startedAt.getTime(),
        s._reconnectHoldSince != null ? s._reconnectHoldSince
          : (s._inputGoneAt != null ? s._inputGoneAt : Date.now()));
      s._stopping = true;
      this.activeRecordings.delete(arn);
      // Interval thumbnails stop here, with the media; the summary lands on
      // the record below. finalize() never rejects.
      const intervalThumbnailsDone = this.thumbnailRecorder
        ? this.thumbnailRecorder.finalize(s).catch(() => null)
        : Promise.resolve(null);
      if (this._lastSingleFileEnd && (!Array.isArray(s.legSessions) || s.legSessions.length === 0)) {
        this._lastSingleFileEnd.set(arn, {
          recordingId: s.recordingId,
          broadcastId: s.broadcastId || s.recordingId,
          endedAtMs: captureStoppedAtMs,
        });
      }
      // Wave 8 Stream 8.7 — crash recovery: unregister the lease on clean
      // finalize so the sweeper never sees this session as orphaned. Done
      // immediately after deletion from activeRecordings (before any async work)
      // so the unregister fires even if the rest of finalize throws.
      if (this.sessionRegistry && s.recordingId && process.env.RECORDING_CRASH_RECOVERY_ENABLED === 'true') {
        this.sessionRegistry.unregister(s.recordingId).catch(() => {});
      }
      // P2 — refresh active-recordings gauge after deletion.
      try { metrics.setActiveRecordings(this.activeRecordings.size); } catch (_) {}

      // hub#1255 — capture destination early so the finalize histogram in
      // the catch path can still label correctly if we throw mid-finalize.
      finalizeDestination = (s.config && s.config.destination) || 'local';

      // hub#1255 — stage 1 "upload": SIGTERM → ffmpeg flush → drain
      // in-flight uploads → final segment-loop catch-up → thumbnail.
      // (Thumbnail is small and the per-segment count dominates; folding
      // them into one stage keeps the dashboard panel uncluttered.)
      const stageUploadStart = Date.now();

    // SIGTERM → ffmpeg flushes the final segment.
    // hub#1075: the previous 3s blind timeout was racing the post-exit
    // upload pass — on a slow disk / under load, SIGTERM-to-flush can
    // exceed 3s, in which case the for-each upload below picks up a
    // not-yet-fully-written final segment (partial bytes, manifest then
    // references a truncated file → intermittent black/stalled
    // playback). Now: wait for actual `exit`, with a SIGKILL escalation
    // at 10s and a hard ceiling at 15s. The mock ffmpeg in the tests
    // exits in 10ms so neither timer ever fires in unit tests.
    // hub#1275 — record whether the 15s SIGKILL-resistant abandon ever
    // fires. When it does, the final fragment is presumed truncated even
    // before we run the integrity probe; we'll downgrade the recording's
    // integrity to `degraded` (minimum) and bump the abandon counter.
    s._finalizeHardCeilingHit = false;
    // R3 — multi-leg shutdown. SIGINT each leg ffmpeg in parallel; ffmpeg
    // responds to SIGINT by writing the trailing moov + clean exit (we
    // already use fragmented MP4 so partials remain playable, but a clean
    // close still avoids the integrity probe flagging the file as
    // truncated). Wait up to 5s per leg, escalate to SIGKILL, then mark
    // the leg as `repair: pending` so RecordingRepair can mux-fix it.
    if (Array.isArray(s.legSessions) && s.legSessions.length > 0) {
      // Unsubscribe from producer lifecycle FIRST so we don't try to spawn
      // a new leg after we've started tearing the session down.
      if (typeof s._unwireProducerLifecycle === 'function') {
        try { s._unwireProducerLifecycle(); } catch (_) {}
      }
      // v3.2 — and the startup-cohort first-RTP reaper, for the same
      // reason: nothing may mutate legSessions once teardown has begun.
      if (typeof s._cancelStaticFirstRtpReaper === 'function') {
        try { s._cancelStaticFirstRtpReaper(); } catch (_) {}
      }
      await Promise.all(s.legSessions.map((leg) => new Promise((resolve) => {
        const proc = leg.proc;
        // Only skip the wait when the process has actually EXITED
        // (exitCode/signalCode set). `proc.killed` merely means a signal
        // was SENT — the producer-close path (_wireProducerLifecycle
        // onRemoved) SIGINTs legs fire-and-forget, so at hang-up time
        // every leg has killed=true while its ffmpeg is still flushing
        // the trailing moov. Treating killed as exited let finalize +
        // auto-compose run ~100ms later against 28-byte stubs → probe
        // fail → "not enough viable inputs to compose" → composeStatus
        // stuck 'queued'/'failed' and no composed.mp4 (2026-08-24).
        if (!proc || proc.exitCode != null || proc.signalCode != null) { resolve(); return; }
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        proc.once('exit', finish);
        // Send SIGINT only if one hasn't been sent yet: ffmpeg treats a
        // SECOND SIGINT as "immediate exit" and abandons the trailing
        // moov ("Error closing file: Immediate exit requested"), leaving
        // a 28-byte stub. Legs closed by the producer-close path arrive
        // here with killed=true and just need their exit awaited.
        if (!proc.killed) {
          try { proc.kill('SIGINT'); } catch (_) {}
        }
        // ffmpeg does NOT act on SIGINT while blocked in a demux read:
        // measured 2026-08-24, SIGINT at t=2s → exit at t=12.2s (the
        // read only returns at the ~10s input/analyze timeout, THEN the
        // signal flag is honored and the moov flushes). At hang-up the
        // RTP stops at the same instant we SIGINT, so the leg is always
        // in that blocked state. A 5s SIGKILL escalation therefore
        // destroyed every recording made through the producer-close
        // path (28-byte stubs — nothing flushes before the second
        // encoder keyframe). 15s comfortably clears ffmpeg's 10s
        // timeout while still bounding a truly hung child.
        const sigkillTimer = setTimeout(() => {
          if (!done) {
            log.warn({ arn, legId: leg.leg.legId }, 'leg SIGINT unresponsive after 15s — escalating to SIGKILL');
            try { proc.kill('SIGKILL'); } catch (_) {}
            leg.repair = 'pending';
          }
        }, 15000);
        const hardCeiling = setTimeout(() => {
          if (!done) {
            log.error({ arn, legId: leg.leg.legId }, 'leg failed to exit within 20s — abandoning');
            s._finalizeHardCeilingHit = true;
            leg.repair = 'pending';
            try { clusterMetrics.incRecordingFinalizeHardCeiling(); } catch (_) {}
          }
          finish();
        }, 20000);
        proc.once('exit', () => {
          clearTimeout(sigkillTimer);
          clearTimeout(hardCeiling);
        });
      })));

      // Tear down per-leg bridges + consumers + transports + v3 timeline
      // stamps. ADR-001 — bridges own the consumer.on('rtp') listeners
      // + the sendSocket; stop() detaches + flushes the reorder buffer
      // tail before close.
      for (const leg of s.legSessions) {
        for (const b of (leg.bridges || [])) {
          try { await b.stop(); } catch (_) {}
        }
        if (leg.sendSocket) {
          try { leg.sendSocket.close(); } catch (_) {}
        }
        for (const c of (leg.consumers || [])) { try { c.close(); } catch (_) {} }
        for (const t of (leg.transports || [])) {
          try { this.transportManager.transports.delete(t.id); } catch (_) {}
          try { t.close(); } catch (_) {}
        }
        // v3 timeline: any leg still without an endedAt (didn't get a
        // producerRemoved before stopRecording) gets the capture-stop boundary
        // with `recording-stopped` as the reason. Without this, presence
        // windows treat the leg as open-ended and overlap with whatever
        // recording.durationMs ends up being.
        if (leg.endedAt == null) {
          leg.endedAt = captureStoppedAtMs;
          leg.endReason = 'recording-stopped';
          if (Array.isArray(s.participantEvents)) {
            s.participantEvents.push({
              tsMs: Math.max(0, leg.endedAt - s.startedAt.getTime()),
              type: 'left',
              legId: leg.leg.legId,
              participantId: leg.leg.participantId || null,
            });
          }
        }
      }
    } else if (s.ffmpegProc && !s.ffmpegProc.killed
               && s.ffmpegProc.exitCode == null && s.ffmpegProc.signalCode == null) {
      // (exitCode/signalCode set: already gone — including a spawn that
      // failed, which never emits 'exit' and would hold this wait 15s.)
      try { s.ffmpegProc.kill('SIGTERM'); } catch (_) {}
      // Same budget as the leg path above, for the same reason: when the
      // producers just closed, ffmpeg is blocked on its RTP read and acts on
      // SIGTERM only when the read times out ~10 s after the last packet
      // (measured: ffmpeg 8.1, SIGTERM 0.8 s after the RTP stopped, exit
      // 8.5 s later). A 10 s SIGKILL raced that and could cut the tail.
      await new Promise(resolve => {
        let done = false;
        const finish = () => { if (!done) { done = true; resolve(); } };
        s.ffmpegProc.once('exit', finish);
        const sigkillTimer = setTimeout(() => {
          if (!done) {
            log.warn({ arn }, 'ffmpeg SIGTERM unresponsive after 15s — escalating to SIGKILL');
            try { s.ffmpegProc.kill('SIGKILL'); } catch (_) {}
          }
        }, 15000);
        const hardCeiling = setTimeout(() => {
          if (!done) {
            log.error({ arn }, 'ffmpeg failed to exit within 20s — abandoning (final segment may be truncated)');
            s._finalizeHardCeilingHit = true;
            try { clusterMetrics.incRecordingFinalizeHardCeiling(); } catch (_) {}
          }
          finish();
        }, 20000);
        s.ffmpegProc.once('exit', () => {
          clearTimeout(sigkillTimer);
          clearTimeout(hardCeiling);
        });
      });
    }

    // Legacy single-proc consumer/transport teardown. Skipped in multi-leg
    // mode because legs are torn down above.
    if (!Array.isArray(s.legSessions) || s.legSessions.length === 0) {
      for (const c of (s.consumers || [])) { try { c.close(); } catch (_) {} }
      for (const t of (s.transports || [])) {
        try { this.transportManager.transports.delete(t.id); } catch (_) {}
        try { t.close(); } catch (_) {}
      }
    }

    // Drain any in-flight uploads, then upload anything we haven't yet.
    try { await Promise.all([...s.uploadInFlight.values()]); } catch (_) {}

    let entries = [];
    try { entries = fs.readdirSync(s.segDir).filter(f => /^recording_\d+\.mp4$/.test(f)).sort(); }
    catch (_) {}
    for (const f of entries) {
      if (s.segments.find(seg => seg.file === f)) continue;
      try { await this._uploadSegment(arn, s, f); }
      catch (err) { log.error({ arn, file: f, err: err.message }, 'final upload failed'); }
    }
    try { await Promise.all([...s.uploadInFlight.values()]); } catch (_) {}

    const endedAt = new Date(captureStoppedAtMs);
    const totalSize = s.segments.reduce((acc, seg) => acc + (seg.size || 0), 0);
    const durationMs = endedAt.getTime() - s.startedAt.getTime();

    // Stamp with the current claim epoch (TD-6 fencing). If coordination
    // isn't wired or Redis is down, leave the field undefined — readers
    // will treat unstamped records as legacy and not increment the
    // duplicate-claim metric.
    let claimEpoch;
    if (this.coordination && typeof this.coordination.currentEpoch === 'function') {
      try { claimEpoch = await this.coordination.currentEpoch(arn); }
      catch (_) {}
    }

    const destination = (s.config && s.config.destination) || 'local';
    const record = {
      recordingId: s.recordingId,
      // Self-describing: arnSafe() is lossy (every non-[A-Za-z0-9._-] char
      // becomes '_'), so a record found by walking the outputDir could not
      // recover its own channel ARN. Any offline repair pass (the compose
      // reaper, the backfill script) needs it to update the Redis list and
      // to emit events against the right channel.
      arn,
      startedAt: s.startedAt.toISOString(),
      endedAt: endedAt.toISOString(),
      durationMs,
      destination,
      segments: s.segments.map(seg => ({ key: seg.key, url: seg.url, size: seg.size })),
      totalSize,
      nodeId: process.env.NODE_ID || null,
      claimEpoch: claimEpoch != null ? claimEpoch : null,
      // back-compat fields (single-file callers used to read these)
      path: s.segDir,
      sizeBytes: totalSize,
      s3Url: s.segments[0] ? s.segments[0].url : null,
      // Storage snapshot so RecordingGc can reconstruct the backend for delete
      // without needing channel-config lookup at sweep time (which would race
      // with channel-deletion / config-mutation). Credentials are NEVER stored
      // — backends read them from AWS_*/GCS_*/AZURE_* env at construction time.
      _storage: buildStorageSnapshot(destination, s.config, this.outputDir)
    };
    // Single-file: recordings of one broadcast split by an encoder reconnect
    // share broadcastId (the first one's recordingId); each continuation
    // names the one before it. A recording that continues nothing has its
    // own recordingId as broadcastId.
    if (!Array.isArray(s.legSessions) || s.legSessions.length === 0) {
      record.broadcastId = s.broadcastId || s.recordingId;
      if (s.previousRecordingId) record.previousRecordingId = s.previousRecordingId;
    }
    // Retention from the profile the recording ran under (s.config is the
    // channel config at start), frozen on the record so a later profile
    // change does not move old recordings. RecordingGc applies a positive
    // value as this record's TTL; 0 (profile `none`) keeps the global TTL.
    const retentionDays = resolveRecordingProfile(s.config).retentionDays;
    if (typeof retentionDays === 'number' && Number.isFinite(retentionDays) && retentionDays >= 0) {
      record.retentionDays = retentionDays;
    }
    // Leg and thumbnail uploads that failed at finalize: storage keys queued
    // for retry (pending) or not (failed). Segment uploads are added below.
    const outstandingUploads = { pending: [], failed: [] };

    // W8 — generate a thumbnail from the first segment. Best-effort:
    // failures don't block the recording from being persisted. ffmpeg
    // grabs frame at t=1s; if the recording is shorter, falls back to
    // t=0. The image lands next to the segments so the storage
    // backend's normal upload path handles it.
    try {
      // R3 — in multi-leg mode there are no recording_NNNNN.mp4 files; pick
      // the first per-peer mp4 we can find so the thumbnail still renders.
      // Composed grid is preferred but isn't available yet here (we're
      // ahead of the compose stage).
      let firstSeg = entries[0];
      let segPath = firstSeg ? path.join(s.segDir, firstSeg) : null;
      if (!segPath && Array.isArray(s.perPeerOutputs)) {
        const peer = s.perPeerOutputs.find((p) => { try { return fs.existsSync(p) && fs.statSync(p).size > 0; } catch (_) { return false; } });
        if (peer) segPath = peer;
      }
      if (segPath) {
        const thumbPath = path.join(s.segDir, 'thumbnail.jpg');
        await new Promise((resolve) => {
          // -y overwrite; -ss before -i = fast seek; -vframes 1 = single frame
          const ffmpegThumb = spawn('ffmpeg', [
            '-y', '-ss', '1', '-i', segPath,
            '-vframes', '1', '-q:v', '4', // q=4 keeps it small (~20-40kb)
            thumbPath,
          ], { stdio: ['ignore', 'ignore', 'pipe'] });
          ffmpegThumb.on('exit', () => resolve(null));
          ffmpegThumb.on('error', () => resolve(null));
          // Cap at 5s — if ffmpeg hangs, skip thumbnail.
          setTimeout(() => { try { ffmpegThumb.kill('SIGKILL'); } catch (_) {} resolve(null); }, 5000);
        });
        if (fs.existsSync(thumbPath)) {
          // Same backend the segments used. The storage interface exposes
          // putFile(key, localPath, contentType) — not `upload`; the old
          // `upload` check silently fell through to file:// for every
          // recording, so thumbnailUrl was always a local-disk path that
          // platform-api couldn't render.
          const backend = this._backendFor(s.config);
          const arnEnc = encodeURIComponent(arn);
          const httpThumbPath = `/api/channels/${arnEnc}/recordings/${s.recordingId}/thumbnail.jpg`;
          if (backend && typeof backend.putFile === 'function') {
            const key = `${(s.arnSafe || arn).replace(/[^a-zA-Z0-9._-]/g, '_')}/${s.recordingId}/thumbnail.jpg`;
            try {
              const upRes = await backend.putFile(key, thumbPath, 'image/jpeg');
              record.thumbnailKey = key;
              // Only an http(s) URL is used as-is (an S3 backend with a
              // custom endpoint). LocalBackend returns file:// and S3 on AWS
              // returns s3://, neither of which a browser can fetch; they get
              // the HTTP route /api/channels/:arn/recordings/:id/thumbnail.jpg
              // (src/api/channels/index.js), which serves the local file or
              // redirects to a presigned URL for thumbnailKey.
              record.thumbnailUrl = (upRes && /^https?:\/\//.test(String(upRes.url || '')))
                ? upRes.url
                : httpThumbPath;
            } catch (thumbErr) {
              // Served from this pod's disk until the retry stores it; the
              // retry then sets thumbnailKey and the stored URL.
              record.thumbnailUrl = httpThumbPath;
              const queued = await this._enqueueUploadRetry({
                arn, recordingId: s.recordingId, storage: record._storage,
                kind: 'thumbnail', localPath: thumbPath, key, contentType: 'image/jpeg',
              });
              (queued ? outstandingUploads.pending : outstandingUploads.failed).push(key);
              log.warn({ arn, recordingId: s.recordingId, key, queued, err: thumbErr.message },
                'thumbnail upload failed');
            }
          } else {
            record.thumbnailUrl = httpThumbPath;
          }
        }
      }
    } catch (e) {
      log.warn({ arn, err: e && e.message }, 'thumbnail generation failed');
    }

    // Interval thumbnails (thumbnailConfiguration INTERVAL): count, interval,
    // resolution, key prefix and latest key. Absent when the recording had
    // none.
    const intervalThumbnails = await intervalThumbnailsDone;
    if (intervalThumbnails) record.intervalThumbnails = intervalThumbnails;

    // hub#1255 — close stage 1 "upload". Stage outcome is best-effort:
    // an individual segment upload failure is logged inline (line ~855)
    // but doesn't throw, so we treat the stage as `ok` from the
    // finalize-pipeline perspective. A throw bubbles to the outer catch
    // where the histogram is observed with outcome=fail.
    stageUploadMs = Date.now() - stageUploadStart;
    _emitStage('upload', stageUploadMs, 'ok');

    // R2 — post-stop compose. When the session captured >=2 per-peer
    // mp4s alongside the main file, grid them via xstack into ONE
    // playable composed.mp4 and upload that as the FE's primary
    // playback target. The main + per-peer files remain available as
    // tracks[] for raw download.
    //
    // Gated by `cfg.composePerPeer` (off by default). Even when on, a
    // call with a single producer skips compose entirely (single
    // recording IS the file). Any compose failure (spawn error, exit
    // nonzero, upload fail) is logged and swallowed — the recording
    // still lands without composedUrl set; FE renders segments[0].url
    // as it did pre-R2.
    // hub#1255 — stage 2 "compose". Records ffmpeg xstack wall-clock.
    // Skipped entirely when composePerPeer is off or only one producer
    // is in the session; we still emit a stage event with durationMs:0
    // so a dashboard panel can attribute the missing tail correctly.
    const stageComposeStart = Date.now();
    let composeStageOutcome = 'ok';
    let composeRan = false;

    const sessionProfile = resolveRecordingProfile(s.config);
    const composeEnabled = sessionProfile.composePerPeer;
    // v3: compose runs as a fire-and-forget background job AFTER
    // _persistRecord so finalize doesn't block on ffmpeg. The job uses
    // the windowed pipeline (segment-and-concat with per-leg join
    // offsets) — see _buildWindowedComposePlan. Status flows through
    // record.composeStatus: 'queued' → 'running' → 'ok' | 'failed',
    // observable from the recordings list.
    const eligibleLegOutputs = Array.isArray(s.perPeerOutputs)
      ? s.perPeerOutputs.filter((p) => fs.existsSync(p))
      : [];
    //
    // >= 1, not >= 2. A one-participant call used to skip compose
    // entirely, which left the recording with no composed.mp4 AND no
    // segments[] entry — the leg mp4 sat on disk with nothing pointing at
    // it, so playback 404'd. Composing a single leg onto a 1x1 canvas
    // (layoutFor(1)) keeps the output shape uniform: every recording that
    // captured media ends up with a composed.mp4 at the same path, which
    // is what platform-api's URL template assumes.
    const willComposeInBackground = composeEnabled && eligibleLegOutputs.length >= 1;
    if (willComposeInBackground) {
      composeRan = true;
      record.composeStatus = 'queued';
    } else if (composeEnabled) {
      record.composeStatus = 'skipped';
    }
    stageComposeMs = Date.now() - stageComposeStart;
    if (composeRan) _emitStage('compose', stageComposeMs, composeStageOutcome);

    // (An `s.perPeerUploads` branch used to sit here, mapping a
    // pre-uploaded per-peer list onto record.tracks. Nothing in this
    // codebase ever assigned `session.perPeerUploads` — the multi-leg
    // path builds and uploads its tracks in the R3 block below — so the
    // branch was unreachable in production and only ever exercised by
    // tests that set the field themselves. Removed 2026-09-07; the R3
    // block is the one and only writer of record.tracks.)

    // R3 — when the recording ran in multi-leg mode, finalize each leg:
    // upload the peer mp4 + emit a transcription-ready tracks[] entry per
    // participant. Whisper/Deepgram can map each peer's audio file back to
    // its participantId, so speech can be attributed without speaker-
    // diarization. The grid composedUrl above is the FE's playback target;
    // tracks[] is what powers transcripts.
    if (Array.isArray(s.legSessions) && s.legSessions.length > 0) {
      const trackEntries = [];
      const droppedLegIds = new Set();
      // v3 anchor: the recording-relative epoch all *Ms offsets are
      // measured from. session.startedAt is a Date object; capture once
      // up front so we don't re-call getTime() inside the per-leg loop.
      const recordingEpochMs = s.startedAt.getTime();
      // The same capture boundary drives tracks, timeline, and webhook.
      // Finalization and upload latency must never extend a presence window.
      const captureEndMs = captureStoppedAtMs;
      for (const leg of s.legSessions) {
        const legOut = leg.outFile;
        let size = 0;
        try { if (legOut && fs.existsSync(legOut)) size = fs.statSync(legOut).size; } catch (_) {}
        // v3.2 — drop phantom legs. The startup-cohort reaper catches these
        // at FIRST_RTP_TIMEOUT_MS, but a recording STOPPED before that
        // deadline never reaches it, so the same dead-publisher leg would
        // still land in tracks[] carrying a plausible wall-clock durationMs
        // — which is precisely why the hasZeroTracks prune below never
        // fired for them and they persisted as permanently-failed cards.
        //
        // Two independent signals, both required, so we can never discard
        // real content: the bridges accepted ZERO packets from mediasoup
        // (ADR-001 packet-counter truth), AND the file is too small to hold
        // a frame. A header-only mp4 is 796 bytes; the smallest genuine leg
        // observed locally is 536 KB. A leg abandoned by the finalize hard
        // ceiling can be a 28-byte stub but always has pushed > 0, so the
        // first clause protects it.
        const HEADER_ONLY_BYTES = 4096;
        const hasBridges = Array.isArray(leg.bridges) && leg.bridges.length > 0;
        if (hasBridges && _legRtpPushed(leg) === 0 && size < HEADER_ONLY_BYTES) {
          log.warn({ arn, recordingId: s.recordingId, legId: leg.leg.legId,
                     participantId: leg.leg.participantId, size },
                   'finalize — leg never received RTP and holds no frames; excluding from tracks[]');
          droppedLegIds.add(leg.leg.legId);
          try {
            const cm = require('../observability/cluster-metrics');
            cm.incRecordingDeadProducer && cm.incRecordingDeadProducer('no_first_rtp');
          } catch (_) {}
          for (const f of [leg.outFile, leg.sdpPath, leg.stderrLogPath]) {
            if (f) { try { fs.rmSync(f, { force: true }); } catch (_) {} }
          }
          continue;
        }
        // Upload each per-peer leg to the same backend. A failed leg upload
        // goes to the retry queue: the track is persisted with url: null,
        // uploadStatus 'pending' (queued) or 'failed' (not queued), and the
        // key it will be stored at; the retry fills in url/size. `file`
        // still names the local copy compose reads.
        let url = null;
        let key = null;
        let legUploadStatus = null;
        if (legOut && fs.existsSync(legOut) && s.backend && typeof s.backend.putFile === 'function') {
          key = `${arnSafe(arn)}/${s.recordingId}/peer_${leg.leg.legId}.mp4`;
          try {
            const up = await s.backend.putFile(key, legOut, 'video/mp4');
            url = up.url;
            size = up.size || size;
          } catch (upErr) {
            const queued = await this._enqueueUploadRetry({
              arn, recordingId: s.recordingId, storage: record._storage,
              kind: 'leg', localPath: legOut, key, legId: leg.leg.legId, contentType: 'video/mp4',
            });
            legUploadStatus = queued ? 'pending' : 'failed';
            (queued ? outstandingUploads.pending : outstandingUploads.failed).push(key);
            log.warn({ arn, recordingId: s.recordingId, legId: leg.leg.legId, key, queued, err: upErr.message },
              queued ? 'leg upload failed — queued for retry' : 'leg upload failed — not queued; local file kept');
          }
        } else if (legOut) {
          url = `file://${legOut}`;
        }
        // v3: presence window for this leg as offsets from recording start.
        // endedAt was stamped by either producerRemoved (peer left) or
        // the stopRecording teardown (recording ended with peer still in).
        const startedAtMs = Math.max(0, leg.startedAt - recordingEpochMs);
        const legEndedAt = leg.endedAt ?? captureEndMs;
        const endedAtMs = Math.max(startedAtMs, legEndedAt - recordingEpochMs);
        trackEntries.push({
          legId: leg.leg.legId,
          participantId: leg.leg.participantId,
          userId: leg.leg.userId,
          ...recordingTokenIdentity(leg.leg),
          videoProducerId: leg.leg.videoProducerId || null,
          audioProducerId: leg.leg.audioProducerId || null,
          file: legOut,
          key,
          url,
          size,
          startedAtMs,
          endedAtMs,
          endReason: leg.endReason || 'recording-stopped',
          // Wall-clock duration this leg was actually running. Previously
          // Date.now() - leg.startedAt — wrong for SIGINT'd legs because
          // it included the post-exit upload time. Now derived from the
          // stamped endedAt.
          durationMs: endedAtMs - startedAtMs,
          kind: leg.leg.videoProducerId && leg.leg.audioProducerId
            ? 'av'
            : (leg.leg.videoProducerId ? 'video' : 'audio'),
          repair: leg.repair || undefined,
          ...(legUploadStatus ? { uploadStatus: legUploadStatus } : {}),
        });
      }
      record.tracks = trackEntries;
      // Profile maxLegs in force, and who it kept out of the recording
      // ([{ participantId, userId, atMs, reason: 'max-legs', maxLegs }]).
      if (Number.isInteger(s.maxLegs) && s.maxLegs > 0) record.maxLegs = s.maxLegs;
      if (Array.isArray(s.participantsNotRecorded) && s.participantsNotRecorded.length > 0) {
        record.participantsNotRecorded = s.participantsNotRecorded.map((e) => ({ ...e }));
      }

      // NOTE on segments[] — deliberately left EMPTY in multi-leg mode.
      //
      // The consumer (platform-api routes/recordings.ts, mirrored by
      // src/api/recordings/composed-url.js:_playbackFilename) derives the
      // playback filename as:
      //     composedSegment.key -> segments[0].key -> literal 'composed.mp4'
      // and platform-api never persists composedSegment to DDB, so in
      // practice the chain is: segments[0].key -> 'composed.mp4'.
      //
      // Populating segments[] with the per-leg mp4s would therefore make
      // segments[0] WIN over the composed grid, and every multi-participant
      // recording would silently play back as participant #1 only. The
      // literal 'composed.mp4' fallback is the one that yields the grid,
      // so segments[] must stay empty and composed.mp4 must always exist.
      // That invariant is what the >=1 compose gate above and the
      // compose reaper (startComposeReaper) exist to guarantee.
      //
      // (A previous comment here claimed "the FE treats segments[] as the
      // recording" when tracks[] is empty. That fallback never existed —
      // it is what orphaned every solo recording.)

      // v3 timeline block — drives dynamic-grid compose. stateEvents +
      // audioActivity are reserved-empty for v4 (mute icons, active-speaker).
      record.timeline = {
        version: 1,
        epochMs: recordingEpochMs,
        durationMs: captureEndMs - recordingEpochMs,
        // v3.2 — a leg excluded from tracks[] above (never received RTP,
        // holds no frames) must not appear in the timeline either, or the
        // dynamic-grid compose reserves a tile for a participant who was
        // never actually present.
        participantEvents: Array.isArray(s.participantEvents)
          ? [...s.participantEvents]
              .filter((e) => !droppedLegIds.has(e.legId))
              .sort((a, b) => a.tsMs - b.tsMs)
          : [],
        stateEvents: [],
        audioActivity: null,
      };

      // v3: composedSegment is populated by the background compose job
      // (kicked off after _persistRecord). composeStatus was set above
      // ('queued' when eligible, 'skipped' otherwise). The FE polls or
      // refreshes the list to see status transition to 'ok'/'failed'.
    }

    // hub#1255 — stage 3 "manifest": integrity probe + _persistRecord +
    // webhook emit + state-change event. This is the stage that flips a
    // record from "files on disk + uploaded" to "discoverable + playable
    // via channelStore + manifest webhook."
    const stageManifestStart = Date.now();

    // hub#1275 — integrity gate. Probe the local recording files we just
    // finalized (per-segment mp4s + composed if present). Any ffprobe
    // failure OR a 15s hard-ceiling abandon downgrades integrity to
    // `degraded`; the recording is then enqueued for background mux-repair
    // which may flip it back to `ok`, or give up and stamp `truncated`.
    //
    // probedDurationMs is preferred over wall-clock when present — it
    // reflects the last-known-good fragment boundary, not the time we
    // spent waiting on SIGKILL.
    // v3: composed.mp4 is built by the async background job, not synchronously
    // here — so it's not part of the finalize-time integrity probe. The
    // per-leg files (entries) are still probed, and the compose job
    // independently probes its own output post-render.
    const integrityTargets = [];
    for (const f of entries) integrityTargets.push(path.join(s.segDir, f));

    let probeResult = { grade: 'unknown', results: [], probedDurationMs: undefined };
    try { probeResult = await this._probeIntegrity(integrityTargets); }
    catch (probeErr) { log.warn({ arn, err: probeErr.message }, 'integrity probe threw'); }

    // Per-peer legs are probed too, separately: their durations overlap, so
    // they must not be summed into probedDurationMs. Each track gets its own
    // `integrity`; a leg that ffprobe rejects, or that was SIGKILLed when
    // finalize hit its hard ceiling (leg.repair 'pending'), is 'degraded'
    // and grades the recording 'degraded'.
    const legTracks = (Array.isArray(record.tracks) ? record.tracks : [])
      .filter((t) => t && t.file && fs.existsSync(t.file));
    let legProbe = { grade: 'unknown', results: [] };
    if (legTracks.length > 0) {
      try { legProbe = await this._probeIntegrity(legTracks.map((t) => t.file)); }
      catch (probeErr) { log.warn({ arn, err: probeErr.message }, 'leg integrity probe threw'); }
    }
    for (const t of legTracks) {
      const r = (legProbe.results || []).find((x) => x && x.filePath === t.file);
      if (r && r.probe && !r.probe.spawnError) t.integrity = r.probe.ok ? 'ok' : 'degraded';
      if (s._finalizeHardCeilingHit && t.repair === 'pending') t.integrity = 'degraded';
    }
    const legsDegraded = legTracks.some((t) => t.integrity === 'degraded');

    let integrity;
    if (s._finalizeHardCeilingHit) {
      // Hard-kill implies the trailing fragment is truncated regardless of
      // what ffprobe says about earlier fragments.
      integrity = 'degraded';
    } else if (probeResult.grade === 'degraded' || legsDegraded) {
      integrity = 'degraded';
    } else if (probeResult.grade === 'ok') {
      integrity = 'ok';
    } else {
      // `unknown` — ffprobe binary missing (unit tests) OR no targets.
      // Trust the ffmpeg clean exit and grade `ok` so test envs without
      // ffprobe don't see spurious `degraded`.
      integrity = 'ok';
    }
    record.integrity = integrity;
    if (typeof probeResult.probedDurationMs === 'number') {
      record.probedDurationMs = probeResult.probedDurationMs;
    }
    try { clusterMetrics.incRecordingFinalizeIntegrity(integrity); } catch (_) {}

    // v3.1 — prune recordings with no playable content. After Audit 3's
    // first-RTP gate, dead publishers never get a `tracks[]` entry; if
    // EVERY admitted leg was reaped, the recording has nothing playable
    // and shouldn't clutter the dashboard with an unrecoverable empty card.
    //
    // IMPORTANT: single-publisher recordings (non-multi-leg path) use
    // `segments[]` as the playback source — `tracks[]` is only populated
    // for multi-leg (composePerPeer) sessions. The guard must check BOTH:
    // if either has content, the recording is playable and must be
    // persisted. Checking only `tracks[]` caused single-publisher
    // recordings to be silently pruned and deleted, leaving `listRecordings`
    // returning `[]` even when a valid recording_00000.mp4 existed on disk.
    //
    // Most common prune trigger in local dev: kubectl-port-forward ICE-TCP
    // can't complete DTLS reliably with 2+ concurrent peers, so the
    // publisher's transport stays dtlsState='new', no RTP flows, all
    // legs reap at the 8s first-RTP window. Skip persist + delete the
    // segDir so the recording list reflects what's actually playable.
    //
    // Never prune media that exists locally but did not reach storage: a
    // failed upload leaves segments[] empty while the file is still on disk
    // and queued for retry. Deleting the directory there destroyed the
    // recording on any transient storage error. Such recordings are
    // persisted below with an uploadStatus instead.
    const hasZeroTracks = !Array.isArray(record.tracks) || record.tracks.length === 0;
    const hasZeroSegments = !Array.isArray(record.segments) || record.segments.length === 0;
    const unstoredMedia = entries.filter((f) => !s.segments.find((seg) => seg.file === f));
    if (hasZeroTracks && hasZeroSegments && unstoredMedia.length === 0) {
      log.warn({ arn, recordingId: record.recordingId, segDir: s.segDir,
                 durationMs: record.durationMs },
               'recording finalize — zero playable tracks and segments; pruning (likely all publishers failed first-RTP gate)');
      try { fs.rmSync(s.segDir, { recursive: true, force: true }); } catch (_) {}
      // Still emit completion telemetry so dashboards see the attempt
      // and operators can correlate with the dead-producer counter.
      try {
        metrics.recordRecordingCompleted(record.destination, 'empty');
      } catch (_) {}
      // Emit a state-change so any FE listening for the recording
      // doesn't sit waiting indefinitely for a card that'll never arrive.
      this._emitStateChange(arn, {
        isRecording: false,
        recordingId: record.recordingId,
        startedAt: record.startedAt,
        pruned: true,
        reason: 'no-tracks',
      });
      return null;
    }

    // Media on disk that storage does not have. Keys still on the retry
    // queue are `pending`; the rest (no queue, or enqueue failed) are
    // `failed` and stay local. While anything is pending, recording.completed
    // is held back and sent by _onRetriedSegmentUploaded once the last
    // pending key is stored, so consumers never get a manifest missing media
    // that is about to arrive.
    // Leg uploads held back the same way; a pending thumbnail does not hold
    // the webhook (_keyGatesCompletion) but does count in uploadStatus.
    let deferCompletedWebhook = false;
    if (unstoredMedia.length > 0 || outstandingUploads.pending.length > 0 || outstandingUploads.failed.length > 0) {
      const pendingUploads = [];
      const failedUploads = [];
      for (const f of unstoredMedia) {
        const fu = s.failedUploads && s.failedUploads.get(f);
        const key = fu ? fu.key : this._segmentKey(arn, s, f);
        (fu && fu.queued ? pendingUploads : failedUploads).push(key);
      }
      pendingUploads.push(...outstandingUploads.pending);
      failedUploads.push(...outstandingUploads.failed);
      record.uploadStatus = pendingUploads.length > 0 ? 'pending' : 'failed';
      record.pendingUploads = pendingUploads;
      record.failedUploads = failedUploads;
      deferCompletedWebhook = pendingUploads.some(_keyGatesCompletion);
      if (deferCompletedWebhook) {
        record.completedWebhookProfile = {
          profile: sessionProfile.profile,
          version: RECORDING_PROFILE_REGISTRY_VERSION,
          composePerPeer: sessionProfile.composePerPeer === true,
          transcribe: sessionProfile.transcribe === true,
        };
      }
      log.warn({ arn, recordingId: record.recordingId, uploadStatus: record.uploadStatus,
                 pendingUploads, failedUploads },
               'recording finalize — media not in storage; keeping local files');
    }
    // Nothing reached storage and nothing is coming: there is no manifest a
    // webhook consumer could play, same as the prune path above.
    const emitCompletedWebhook = !deferCompletedWebhook && _hasStoredMedia(record);

    // hub#1275 — a degraded recording's first uploaded segment is handed to
    // the mux-repair queue below (after persist). Say so on the record:
    // the repair re-muxes the local file (or a copy fetched from storage),
    // so localMediaRelease keeps it until the repair flips `integrity` to
    // ok/truncated. 'none' = nothing will repair it (nothing uploaded, or no
    // queue wired).
    // composed.mp4 isn't a repair target — it's regenerated from per-leg
    // sources by the compose job, so a broken composed is fixed by
    // recomposing, not by re-muxing the broken artifact.
    const repairTarget = (integrity === 'degraded' && this.recordingRepair && entries[0] && s.segments[0])
      ? { localPath: path.join(s.segDir, entries[0]), s3Key: s.segments[0].key }
      : null;
    // A degraded per-peer leg is repaired the same way, one queue entry per
    // leg, once its upload is in storage (the repair re-uploads to its key).
    // tracks[].repair says 'queued'; the repair worker flips it and the
    // leg's integrity, and the recording's integrity follows once no leg is
    // still queued (markRecordingIntegrity).
    const legRepairTargets = (integrity === 'degraded' && this.recordingRepair)
      ? legTracks.filter((t) => t.integrity === 'degraded' && t.key && _legStored(t)
          && typeof t.url === 'string' && t.url && !t.url.startsWith('file://'))
      : [];
    for (const t of legRepairTargets) t.repair = 'queued';
    if (integrity === 'degraded') {
      record.muxRepair = (repairTarget || legRepairTargets.length > 0) ? 'queued' : 'none';
    }

    await this._persistRecord(arn, record);

    // v3: kick off the windowed compose pipeline in the background. The
    // recording is already persisted with composeStatus='queued'; the
    // job runs ffmpeg async and calls updateComposedSegment when done,
    // flipping composeStatus to 'ok' / 'failed' + writing composedSegment.
    // Fire-and-forget — finalize returns immediately so the FE can show
    // the new recording without waiting on ffmpeg.
    const composeKicked = willComposeInBackground && Array.isArray(record.tracks) && record.tracks.length >= 1;
    if (composeKicked) {
      // Emit recording.compose.queued so the FE can render a
      // "Composing…" badge immediately, before the ffmpeg job actually
      // starts. The event is also the first signal the recordings list
      // gets that a new row exists — the SSE subscriber may not have
      // seen the recording.completed flow yet.
      this._emitRecordingEvent(arn, 'compose.queued', {
        recordingId: record.recordingId,
        legCount: record.tracks.length,
        durationMs: record.durationMs,
        recordingStartedAt: record.startedAt,
      });
      const composeCandidates = record.tracks
        .filter((t) => t.file)
        .map((t) => ({
          legId: t.legId,
          file: t.file,
          participantId: t.participantId,
          integrity: null,
        }));
      const composeBackend = s.backend;
      const composeRecordingDurationMs = (record.timeline && record.timeline.durationMs) || record.durationMs;
      setImmediate(() => {
        this.enqueueComposeJob({
          arn,
          recordingId: record.recordingId,
          segDir: s.segDir,
          candidates: composeCandidates,
          tracks: record.tracks,
          recordingDurationMs: composeRecordingDurationMs,
          force: false,
          minLegDurationMs: 500,
          backend: composeBackend,
          record,
        }).then(
          (kicked) => log.info({ arn, recordingId: record.recordingId, jobId: kicked.composeJobId,
                                  status: kicked.status, dedup: kicked.dedup },
                                'auto-compose enqueued'),
          (err) => log.warn({ arn, recordingId: record.recordingId, err: err.message },
                             'auto-compose enqueue failed'),
        );
      });
    }

    // hub#1275 — degraded recordings get one or more background ffmpeg
    // re-mux attempts. Pick the user-visible playback target: composedUrl
    // when compose ran, else the first uploaded segment. The repair worker
    // will re-mux the local file and (on success) re-upload to the same
    // s3Key, then flip integrity to `ok`.
    // If the enqueue fails the record still says muxRepair:'queued', which
    // only keeps the local file (the janitor never releases it) — the safe
    // side of that error.
    let repairQueued = false;
    if (integrity === 'degraded' && this.recordingRepair) {
      if (repairTarget) {
        try {
          repairQueued = (await this.recordingRepair.enqueue({
            arn,
            recordingId: record.recordingId,
            localPath: repairTarget.localPath,
            destination: record.destination,
            s3Key: repairTarget.s3Key,
            integrity,
            probedDurationMs: record.probedDurationMs,
            storage: record._storage,
          })) !== false;
        } catch (enqErr) {
          log.warn({ arn, err: enqErr.message }, 'repair enqueue failed');
        }
      }
      for (const t of legRepairTargets) {
        try {
          // eslint-disable-next-line no-await-in-loop
          const ok = (await this.recordingRepair.enqueue({
            arn,
            recordingId: record.recordingId,
            legId: t.legId,
            localPath: t.file,
            destination: record.destination,
            s3Key: t.key,
            integrity: 'degraded',
            storage: record._storage,
          })) !== false;
          repairQueued = repairQueued || ok;
        } catch (enqErr) {
          log.warn({ arn, legId: t.legId, err: enqErr.message }, 'leg repair enqueue failed');
        }
      }
      if (!repairTarget && legRepairTargets.length === 0) {
        log.warn({ arn, recordingId: record.recordingId }, 'no repairable target — skipping mux-repair enqueue');
      }
    }

    // P2 — completion counter (ok outcome — error path below logs fail
    // separately) + duration/bytes histograms via existing helper +
    // refresh the active-recordings gauge.
    try {
      metrics.recordRecordingCompleted(record.destination, 'ok');
      metrics.observeRecording({
        destination: record.destination,
        durationSec: record.durationMs / 1000,
        bytes: record.totalSize,
      });
    } catch (_) {}

    // Resolve recording profile once — consumed by both the webhook
    // dispatcher and the transcription enqueuer below.
    const webhookProfile = resolveRecordingProfile(s.config);

    if (this.webhookDispatcher && emitCompletedWebhook) {
      this._emitRecordingCompleted(arn, record, {
        profile: webhookProfile.profile,
        version: RECORDING_PROFILE_REGISTRY_VERSION,
        composePerPeer: webhookProfile.composePerPeer === true,
        transcribe: webhookProfile.transcribe === true,
      });
    }

    // Transcription reads the legs from storage, so while a leg upload is
    // pending it is held with recording.completed and enqueued when the
    // last pending upload settles (_releaseDeferredCompletion).
    if (!deferCompletedWebhook) {
      this._enqueueTranscription(arn, record, webhookProfile);
    }

    this._emitStateChange(arn, {
      isRecording: false,
      recordingId: record.recordingId,
      startedAt: record.startedAt,
    });

    try { fs.unlinkSync(s.sdpPath); } catch (_) {}

    // Everything that reads this recording's local media at finalize (probe,
    // thumbnail, uploads) is done. With a background compose queued the
    // legs are still needed; the compose job releases them when it is done.
    if (!composeKicked) {
      this._releaseUploadedLocalMedia(record, s.segDir, { repairQueued });
    }

      // hub#1255 — close stage 3 "manifest" and the overall finalize tail.
      // The manifest stage covers integrity probe + _persistRecord +
      // webhook + state-change. If any of those threw, we're already
      // in the outer catch (below) and this line doesn't run.
      stageManifestMs = Date.now() - stageManifestStart;
      _emitStage('manifest', stageManifestMs, 'ok');

      const totalMs = Date.now() - finalizeStartedAt;
      log.info({
        arn,
        recordingId: s.recordingId,
        segmentCount: s.segments.length,
        totalSize,
        // hub#1255 — per-stage breakdown for log-side triage
        composeMs: stageComposeMs,
        uploadMs: stageUploadMs,
        manifestMs: stageManifestMs,
        totalMs,
      }, 'recording stopped');
      try {
        metrics.observeRecordingFinalize({
          destination: finalizeDestination,
          outcome: 'ok',
          durationSec: totalMs / 1000,
        });
      } catch (_) {}
      return record;
    } catch (err) {
      // hub#1255 — capture the finalize tail even when we throw mid-pipeline
      // (S3 5xx, persist failure, etc.). outcome=fail differentiates from
      // a clean return so the alert can compose with the existing
      // RecordingFinalizeIntegrity counter.
      try {
        metrics.observeRecordingFinalize({
          destination: finalizeDestination,
          outcome: 'fail',
          durationSec: (Date.now() - finalizeStartedAt) / 1000,
        });
      } catch (_) {}
      throw err;
    } finally {
      if (lockHandle && this._finalizeLocks.get(arn) === lockHandle) this._finalizeLocks.delete(arn);
      // Release lock after recording is stopped (or failed to stop)
      if (lockHandle && useLock) {
        try {
          await this.coordination.lock.release(lockHandle);
        } catch (err) {
          log.warn({ arn, err: err.message }, 'lock release failed');
        }
      }
    }
  }

  /**
   * Pick 3 / Wave 8 — transcription enqueue. Fire-and-forget: a failure
   * (Redis down, breaker open, etc.) is absorbed by the enqueuer and routed
   * to its DLQ; this never throws. `profile` is the resolved recording
   * profile ({ profile, transcribe }). Only legs that are in storage are
   * sent — a leg whose upload failed for good has no URL the worker could
   * fetch (its local path is on this pod's disk).
   */
  _enqueueTranscription(arn, record, profile) {
    if (!this.transcriptionEnqueuer || !profile || profile.transcribe !== true) return;
    const allTracks = Array.isArray(record.tracks) ? record.tracks : [];
    const stored = allTracks.filter(_legStored);
    if (allTracks.length > 0 && stored.length === 0) {
      log.warn({ arn, recordingId: record.recordingId },
        'transcription not enqueued — no leg of this recording is in storage');
      return;
    }
    if (stored.length < allTracks.length) {
      log.warn({ arn, recordingId: record.recordingId,
                 missingLegIds: allTracks.filter((t) => !_legStored(t)).map((t) => t && t.legId) },
        'transcription enqueued without legs that never reached storage');
    }
    const txTracks = stored.map((t) => ({
      legId: t.legId || null,
      url: t.url || t.file || null,
      participantId: t.participantId || null,
      ...(Object.prototype.hasOwnProperty.call(t, 'tokenParticipantId')
        ? { tokenParticipantId: t.tokenParticipantId } : {}),
    }));
    const enqueuer = this.transcriptionEnqueuer;
    Promise.resolve().then(() => enqueuer.enqueue({
      recordingId: record.recordingId,
      channelArn: arn,
      tracks: txTracks,
      durationMs: record.durationMs,
      destination: record.destination,
      // (no composedUrl — see the webhook block above: it was always
      // null here for the same reason, and compose has not run yet
      // anyway. Transcription reads tracks[], not the composed grid.)
      recordingProfile: profile.profile,
    })).then(
      (r) => {
        if (r && r.ok && r.deliverable === false) {
          // Stored, and nobody is watching where it was stored. Saying
          // "enqueued" here is the log-line half of the same false promise
          // the UI makes when it shows "Generating summary" forever: the
          // Redis list this landed on has no consumer anywhere in the
          // stack (the Python worker reads the message-queue service).
          // Set LVS_TRANSCRIPTION_MQ_URL, or leave it to platform-api's
          // lvs-webhook, which publishes to the transport that is read.
          log.warn({
            arn, recordingId: record.recordingId, entryId: r.entryId,
            transport: r.transport, queue: r.queue,
          }, 'transcription job stored on a queue with no consumer — no transcript will be produced from this path');
        } else if (r && r.ok) {
          log.info({ arn, recordingId: record.recordingId, entryId: r.entryId, transport: r.transport },
            'transcription job enqueued');
        } else {
          log.warn({ arn, recordingId: record.recordingId, reason: r && r.reason, entryId: r && r.entryId },
            'transcription job routed to DLQ');
        }
      },
      (err) => {
        log.error({ arn, recordingId: record.recordingId, err: err && err.message },
          'transcription enqueue threw unexpectedly');
      },
    );
  }

  /**
   * R3 — pair video producers with audio producers by participantId. Pairing
   * is the natural unit: every (video, audio) for the same participant
   * becomes a single leg muxed in one mp4, mirroring how a Meet tile pairs
   * audio + video. Edge cases:
   *   - Audio-only participant → leg with audioProducerId only, no video
   *     (renders as a black tile + spoken audio in the grid).
   *   - Multiple videos from the same participant (camera + screen-share)
   *     → each video gets its own leg; the FIRST leg also carries the audio
   *     (screen-share legs are video-only). This keeps the grid sensible
   *     without doubling the speaker's voice.
   *   - Mesh-piped producers (participantId = null) → one leg per video,
   *     audio attached only if there's exactly one matching mesh audio (no
   *     way to pair correctly otherwise).
   *
   * Returns: [{ legId, participantId, videoProducerId?, audioProducerId? }]
   */
  _pairProducersIntoLegs(videos, audios) {
    const legs = [];
    // Bucket audios by participantId for pairing. Audios with participantId
    // === null go into the `unknownAudios` bucket and are matched by
    // index against null-participant videos.
    const audiosByParticipant = new Map();
    const unknownAudios = [];
    for (const a of audios) {
      if (a.participantId == null) unknownAudios.push(a);
      else {
        if (!audiosByParticipant.has(a.participantId)) audiosByParticipant.set(a.participantId, []);
        audiosByParticipant.get(a.participantId).push(a);
      }
    }
    const usedAudioProducerIds = new Set();
    const videosByParticipant = new Map();
    for (const v of videos) {
      if (v.participantId == null) continue;
      if (!videosByParticipant.has(v.participantId)) videosByParticipant.set(v.participantId, []);
      videosByParticipant.get(v.participantId).push(v);
    }

    let legCounter = 0;
    const nextLegId = () => `leg-${String(++legCounter).padStart(3, '0')}`;

    // Pass 1: video-with-known-participant → leg. First video of the
    // participant claims the audio (if any); subsequent videos
    // (screen-share) are video-only.
    for (const v of videos) {
      if (v.participantId == null) continue;
      const peerVideos = videosByParticipant.get(v.participantId) || [];
      const isFirstVideo = peerVideos[0] && peerVideos[0].producerId === v.producerId;
      let audioProducerId = null;
      let pairedAudio = null;
      if (isFirstVideo) {
        const aList = audiosByParticipant.get(v.participantId) || [];
        const claim = aList.find((a) => !usedAudioProducerIds.has(a.producerId));
        if (claim) {
          audioProducerId = claim.producerId;
          pairedAudio = claim;
          usedAudioProducerIds.add(claim.producerId);
        }
      }
      legs.push({
        legId: nextLegId(),
        participantId: v.participantId,
        userId: v.userId,
        ...recordingTokenIdentity(v, pairedAudio),
        videoProducerId: v.producerId,
        audioProducerId,
      });
    }

    // Pass 2: known-participant audios that didn't pair (audio-only peer).
    for (const [participantId, aList] of audiosByParticipant.entries()) {
      for (const a of aList) {
        if (usedAudioProducerIds.has(a.producerId)) continue;
        legs.push({
          legId: nextLegId(),
          participantId,
          userId: a.userId,
          ...recordingTokenIdentity(a),
          videoProducerId: null,
          audioProducerId: a.producerId,
        });
        usedAudioProducerIds.add(a.producerId);
      }
    }

    // Pass 3: mesh-piped (null participantId) videos. One leg per video;
    // match audio by index when there's exactly one unknown-audio per
    // unknown-video (best effort — no participantId means we have no
    // reliable pairing key).
    const unknownVideos = videos.filter((v) => v.participantId == null);
    for (let i = 0; i < unknownVideos.length; i++) {
      const v = unknownVideos[i];
      const a = unknownAudios[i] || null;
      legs.push({
        legId: nextLegId(),
        participantId: null,
        userId: v.userId,
        ...recordingTokenIdentity(v, a),
        videoProducerId: v.producerId,
        audioProducerId: a ? a.producerId : null,
      });
      if (a) usedAudioProducerIds.add(a.producerId);
    }
    // Pass 4: leftover mesh-piped audios with no video peer.
    for (const a of unknownAudios) {
      if (usedAudioProducerIds.has(a.producerId)) continue;
      legs.push({
        legId: nextLegId(),
        participantId: null,
        userId: a.userId,
        ...recordingTokenIdentity(a),
        videoProducerId: null,
        audioProducerId: a.producerId,
      });
      usedAudioProducerIds.add(a.producerId);
    }
    return legs;
  }

/**
   * v3.1 — admit a leg's consumers + transports WITHOUT spawning ffmpeg.
   *
   * Splits the old _spawnLegFfmpeg into two halves so the producer-
   * lifecycle path can gate ffmpeg-spawn on first-RTP-observed (not on
   * the mediasoup-control-plane producerAdded event, which fires before
   * any packet has actually flowed). The other half is _startLegFfmpeg;
   * the legacy fused entrypoint `_spawnLegFfmpeg` is retained below as a
   * thin wrapper for the static-cohort startup path and existing tests.
   *
   * Resolves with { transports, consumers, videoConsumer, audioConsumer,
   *                 videoPort, audioPort, portReservations }. Caller
   * MUST release portReservations + tear down consumers/transports on
   * any failure between admit and start; we don't do it here because
   * the producer-lifecycle path holds the admission while it waits for
   * first RTP.
   */
  async _admitLegConsumers({ arn, leg }) {
    const transports = [];
    const consumers = [];
    const portReservations = [];
    const bridges = [];
    let videoConsumer = null, videoPort = null, videoBridge = null;
    let audioConsumer = null, audioPort = null, audioBridge = null;
    // ADR-001 — single sender socket per leg, shared between video +
    // audio bridges. Source port is irrelevant; ffmpeg only reads the
    // destination port from the SDP.
    const sendSocket = dgram.createSocket('udp4');
    await new Promise((res, rej) => {
      sendSocket.once('error', rej);
      sendSocket.bind(0, '127.0.0.1', res);
    });
    try {
      if (leg.videoProducerId) {
        // ADR-001 — DirectTransport replaces PlainTransport. No UDP
        // socket on the SFU side; RTP is delivered to Node via
        // consumer.on('rtp') as a Buffer. Eliminates the
        // mediasoup-worker→ffmpeg loopback that was the source of the
        // silent-empty-recording class of bug.
        const t = await this._routerFor(arn).createDirectTransport();
        const reservation = await reserveFreeUdpPort();
        videoPort = reservation.port;
        portReservations.push(reservation);
        const c = await t.consume({
          producerId: leg.videoProducerId,
          rtpCapabilities: this._routerFor(arn).rtpCapabilities,
          paused: true,
        });
        this.transportManager.transports.set(t.id, {
          transport: t, type: 'direct-recording', createdAt: new Date(), roomId: arn,
        });
        transports.push(t);
        consumers.push(c);
        videoConsumer = c;
        videoBridge = new DirectConsumerToUdp({
          consumer: c, destPort: videoPort, sendSocket,
          onEvent: (ev, detail) => {
            try { metrics.observeRecordingBridge && metrics.observeRecordingBridge(ev, { arn, legId: leg.legId, kind: 'video', ...detail }); } catch (_) {}
          },
        });
        bridges.push(videoBridge);
      }
      if (leg.audioProducerId) {
        const t = await this._routerFor(arn).createDirectTransport();
        const reservation = await reserveFreeUdpPort();
        audioPort = reservation.port;
        portReservations.push(reservation);
        const c = await t.consume({
          producerId: leg.audioProducerId,
          rtpCapabilities: this._routerFor(arn).rtpCapabilities,
          paused: true,
        });
        this.transportManager.transports.set(t.id, {
          transport: t, type: 'direct-recording', createdAt: new Date(), roomId: arn,
        });
        transports.push(t);
        consumers.push(c);
        audioConsumer = c;
        audioBridge = new DirectConsumerToUdp({
          consumer: c, destPort: audioPort, sendSocket,
          onEvent: (ev, detail) => {
            try { metrics.observeRecordingBridge && metrics.observeRecordingBridge(ev, { arn, legId: leg.legId, kind: 'audio', ...detail }); } catch (_) {}
          },
        });
        bridges.push(audioBridge);
      }
      return {
        transports, consumers, videoConsumer, audioConsumer,
        videoPort, audioPort, portReservations,
        bridges, videoBridge, audioBridge, sendSocket,
      };
    } catch (err) {
      for (const b of bridges) { try { b.stop(); } catch (_) {} }
      for (const c of consumers) { try { c.close(); } catch (_) {} }
      for (const t of transports) {
        try { this.transportManager.transports.delete(t.id); } catch (_) {}
        try { t.close(); } catch (_) {}
      }
      for (const r of portReservations) { try { r.release(); } catch (_) {} }
      try { sendSocket.close(); } catch (_) {}
      throw err;
    }
  }

  /**
   * v3.1 — release a pre-spawn admission. Closes consumers + transports
   * and releases port reservations. Used by the producer-lifecycle path
   * when a `first-RTP` watchdog times out — the producer was admitted
   * to mediasoup but never flowed any packets, so we discard the slot
   * rather than letting ffmpeg sit forever writing nothing.
   */
  _releaseLegAdmission(admission) {
    if (!admission) return;
    // Stop bridges first so they detach the consumer.on('rtp') listener
    // and flush any reorder-buffered packets before the consumer closes
    // out from under them.
    for (const b of (admission.bridges || [])) {
      try { b.stop().catch(() => {}); } catch (_) {}
    }
    for (const c of (admission.consumers || [])) { try { c.close(); } catch (_) {} }
    for (const t of (admission.transports || [])) {
      try { this.transportManager.transports.delete(t.id); } catch (_) {}
      try { t.close(); } catch (_) {}
    }
    for (const r of (admission.portReservations || [])) { try { r.release(); } catch (_) {} }
    if (admission.sendSocket) {
      try { admission.sendSocket.close(); } catch (_) {}
    }
  }

  /**
   * v3.1 — promote an admitted leg into a running ffmpeg child. Writes
   * the SDP, spawns ffmpeg, resumes consumers, schedules keyframe pokes.
   * `admission` is the return value of `_admitLegConsumers`. Returns a
   * legSession shaped identically to the legacy `_spawnLegFfmpeg`'s
   * resolved value.
   */
  _startLegFfmpeg({ arn, recordingId, leg, segDir, admission }) {
    const {
      transports, consumers, videoConsumer, audioConsumer,
      videoPort, audioPort, portReservations,
      bridges, sendSocket,
    } = admission;
    const sdp = buildSdp({ videoConsumer, videoPort, audioConsumer, audioPort });
    const sdpPath = path.join(segDir, `peer_${leg.legId}.sdp`);
    fs.writeFileSync(sdpPath, sdp);
    const outFile = path.join(segDir, `peer_${leg.legId}.mp4`);
    const ffmpegArgs = [
      '-loglevel', 'warning',
      '-protocol_whitelist', 'file,udp,rtp',
      // Same RTP-input tuning + analyze window as the composed path:
      // without them a per-leg recording silently produces a 28-byte
      // file ("Could not find codec parameters ... unspecified size").
      '-buffer_size', '8388608',
      '-max_delay', '5000000',
      '-reorder_queue_size', '1000',
      '-fflags', '+genpts',
      '-analyzeduration', '10000000',
      '-probesize', '10000000',
      '-i', sdpPath,
      '-c:v', 'libx264', '-preset', 'ultrafast', '-crf', '23',
      '-c:a', 'aac',
      '-movflags', '+frag_keyframe+empty_moov+default_base_moof',
      '-f', 'mp4',
      outFile,
    ];
    // ADR-001 — release the placeholder UDP socket so ffmpeg can bind
    // the port as its RTP receiver. Bridges (already running per
    // armFirstRtpGate) are forwarding via dgram.send to this port;
    // until ffmpeg binds (~50ms typical), packets are dropped at the
    // kernel. Acceptable — Node controls both sender + receiver
    // timing, so we know packets land once the 200ms window elapses.
    for (const r of portReservations) r.release();
    portReservations.length = 0;
    const stderrLogPath = path.join(segDir, `peer_${leg.legId}.stderr.log`);
    let stderrFh;
    try { stderrFh = fs.openSync(stderrLogPath, 'w'); } catch (_) { stderrFh = null; }
    const proc = spawn('ffmpeg', ffmpegArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
    // A missing or non-executable ffmpeg emits 'error' (exitCode is then
    // set and 'exit' never fires); unhandled it would crash the SFU. The leg
    // records nothing: stopRecording sees exitCode set and does not wait,
    // and finalize drops it as a leg that never received media.
    proc.on('error', (err) => {
      log.error({ arn, recordingId, legId: leg.legId, err: err.message, code: err.code }, 'leg ffmpeg failed to start');
      if (stderrFh != null) { try { fs.closeSync(stderrFh); } catch (_) {} stderrFh = null; }
    });
    if (proc.stdout) proc.stdout.on('error', () => {});
    proc.stderr.on('error', () => {});
    const stderrBuf = [];
    proc.stderr.on('data', (d) => {
      const str = d.toString();
      if (stderrFh != null) { try { fs.writeSync(stderrFh, str); } catch (_) {} }
      const trimmed = str.trim();
      if (!trimmed) return;
      for (const line of trimmed.split('\n')) {
        if (!line) continue;
        stderrBuf.push(line);
        while (stderrBuf.length > 5) stderrBuf.shift();
      }
    });
    proc.on('exit', () => {
      if (stderrFh != null) { try { fs.closeSync(stderrFh); } catch (_) {} stderrFh = null; }
    });
    // Keyframe ladder — bridges + consumers are already running from
    // armFirstRtpGate. 2026-08-24: the previous fixed re-pokes (700ms +
    // 1500ms) lost the race under host load. The keyframe answering the
    // admission-time PLI is deliberately sent while ffmpeg's port is
    // still dead (see the portReservations release above — "packets
    // land at a dead port and the kernel drops them"), and on a loaded
    // machine ffmpeg's spawn + SDP parse + UDP bind can exceed 1.5s.
    // After the last poke, NO further PLI was ever sent: the leg sat at
    // "[in#0/sdp] Keyframe missing" for its entire life and finalized
    // as a 28-byte stub, which then starved compose ("not enough viable
    // inputs"). Retry every 1s until the output file grows — the
    // fragmented-mp4 muxer writes its first fragment only once a
    // decodable video keyframe has arrived, so file growth IS the
    // keyframe-landed signal — bounded at 15 attempts.
    // Keyframe re-pokes — bridges + consumers are already running from
    // armFirstRtpGate. These retries cover slow producers that flowed
    // one keyframe at admission then went quiet on video for a few
    // seconds (e.g. screen-share initial render delay).
    //
    // NOTE (2026-08-24 investigation): a 28-byte leg mp4 does NOT mean
    // keyframes are missing. ffmpeg's "[in#0/sdp] Keyframe missing" is
    // a startup transient (pre-first-PLI), and with
    // `+frag_keyframe` the muxer flushes NOTHING to disk until the
    // second encoder keyframe (~20s at default x264 keyint) or a clean
    // EOF — a healthy leg's file legitimately sits at 28 bytes for the
    // whole call. The empty-recording class of failure was the
    // shutdown path SIGKILLing ffmpeg before its blocked demux read
    // (up to ~10s: analyzeduration/input timeout) let it act on
    // SIGINT — see the stopRecording escalation timers.
    if (videoConsumer && typeof videoConsumer.requestKeyFrame === 'function') {
      setTimeout(() => { try { videoConsumer.requestKeyFrame(); } catch (_) {} }, 700);
      setTimeout(() => { try { videoConsumer.requestKeyFrame(); } catch (_) {} }, 1500);
    }
    return {
      leg,
      proc,
      outFile,
      sdpPath,
      transports,
      consumers,
      bridges,           // ADR-001 — owned by the legSession; stop() at teardown
      sendSocket,        // ADR-001 — owned by the legSession; close() at teardown
      videoConsumer,
      audioConsumer,
      startedAt: Date.now(),
      stderrBuf,
      stderrLogPath,
      repair: null,
    };
  }

  /**
   * Legacy fused entrypoint — kept for the static-cohort startup path
   * and existing tests. Internally an admit-then-start so all paths
   * funnel through the same primitives.
   */
  async _spawnLegFfmpeg({ arn, recordingId, leg, segDir }) {
    const admission = await this._admitLegConsumers({ arn, leg });
    try {
      const legSession = this._startLegFfmpeg({ arn, recordingId, leg, segDir, admission });
      // 2026-08-22 — START THE MEDIA. _admitLegConsumers creates
      // consumers `paused: true` and builds (but does not start) the
      // dgram bridges; on the DYNAMIC path armFirstRtpGate does both.
      // This static-cohort startup path skipped both, so every leg
      // created at recording start received no RTP at all: ffmpeg sat
      // until "Error during demuxing: Operation timed out" and wrote an
      // empty file, while later-joining legs recorded fine. Symptom was
      // a composed recording containing only the peers who joined AFTER
      // recording began.
      //
      // Ordering mirrors the composed path: give ffmpeg ~200ms to bind
      // its UDP sockets before packets start flowing, otherwise the
      // first burst (including the keyframe) lands on a dead port.
      setTimeout(() => {
        try { if (admission.videoBridge) admission.videoBridge.start(); } catch (_) {}
        try { if (admission.audioBridge) admission.audioBridge.start(); } catch (_) {}
        try { if (admission.videoConsumer) admission.videoConsumer.resume(); } catch (_) {}
        try { if (admission.audioConsumer) admission.audioConsumer.resume(); } catch (_) {}
        try {
          if (admission.videoConsumer && typeof admission.videoConsumer.requestKeyFrame === 'function') {
            admission.videoConsumer.requestKeyFrame();
          }
        } catch (_) {}
      }, 200);
      return legSession;
    } catch (err) {
      this._releaseLegAdmission(admission);
      throw err;
    }
  }

  /**
   * R3 — start a multi-leg per-peer recording. One ffmpeg per (video,
   * audio) leg, all writing into the same segDir; finalize composes them
   * via xstack + uploads tracks[] for transcription. Honors the same
   * NO_PRODUCERS / INSUFFICIENT_DISK preconditions as the legacy path.
   */
  async _startPerPeerRecording(arn, ch, cfg) {
    const { videos, audios } = findAllProducersForChannel(this, arn);
    if (videos.length === 0 && audios.length === 0) {
      // Mirror legacy log shape so existing W5 dashboards keep working.
      let roomParticipantCount = 0;
      const kinds = new Set();
      const room = this.roomManager && this.roomManager.getRoom(arn);
      if (room) {
        roomParticipantCount = room.participants.size;
        for (const part of room.participants.values()) {
          for (const p of part.producers.values()) kinds.add(p.kind);
        }
      }
      log.warn({ arn, roomParticipantCount, producerKinds: [...kinds] },
        'recording start — NO_PRODUCERS');
      const err = new Error('no producers in channel');
      err.code = 'NO_PRODUCERS';
      throw err;
    }
    // Disk pre-check (same gate as legacy).
    const freeBytes = _bytesFreeAt(this.outputDir);
    if (freeBytes != null && freeBytes < RECORDING_MIN_FREE_BYTES) {
      const err = new Error(`insufficient disk space: ${freeBytes}B free, need ${RECORDING_MIN_FREE_BYTES}B`);
      err.code = 'INSUFFICIENT_DISK';
      log.error({ arn, freeBytes, minRequired: RECORDING_MIN_FREE_BYTES, outputDir: this.outputDir },
        'recording refused — insufficient disk');
      throw err;
    }

    const pairedLegs = this._pairProducersIntoLegs(videos, audios);
    if (pairedLegs.length === 0) {
      const err = new Error('no producers in channel');
      err.code = 'NO_PRODUCERS';
      throw err;
    }
    // Profile maxLegs: how many participants this recording records.
    const maxLegs = _recordingSeatCap(resolveRecordingProfile(cfg));
    const seats = new Set();
    const participantsNotRecorded = [];
    const legs = [];
    for (const leg of pairedLegs) {
      const seat = _recordingSeat(leg);
      if (maxLegs != null && !seats.has(seat) && seats.size >= maxLegs) {
        _noteNotRecorded(participantsNotRecorded, leg, 0, maxLegs);
        log.warn({ arn, participantId: leg.participantId, maxLegs },
          'participant not recorded — recording profile maxLegs reached');
        continue;
      }
      seats.add(seat);
      legs.push(leg);
    }

    const dir = this.channelDir(arn);
    fs.mkdirSync(dir, { recursive: true });
    const startedAt = new Date();
    const ts = startedAt.toISOString().replace(/[:.]/g, '-');
    const recordingId = `${ts}-${crypto.randomBytes(4).toString('hex')}`;
    const segDir = path.join(dir, recordingId);
    fs.mkdirSync(segDir, { recursive: true });

    let backend;
    try { backend = this._backendFor(cfg); }
    catch (err) { log.error({ arn, err: err.message }, 'backend init failed'); throw err; }

    // Spawn each leg. If any leg setup throws, tear down everything we've
    // started so we don't leak transports/ports.
    const legSessions = [];
    try {
      for (const leg of legs) {
        const legSession = await this._spawnLegFfmpeg({ arn, recordingId, leg, segDir });
        legSessions.push(legSession);
        log.info({ arn, recordingId, legId: leg.legId, participantId: leg.participantId,
                   videoProducerId: leg.videoProducerId, audioProducerId: leg.audioProducerId },
                 'leg started');
      }
    } catch (err) {
      for (const ls of legSessions) {
        try { ls.proc.kill('SIGKILL'); } catch (_) {}
        for (const b of (ls.bridges || [])) { try { b.stop(); } catch (_) {} }
        if (ls.sendSocket) { try { ls.sendSocket.close(); } catch (_) {} }
        for (const c of ls.consumers) { try { c.close(); } catch (_) {} }
        for (const t of ls.transports) {
          try { this.transportManager.transports.delete(t.id); } catch (_) {}
          try { t.close(); } catch (_) {}
        }
      }
      throw err;
    }

    const session = {
      arn,
      recordingId,
      segDir,
      sdpPath: null, // single-file legacy field — multi-leg uses per-leg sdps
      startedAt,
      config: cfg,
      backend,
      legSessions,
      // Leg ids are never reused within a recording: the file is named
      // after the id, and legs are removed from legSessions (first-RTP reap)
      // while others are added (joins, reconnects).
      _legSeq: pairedLegs.length,
      // Profile maxLegs (null = no cap) and the participants it kept out.
      maxLegs,
      participantsNotRecorded,
      perPeerOutputs: legSessions.map((ls) => ls.outFile),
      // v3 timeline — populated during recording, drives dynamic-grid compose.
      // participantEvents carries `joined`/`left` events with tsMs offsets
      // from recording start; compose reads it to build presence windows.
      // stateEvents / audioActivity are reserved for v4 (mute, active-speaker).
      participantEvents: legSessions.map((ls) => ({
        tsMs: 0,
        type: 'joined',
        legId: ls.leg.legId,
        participantId: ls.leg.participantId || null,
      })),
      // Legacy compat fields so the existing finalize tail keeps working
      // without N branch points: empty segments, empty in-flight set.
      segments: [],
      uploadInFlight: new Map(),
      consumers: [],
      transports: [],
      ffmpegProc: null,
      _stopping: false,
    };
    this._bindSessionRouter(arn, session);
    this.activeRecordings.set(arn, session);
    // Crash recovery: same lease as the single-file path, registered once the
    // session is committed to activeRecordings and released by stopRecording.
    if (this.sessionRegistry && process.env.RECORDING_CRASH_RECOVERY_ENABLED === 'true') {
      this.sessionRegistry.register(recordingId, { arn, recordingId, startedAt }).catch(() => {});
    }

    // Wire each leg's exit handler so a leg dying mid-recording doesn't
    // silently leave a stale leg in the session (which would otherwise
    // get re-killed during stopRecording and noisily log SIGKILL).
    // Hoisted to a session method so promoteAdmission (mid-call legs
    // gated on first-RTP) attaches the same handler.
    session._wireLegExitLogger = (ls) => {
      if (!ls || !ls.proc) return;
      ls.proc.on('exit', (code, sig) => {
        if (!session._stopping && !ls._reaped) {
          log.info({ arn, recordingId, legId: ls.leg.legId, exitCode: code, signal: sig },
                   'leg ffmpeg exited mid-recording');
        }
      });
    };
    for (const ls of legSessions) session._wireLegExitLogger(ls);

    try {
      metrics.recordRecordingStarted(cfg.destination || 'local');
      metrics.setActiveRecordings(this.activeRecordings.size);
    } catch (_) {}
    log.info({ arn, recordingId, segDir, legCount: legSessions.length,
               destination: cfg.destination || 'local' }, 'per-peer recording started');

    if (this.webhookDispatcher) {
      this.webhookDispatcher.emit(arn, 'recording.started', {
        recordingId,
        startedAt: startedAt.toISOString(),
        destination: cfg.destination || 'local',
        legCount: legSessions.length,
      }).catch(() => {});
    }
    this._emitStateChange(arn, {
      isRecording: true,
      recordingId,
      startedAt: startedAt.toISOString(),
    });

    // v3.2 — first-RTP reaper for the STATIC startup cohort. The dynamic
    // (mid-call) cohort has gated ffmpeg-spawn on first-RTP since v3.1;
    // this path could not, because the legs must exist before the session
    // object the gate closes over does. So instead of gating the START we
    // reap AFTER: any startup leg that has received zero RTP by the same
    // deadline is a dead publisher's leftover producer, and its ffmpeg is
    // writing a file that will never contain a frame.
    this._armStaticCohortFirstRtpReaper(session);

    // R3 — dynamic leg lifecycle. New producers joining mid-recording
    // get their own leg; closed producers get SIGINT'd but their files
    // stay in perPeerOutputs for the compose step.
    this._wireProducerLifecycle(session);

    return session;
  }

  /**
   * v3.2 — reap startup-cohort legs that never received a packet.
   *
   * Sets `session._cancelStaticFirstRtpReaper`; stopRecording clears it
   * alongside _unwireProducerLifecycle so the timer never outlives the
   * session.
   *
   * Deliberately a REAP, not a pre-start gate: routing the startup cohort
   * through armFirstRtpGate would delay every tracks[] entry by up to the
   * full window even for healthy publishers, and would mean restructuring
   * a closure that is built after the session exists. Reaping costs one
   * doomed ffmpeg for the length of the window and nothing else — the leg
   * it kills was producing a 796-byte file either way.
   */
  _armStaticCohortFirstRtpReaper(session) {
    session._cancelStaticFirstRtpReaper = () => {};
    if (!Array.isArray(session.legSessions) || session.legSessions.length === 0) return;
    // Snapshot the startup cohort. Legs promoted later by the dynamic path
    // already passed their own first-RTP gate and must not be re-judged.
    const cohort = session.legSessions.slice();
    const timer = setTimeout(() => {
      if (session._stopping) return;
      for (const ls of cohort) {
        if (_legRtpPushed(ls) > 0) continue;               // publisher is alive
        const idx = session.legSessions.indexOf(ls);
        if (idx === -1) continue;                          // already gone
        session.legSessions.splice(idx, 1);
        const outIdx = session.perPeerOutputs.indexOf(ls.outFile);
        if (outIdx !== -1) session.perPeerOutputs.splice(outIdx, 1);
        if (Array.isArray(session.participantEvents)) {
          session.participantEvents = session.participantEvents.filter(
            (e) => e.legId !== ls.leg.legId);
        }
        ls._reaped = true;   // silences _wireLegExitLogger's mid-recording notice
        // Kill hard. SIGINT would make ffmpeg sit through its ~10s demux
        // timeout before flushing a moov onto a file with no frames — the
        // gentle path exists to preserve content, and there is none.
        try { ls.proc.kill('SIGKILL'); } catch (_) {}
        this._releaseLegAdmission(ls);
        for (const f of [ls.outFile, ls.sdpPath, ls.stderrLogPath]) {
          if (f) { try { fs.rmSync(f, { force: true }); } catch (_) {} }
        }
        try {
          const cm = require('../observability/cluster-metrics');
          cm.incRecordingDeadProducer && cm.incRecordingDeadProducer('no_first_rtp');
        } catch (_) {}
        log.warn({ arn: session.arn, recordingId: session.recordingId,
                   legId: ls.leg.legId, participantId: ls.leg.participantId,
                   videoProducerId: ls.leg.videoProducerId,
                   audioProducerId: ls.leg.audioProducerId,
                   timeoutMs: FIRST_RTP_TIMEOUT_MS },
                 'startup leg received no RTP within first-RTP window — reaping (publisher likely disconnected before recording started)');
      }
      if (session.legSessions.length === 0) {
        log.warn({ arn: session.arn, recordingId: session.recordingId },
                 'every startup leg reaped — recording will finalize with nothing playable');
      }
    }, FIRST_RTP_TIMEOUT_MS);
    if (typeof timer.unref === 'function') timer.unref();
    session._cancelStaticFirstRtpReaper = () => { try { clearTimeout(timer); } catch (_) {} };
  }

  /**
   * R3 — subscribe to roomManager producer add/close events for this arn
   * so the recording dynamically grows/shrinks with the room. Closes over
   * the session object; stores the detach fn on session._unwireProducerLifecycle
   * so stopRecording can unsubscribe before tearing down the legs.
   */
  _wireProducerLifecycle(session) {
    if (!this.roomManager || typeof this.roomManager.on !== 'function') {
      session._unwireProducerLifecycle = () => {};
      return;
    }
    // Pair-debounce state. WHIP publishers create `audio` and `video`
    // producers in quick succession (typically within a single
    // mediasoup-client transport's offer/answer round-trip). RoomManager
    // emits producerAdded for each one separately, so without this gate
    // we'd spawn TWO legs per mid-call participant — one video-only,
    // one audio-only. The video leg's mp4 has no audio stream;
    // selectComposeInputs synthesizes anullsrc to fill, producing a
    // silent grid. Bug observed on the demo's first multi-participant
    // recording: `peer_leg-002.mp4` ffprobed as video-only despite the
    // participant publishing both kinds.
    //
    // Hold the first kind's producerAdded for PAIR_WINDOW_MS. If the
    // matching kind arrives in time, spawn a single AV leg. Otherwise
    // fall through to a single-kind leg (audio-only or video-only is
    // still better than dropping the publisher entirely).
    //
    // Window sized for slow ICE: on a saturated local-dev kubectl
    // port-forward (5+ concurrent peers competing for TCP backlog) the
    // browser may publish video, then take 2–3s before its audio
    // producer's ICE finishes and emits producerAdded. The earlier
    // 1.5s window timed out, spawned a video-only leg, and by then the
    // held video producer had already been closed by the failing
    // reconnect — resulting in "dynamic leg spawn failed: Producer not
    // found". 5s comfortably covers that path while staying small
    // enough that genuinely single-kind publishers (audio-only,
    // screen-share-only) still get their leg promptly.
    const PAIR_WINDOW_MS = 5000;
    const pendingByParticipant = new Map();
    // participantId -> { firstKind, firstProducerId, timer }

    // v3.1 — first-RTP gate. RoomManager's `producerAdded` fires when
    // mediasoup accepts the producer's RTP parameters; it does NOT
    // require the publisher's ICE/DTLS to have completed nor any RTP
    // to have arrived. The earlier path spawned ffmpeg on that signal
    // and the result was 0-byte mp4s for every publisher whose
    // PeerConnection failed mid-handshake (visible in `tracks[]` as
    // phantom participants). Now we admit consumers in PAUSED state,
    // resume + arm Consumer.enableTraceEvent(['rtp']) (the same primitive
    // WHEP uses for session.first_media at whep.js:436-447), and only
    // spawn ffmpeg once the first packet is observed in transit. Dead
    // publishers reap after FIRST_RTP_TIMEOUT_MS — no mp4, no tracks[]
    // entry, no phantom presence in the v3 timeline.
    // (FIRST_RTP_TIMEOUT_MS is now a module constant — the static startup
    // cohort shares the same window. See its definition near the top.)
    // legId -> { admission, leg, timer, watchKind }
    // Distinct from pendingByParticipant — pair-debounce holds the
    // CONTROL-PLANE event for ~5s waiting for the matching kind; this
    // map holds the ADMITTED resources waiting for actual RTP.
    const admittedByLegId = new Map();

    const promoteAdmission = ({ legId, leg, admission, watchKind, admittedAt, firstRtpAt }) => {
      // Producer-lifecycle race: by the time we promote we may have
      // already started stopping. Bail clean.
      if (session._stopping) {
        this._releaseLegAdmission(admission);
        admittedByLegId.delete(legId);
        return;
      }
      // legId collision guard. spawnAvLeg always picks a fresh id from
      // legSessions.length, so this should never fire; defensive.
      if (session.legSessions.some((ls) => ls.leg.legId === legId)) {
        this._releaseLegAdmission(admission);
        admittedByLegId.delete(legId);
        return;
      }
      let ls;
      try {
        ls = this._startLegFfmpeg({
          arn: session.arn,
          recordingId: session.recordingId,
          leg,
          segDir: session.segDir,
          admission,
        });
      } catch (err) {
        this._releaseLegAdmission(admission);
        admittedByLegId.delete(legId);
        log.warn({ arn: session.arn, legId, participantId: leg.participantId, err: err.message },
                 'leg ffmpeg start failed after first-RTP');
        return;
      }
      // Carry forward both timestamps so finalize can distinguish a
      // slow-flowing publisher from a fast one (diagnostics) and so
      // the v3 timeline reflects actual presence not control-plane add.
      ls.admittedAt = admittedAt;
      ls.firstRtpAt = firstRtpAt;
      // Override the spawn timestamp so `_finalize` computes
      // startedAtMs from firstRtpAt (when RTP actually started flowing)
      // rather than from ffmpeg-spawn time. This is the v3-timeline-
      // accurate value.
      ls.startedAt = firstRtpAt;
      session.legSessions.push(ls);
      session.perPeerOutputs.push(ls.outFile);
      session._wireLegExitLogger && session._wireLegExitLogger(ls);
      admittedByLegId.delete(legId);
      if (Array.isArray(session.participantEvents)) {
        session.participantEvents.push({
          tsMs: Math.max(0, firstRtpAt - session.startedAt.getTime()),
          type: 'joined',
          legId,
          participantId: leg.participantId || null,
        });
      }
      log.info({ arn: session.arn, recordingId: session.recordingId, legId,
                 participantId: leg.participantId,
                 videoProducerId: leg.videoProducerId,
                 audioProducerId: leg.audioProducerId,
                 kind: leg.videoProducerId && leg.audioProducerId ? 'av' :
                       leg.videoProducerId ? 'video' : 'audio',
                 watchKind, admitToRtpMs: firstRtpAt - admittedAt },
               'leg promoted on first-RTP');
      try { metrics.recordRecordingStarted((session.config && session.config.destination) || 'local'); } catch (_) {}
    };

    const armFirstRtpGate = ({ legId, leg, admission }) => {
      const admittedAt = Date.now();
      // ADR-001 — the first-RTP signal is now bridge.stats().pushed,
      // not consumer.enableTraceEvent. The bridge is the canonical
      // packet-counter; polling its stats is disk-truth (a packet
      // actually arrived from mediasoup) rather than a mediasoup-side
      // trace event which can miss for older worker versions.
      const watchBridge = admission.videoBridge || admission.audioBridge || null;
      const watchKind = admission.videoBridge ? 'video' : 'audio';
      if (!watchBridge) {
        // No consumers admitted — defensive; should never happen
        // because admit returns at least one consumer if the leg has
        // a producer. Treat as already-promoted with no firstRtp signal.
        log.warn({ arn: session.arn, legId, participantId: leg.participantId },
                 'leg admitted with no consumers — promoting immediately');
        promoteAdmission({ legId, leg, admission, watchKind: null,
                           admittedAt, firstRtpAt: admittedAt });
        return;
      }
      let promoted = false;
      const promote = (reason) => {
        if (promoted) return;
        promoted = true;
        try { clearTimeout(timer); } catch (_) {}
        try { clearInterval(poller); } catch (_) {}
        promoteAdmission({ legId, leg, admission, watchKind,
                           admittedAt, firstRtpAt: Date.now() });
        log.debug({ arn: session.arn, legId, reason }, 'first-RTP signal');
      };
      // Start the bridges so consumer.on('rtp') handlers are wired.
      // Bridges send to ffmpeg's eventual port; until ffmpeg binds in
      // _startLegFfmpeg, packets land at a dead port and the kernel
      // drops them — fine, we only care about counting that they
      // arrived from mediasoup.
      if (admission.videoBridge) admission.videoBridge.start();
      if (admission.audioBridge) admission.audioBridge.start();
      // Resume the consumers so RTP actually starts flowing.
      setTimeout(() => {
        try { admission.videoConsumer && admission.videoConsumer.resume(); } catch (_) {}
        try { admission.audioConsumer && admission.audioConsumer.resume(); } catch (_) {}
        try { admission.videoConsumer && admission.videoConsumer.requestKeyFrame(); } catch (_) {}
      }, 50);
      // Poll bridge stats every 50ms looking for the first packet.
      // Cheap — at 50pps audio this triggers within one tick of first
      // RTP arrival, faster than the old trace-event path.
      const poller = setInterval(() => {
        try {
          if (watchBridge.stats().pushed > 0) promote('rtp-bridge-stats');
        } catch (_) {}
      }, 50);
      const timer = setTimeout(() => {
        if (promoted) return;
        promoted = true;  // block any late poll from racing
        try { clearInterval(poller); } catch (_) {}
        try { this._releaseLegAdmission(admission); } catch (_) {}
        admittedByLegId.delete(legId);
        try { require('../observability/cluster-metrics').incRecordingDeadProducer &&
              require('../observability/cluster-metrics').incRecordingDeadProducer('no_first_rtp'); } catch (_) {}
        log.warn({ arn: session.arn, recordingId: session.recordingId,
                   legId, participantId: leg.participantId,
                   videoProducerId: leg.videoProducerId,
                   audioProducerId: leg.audioProducerId,
                   timeoutMs: FIRST_RTP_TIMEOUT_MS },
                 'leg admitted but no RTP within first-RTP window — dropping');
      }, FIRST_RTP_TIMEOUT_MS);
      admittedByLegId.set(legId, { admission, leg, timer, watchKind });
    };

    // Leg ids come from a per-recording sequence (never reused: the file
    // is named after the id). Sessions built without one start after the
    // highest id already present.
    if (!Number.isInteger(session._legSeq)) {
      session._legSeq = Math.max(0, ...session.legSessions.map((ls) => {
        const m = /^leg-(\d+)$/.exec((ls && ls.leg && ls.leg.legId) || '');
        return m ? parseInt(m[1], 10) : 0;
      }));
    }
    if (!Array.isArray(session.participantsNotRecorded)) session.participantsNotRecorded = [];

    // Profile maxLegs: a participant who does not already hold a seat in
    // this recording is not recorded once the seats are taken. Seats held by
    // promoted legs (live or finished — someone who left and comes back
    // keeps theirs) and by admissions waiting on first RTP.
    const seatAvailable = (leg) => {
      const cap = session.maxLegs;
      if (!Number.isInteger(cap) || cap <= 0) return true;
      const seat = _recordingSeat(leg);
      const seats = new Set(session.legSessions.map((ls) => _recordingSeat(ls.leg)));
      for (const [, entry] of admittedByLegId) seats.add(_recordingSeat(entry.leg));
      return seats.has(seat) || seats.size < cap;
    };

    const spawnAvLeg = async ({ participantId, userId, tokenIdentity, videoProducerId, audioProducerId }) => {
      if (session._stopping) return;
      const candidate = { participantId: participantId || null, userId, videoProducerId, audioProducerId };
      if (!seatAvailable(candidate)) {
        _noteNotRecorded(session.participantsNotRecorded, candidate,
          Date.now() - session.startedAt.getTime(), session.maxLegs);
        log.warn({ arn: session.arn, recordingId: session.recordingId, participantId,
                   videoProducerId, audioProducerId, maxLegs: session.maxLegs },
                 'participant not recorded — recording profile maxLegs reached');
        return;
      }
      session._legSeq += 1;
      const leg = {
        legId: `leg-${String(session._legSeq).padStart(3, '0')}`,
        participantId: participantId || null,
        userId,
        ...tokenIdentity,
        videoProducerId,
        audioProducerId,
      };
      let admission;
      try {
        admission = await this._admitLegConsumers({ arn: session.arn, leg });
      } catch (err) {
        log.warn({ arn: session.arn, participantId, err: err.message }, 'dynamic leg admit failed');
        return;
      }
      log.info({ arn: session.arn, recordingId: session.recordingId, legId: leg.legId,
                 participantId, videoProducerId, audioProducerId,
                 kind: videoProducerId && audioProducerId ? 'av' :
                       videoProducerId ? 'video' : 'audio' },
               'leg admitted — awaiting first RTP');
      armFirstRtpGate({ legId: leg.legId, leg, admission });
    };

    // Expose the admission map so onRemoved + the _unwire teardown can
    // reap legs that died before first RTP (otherwise their timers
    // outlive the session).
    session._admittedByLegId = admittedByLegId;

    const onAdded = async (evt) => {
      if (!evt || evt.roomId !== session.arn) return;
      if (session._stopping) return;
      // Was this producer ALREADY part of an existing leg?
      const sameProducer = session.legSessions.some(
        (ls) => ls.leg.videoProducerId === evt.producerId
             || ls.leg.audioProducerId === evt.producerId,
      );
      if (sameProducer) return;
      // A NEW producer for a participant+kind that already has a leg is a
      // reconnect: the publisher came back (encoder restart, network blip,
      // page reload) and WHIP keys it under the same participantId — the
      // token's memberId. WHIP registers the new producer first and then
      // retires the old publisher (supersedeStalePublishers), so the old
      // leg is usually still live here; its producerRemoved finalizes it a
      // moment later. The participant gets a new leg in this same recording
      // (compose cuts any overlap so they stay one tile). These used to be
      // skipped as duplicates, so after a reconnect the participant vanished
      // from the rest of the recording.
      if (evt.participantId) {
        const priorLeg = session.legSessions.some(
          (ls) => ls.leg.participantId === evt.participantId
            && ((evt.kind === 'video' && ls.leg.videoProducerId) || (evt.kind === 'audio' && ls.leg.audioProducerId)),
        );
        let priorAdmission = false;
        for (const [, entry] of admittedByLegId) {
          if (entry.leg.participantId !== evt.participantId) continue;
          if ((evt.kind === 'video' && entry.leg.videoProducerId) || (evt.kind === 'audio' && entry.leg.audioProducerId)) {
            priorAdmission = true;
            break;
          }
        }
        if (priorLeg || priorAdmission) {
          log.info({ arn: session.arn, recordingId: session.recordingId,
                     participantId: evt.participantId, kind: evt.kind,
                     producerId: evt.producerId,
                     prior: priorLeg ? 'leg' : 'admission' },
                   'participant republished — new leg in the same recording');
        }
      }
      const kind = evt.kind;
      if (kind !== 'video' && kind !== 'audio') return;

      const pid = evt.participantId || null;
      const pending = pid && pendingByParticipant.get(pid);

      // First-kind: hold for PAIR_WINDOW_MS waiting for the matching kind.
      if (!pending) {
        if (!pid) {
          // No participantId — can't pair, spawn single-kind leg immediately.
          await spawnAvLeg({
            participantId: pid,
            userId: evt.userId,
            tokenIdentity: recordingTokenIdentity(evt),
            videoProducerId: kind === 'video' ? evt.producerId : null,
            audioProducerId: kind === 'audio' ? evt.producerId : null,
          });
          return;
        }
        // Screen-share producers (participantId `${basePid}:screen`) are
        // always published video-only — no audio peer will arrive to
        // close the pair. Without this bypass every mid-call screen-share
        // sits in pendingByParticipant for the full PAIR_WINDOW_MS (5s)
        // before the leg is admitted + resumed, so the first ~5s of
        // screen content is clipped from the recording head. The
        // sameProducer / sameSeat guards above already cover the
        // duplicate-producer reconnect path; this branch is only the
        // genuine first-screen-frame admit.
        if (pid.endsWith(':screen')) {
          await spawnAvLeg({
            participantId: pid,
            userId: evt.userId,
            tokenIdentity: recordingTokenIdentity(evt),
            videoProducerId: kind === 'video' ? evt.producerId : null,
            audioProducerId: kind === 'audio' ? evt.producerId : null,
          });
          return;
        }
        const timer = setTimeout(() => {
          const entry = pendingByParticipant.get(pid);
          if (!entry) return;
          pendingByParticipant.delete(pid);
          // Window expired — spawn what we have as a single-kind leg.
          log.warn({ arn: session.arn, recordingId: session.recordingId,
                     participantId: pid, firstKind: entry.firstKind,
                     timeoutMs: PAIR_WINDOW_MS },
                   'pair window expired — spawning single-kind leg');
          void spawnAvLeg({
            participantId: pid,
            userId: entry.userId,
            tokenIdentity: recordingTokenIdentity(entry),
            videoProducerId: entry.firstKind === 'video' ? entry.firstProducerId : null,
            audioProducerId: entry.firstKind === 'audio' ? entry.firstProducerId : null,
          });
        }, PAIR_WINDOW_MS);
        pendingByParticipant.set(pid, {
          firstKind: kind,
          userId: evt.userId,
          ...recordingTokenIdentity(evt),
          firstProducerId: evt.producerId,
          timer,
        });
        return;
      }

      // Second-kind arrived in time — clear timer and spawn one AV leg.
      if (pending.firstKind === kind) {
        // Same kind again within the window, a different producer (the
        // sameProducer guard above caught a repeat of the same one): the
        // participant republished before its first producer was paired.
        // The newer producer is the live one; hold it instead. The older
        // one's producerRemoved then matches nothing pending.
        log.info({ arn: session.arn, participantId: pid, kind,
                   replaced: pending.firstProducerId, producerId: evt.producerId },
                 'participant republished within the pair window — holding the newer producer');
        pending.firstProducerId = evt.producerId;
        if (evt.userId) pending.userId = evt.userId;
        return;
      }
      clearTimeout(pending.timer);
      pendingByParticipant.delete(pid);
      await spawnAvLeg({
        participantId: pid,
        userId: evt.userId || pending.userId,
        tokenIdentity: recordingTokenIdentity(evt, pending),
        videoProducerId: kind === 'video' ? evt.producerId : pending.firstProducerId,
        audioProducerId: kind === 'audio' ? evt.producerId : pending.firstProducerId,
      });
    };
    const onRemoved = (evt) => {
      if (!evt || evt.roomId !== session.arn) return;
      if (session._stopping) return;
      // First, check whether the dying producer is being held in the
      // pair-debounce window. If so, drop it — without this, the
      // PAIR_WINDOW_MS timer fires after the producer is already dead
      // and `_spawnLegFfmpeg` throws "Producer not found". Observed in
      // the wild when tab 5+ of a hangout fails ICE: the browser
      // publishes video, mediasoup emits producerAdded, we hold it,
      // then the failing peer connection tears the producer down
      // before the audio side arrives.
      if (evt.participantId) {
        const pending = pendingByParticipant.get(evt.participantId);
        if (pending && pending.firstProducerId === evt.producerId) {
          try { clearTimeout(pending.timer); } catch (_) {}
          pendingByParticipant.delete(evt.participantId);
          log.info({ arn: session.arn, recordingId: session.recordingId,
                     participantId: evt.participantId,
                     firstKind: pending.firstKind,
                     producerId: evt.producerId },
                   'held producer closed before AV pair completed — dropping pending entry');
          // No leg was ever created for this participant yet, so no
          // SIGINT / no `left` event in participantEvents — the
          // _onAdded path will get a fresh start when the participant
          // reconnects with a new producer ID.
          return;
        }
      }
      // v3.1 — admitted leg waiting on first RTP. Producer died before
      // any packet flowed. Reap the admission so it doesn't sit
      // burning a port reservation until the first-RTP timeout fires
      // (and then try to start ffmpeg against a dead producer).
      for (const [legId, entry] of admittedByLegId) {
        if (entry.leg.videoProducerId !== evt.producerId
         && entry.leg.audioProducerId !== evt.producerId) continue;
        try { clearTimeout(entry.timer); } catch (_) {}
        try { this._releaseLegAdmission(entry.admission); } catch (_) {}
        admittedByLegId.delete(legId);
        log.info({ arn: session.arn, recordingId: session.recordingId,
                   legId, participantId: entry.leg.participantId,
                   producerId: evt.producerId },
                 'admitted producer closed before first RTP — reaping admission');
        return;
      }
      const leg = session.legSessions.find(
        (ls) => ls.leg.videoProducerId === evt.producerId
             || ls.leg.audioProducerId === evt.producerId,
      );
      if (!leg) return;
      // SIGINT — ffmpeg writes the trailing moov and exits cleanly. The
      // peer file STAYS in perPeerOutputs so the final compose includes
      // every participant who was ever in the call.
      if (leg.proc && !leg.proc.killed && leg.proc.exitCode == null) {
        try { leg.proc.kill('SIGINT'); } catch (_) {}
        log.info({ arn: session.arn, recordingId: session.recordingId,
                   legId: leg.leg.legId, producerId: evt.producerId },
                 'leg finalized (producer closed)');
      }
      leg.finalized = true;
      // v3 timeline: stamp leave offset + end reason. Idempotent — only the
      // first kind to close stamps; the second kind's event finds endedAt
      // already set. participantId-deduped leg sessions also stamp once.
      if (leg.endedAt == null) {
        leg.endedAt = Date.now();
        leg.endReason = 'producer-closed';
        if (Array.isArray(session.participantEvents)) {
          session.participantEvents.push({
            tsMs: Math.max(0, leg.endedAt - session.startedAt.getTime()),
            type: 'left',
            legId: leg.leg.legId,
            participantId: leg.leg.participantId || null,
          });
        }
      }
    };
    this.roomManager.on('producerAdded', onAdded);
    this.roomManager.on('producerRemoved', onRemoved);
    // Also catch cross-pod producers fanned-out mid-recording via
    // MeshPipeManager. The wire format of producerPiped / producerUnpiped
    // matches RoomManager's producerAdded / producerRemoved
    // ({ roomId, participantId, producerId, kind, ... }) so the same
    // handlers consume both. Without this hook, producers piped to
    // this pod AFTER recording-start are silently absent from the leg
    // set — RecordingManager's startup sweep only reads pipedProducers
    // once. See screen-share-fanout follow-up sweep 2026-06-04. Guarded
    // because not every test rig wires meshPipeManager.
    const meshPipe = this.meshPipeManager;
    if (meshPipe && typeof meshPipe.on === 'function') {
      meshPipe.on('producerPiped', onAdded);
      meshPipe.on('producerUnpiped', onRemoved);
    }
    session._unwireProducerLifecycle = () => {
      try { this.roomManager.off('producerAdded', onAdded); } catch (_) {}
      try { this.roomManager.off('producerRemoved', onRemoved); } catch (_) {}
      if (meshPipe && typeof meshPipe.off === 'function') {
        try { meshPipe.off('producerPiped', onAdded); } catch (_) {}
        try { meshPipe.off('producerUnpiped', onRemoved); } catch (_) {}
      }
      // Flush pair-debounce timers.
      for (const [, entry] of pendingByParticipant) {
        try { clearTimeout(entry.timer); } catch (_) {}
      }
      pendingByParticipant.clear();
      // Flush first-RTP admissions — the recording is stopping, so any
      // leg still waiting on first-RTP must be torn down (consumers
      // closed, port reservations released) rather than left dangling.
      // No mp4 was ever created so nothing to `tracks[]`-emit.
      for (const [, entry] of admittedByLegId) {
        try { clearTimeout(entry.timer); } catch (_) {}
        try { this._releaseLegAdmission(entry.admission); } catch (_) {}
      }
      admittedByLegId.clear();
    };
  }

  // ───────────────────────────── compose-grid (on-demand) ─────────────────────
  //
  // Asynchronously composes a recording's per-peer leg files
  // (peer_leg-NNN.mp4) into a single Google-Meet-style grid composed.mp4.
  // Robust against empty, truncated, or mismatched legs — the kept set is
  // probed with ffprobe and only legs with usable video AND/OR audio enter
  // the xstack. The hot-path POST /:arn/recordings/:recordingId/compose
  // endpoint kicks off `runComposeJob` in the background under a Redis
  // lock keyed on `(arn, recordingId)` so two pods can never race on the
  // same recording.

  // The exact ffmpeg argv this code emits, for one input file, is:
  //   ffmpeg -y -fflags +genpts+discardcorrupt -err_detect ignore_err \
  //     -threads 2 -i <file> -filter_complex \
  //     '[0:v]setpts=PTS-STARTPTS,scale=640:360:force_original_aspect_ratio=decrease,
  //      pad=640:360:(ow-iw)/2:(oh-ih)/2,fps=30,setsar=1[vout];
  //      [0:a]asetpts=PTS-STARTPTS,dynaudnorm=f=200:g=5[aout]' \
  //     -map [vout] -map [aout] -c:v libx264 -preset veryfast -crf 22 \
  //     -g 60 -pix_fmt yuv420p -c:a aac -b:a 128k -ar 48000 \
  //     -max_muxing_queue_size 1024 -movflags +faststart <output>
  //
  // For N>=2 inputs an xstack with the same per-input scale chain is
  // emitted plus amix=duration=longest:dropout_transition=2:normalize=0,
  // followed by dynaudnorm.

  // Pure: pick grid dimensions for N tiles. v3 segmented-compose uses
  // layoutFor() from composeLayout.js (which encodes the centered-3rd-
  // tile case); this is kept for the static fallback path
  // (buildRefinedComposeArgv).
  _composeGridDims(n) {
    if (n <= 1) return { cols: 1, rows: 1 };
    if (n === 2) return { cols: 2, rows: 1 };
    if (n <= 4) return { cols: 2, rows: 2 };
    if (n <= 6) return { cols: 3, rows: 2 };
    if (n <= 9) return { cols: 3, rows: 3 };
    return { cols: 4, rows: Math.ceil(n / 4) };
  }

  // ───────── v3 segment-and-concat builders ─────────
  //
  // Three small builders feed runComposeJob's windowed pipeline:
  //   _composeWindowVideoArgv  — one window of video, no audio
  //   _composeAudioMixArgv     — full-timeline audio with adelay/amix
  //   _composeConcatMuxArgv    — concat-demuxer + audio mux into final mp4
  //
  // The windowed pipeline is selected when the recording carries a v3
  // `timeline` block (real or synthesized via deriveTimeline). Otherwise
  // runComposeJob falls back to buildRefinedComposeArgv (static N×N
  // grid covering the whole recording).

  /**
   * Build argv for a single video-only window. `legsInWindow` is the
   * subset of compose-leg specs active during the window:
   *   { legId, file, legOffsetInFileMs, hasVideo, synthetic? }
   *
   * Uses `layoutFor(N)` so a 3-leg window renders 2-top + 1-bottom-centered
   * instead of the green-4th-cell 2×2.
   *
   * Pre-input `-ss <legOffsetInFileSec>` per leg is fast-seek — ffmpeg
   * decodes from the keyframe before the seek point, so the first frame
   * of the window is exact-to-PTS even when the leg started mid-keyframe.
   *
   * Video-only (no -map for audio) so concat-demuxer doesn't have to deal
   * with AAC frame-boundary alignment at window cuts.
   */
  _composeWindowVideoArgv({ legsInWindow, windowDurMs, outputFile, options = {} }) {
    if (!Array.isArray(legsInWindow) || legsInWindow.length === 0) {
      throw new Error('_composeWindowVideoArgv: legsInWindow must be non-empty');
    }
    const { layoutFor, xstackLayoutToken } = require('./composeLayout');
    const tileW = options.tileW || 640;
    const tileH = options.tileH || 360;
    const fps = options.fps || 30;
    const windowDurSec = Math.max(0.05, windowDurMs / 1000);
    const n = legsInWindow.length;
    const layout = layoutFor(n);
    const canvasW = layout.cols * tileW;
    const canvasH = layout.rows * tileH;

    const preInput = [
      '-y',
      '-fflags', '+genpts+discardcorrupt',
      '-err_detect', 'ignore_err',
      '-threads', '2',
    ];

    const inputArgs = [];
    const filterParts = [];
    const videoLabels = [];

    legsInWindow.forEach((leg, i) => {
      if (leg.synthetic === 'video' || !leg.hasVideo) {
        // No video on this leg — pad the cell with a solid color so the
        // tile is visibly distinct from a corrupted/missing leg.
        inputArgs.push(
          '-f', 'lavfi',
          '-i', `color=c=0x202428:s=${tileW}x${tileH}:r=${fps}:d=${windowDurSec.toFixed(3)}`,
        );
      } else {
        const offsetSec = Math.max(0, (leg.legOffsetInFileMs || 0) / 1000);
        // Fast-seek before -i: ffmpeg seeks the input demuxer, much
        // cheaper than the accurate `-ss` after -i (which decodes from
        // start). Good enough for our presence-window granularity.
        inputArgs.push('-ss', offsetSec.toFixed(3));
        inputArgs.push('-t', windowDurSec.toFixed(3));
        inputArgs.push('-i', leg.file);
      }
      filterParts.push(
        `[${i}:v]setpts=PTS-STARTPTS,` +
        `scale=${tileW}:${tileH}:force_original_aspect_ratio=decrease,` +
        `pad=${tileW}:${tileH}:(ow-iw)/2:(oh-ih)/2,` +
        `fps=${fps},setsar=1[v${i}]`,
      );
      videoLabels.push(`[v${i}]`);
    });

    // Single-tile window: skip xstack, just output the lone tile.
    if (videoLabels.length === 1) {
      filterParts.push(`${videoLabels[0]}null[vout]`);
    } else {
      const layoutToken = xstackLayoutToken(layout, tileW, tileH);
      filterParts.push(
        `${videoLabels.join('')}xstack=inputs=${videoLabels.length}:` +
        `layout=${layoutToken}:fill=black[vraw]`,
      );
      // For the 3-tile centered case, the canvas size is cols*tileW × rows*tileH
      // but the centered tile pushes the bottom edge to canvasH. Pad explicitly
      // so all windows have the same canvas (concat requires SPS uniformity).
      filterParts.push(`[vraw]pad=${canvasW}:${canvasH}:0:0:color=black[vout]`);
    }

    return [
      ...preInput,
      ...inputArgs,
      '-filter_complex', filterParts.join(';'),
      '-map', '[vout]',
      '-an',
      '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22',
      '-g', '60', '-pix_fmt', 'yuv420p', '-profile:v', 'main',
      '-max_muxing_queue_size', '1024',
      '-f', 'mp4',
      outputFile,
    ];
  }

  /**
   * Build argv for the recording-wide audio mix. Each leg's audio is
   * delayed by its `startedAtMs` so it lands at the right point in the
   * timeline, then amix'd. Single pass, no segmentation — keeps AAC
   * frames intact and avoids click artifacts at window boundaries.
   *
   * legs: [{ file, hasAudio, synthetic?, startedAtMs, endedAtMs }]
   * recordingDurationMs: total timeline length (clamps `-t` and amix dur)
   */
  _composeAudioMixArgv({ legs, recordingDurationMs, outputFile }) {
    if (!Array.isArray(legs) || legs.length === 0) {
      throw new Error('_composeAudioMixArgv: legs must be non-empty');
    }
    const durSec = Math.max(0.1, recordingDurationMs / 1000);
    const inputArgs = [];
    const audioLabels = [];
    const filterParts = [];

    legs.forEach((leg, i) => {
      if (leg.synthetic === 'audio' || !leg.hasAudio) {
        inputArgs.push('-f', 'lavfi', '-i', `anullsrc=r=48000:cl=stereo:d=${durSec.toFixed(3)}`);
      } else {
        inputArgs.push('-i', leg.file);
      }
      const delayMs = Math.max(0, leg.startedAtMs | 0);
      // audioDurationMs: the leg's audio is cut there (a reconnected
      // participant's earlier leg, overlapped by their next one).
      const trim = Number.isFinite(leg.audioDurationMs)
        ? `atrim=end=${(Math.max(0, leg.audioDurationMs) / 1000).toFixed(3)},` : '';
      filterParts.push(
        `[${i}:a]asetpts=PTS-STARTPTS,${trim}adelay=${delayMs}|${delayMs}[a${i}]`,
      );
      audioLabels.push(`[a${i}]`);
    });

    if (audioLabels.length === 1) {
      filterParts.push(`${audioLabels[0]}dynaudnorm=f=200:g=5[aout]`);
    } else {
      filterParts.push(
        `${audioLabels.join('')}amix=inputs=${audioLabels.length}:` +
        `duration=longest:dropout_transition=2:normalize=0,` +
        `dynaudnorm=f=200:g=5[aout]`,
      );
    }

    return [
      '-y',
      '-fflags', '+genpts+discardcorrupt',
      '-err_detect', 'ignore_err',
      '-threads', '2',
      ...inputArgs,
      '-filter_complex', filterParts.join(';'),
      '-map', '[aout]',
      '-t', durSec.toFixed(3),
      '-c:a', 'aac', '-b:a', '128k', '-ar', '48000',
      '-f', 'mp4',
      outputFile,
    ];
  }

  /**
   * Build argv for the final concat-demuxer + audio mux pass. Video
   * concatenated with `-c copy` (no re-encode) + audio copied in from
   * the recording-wide mix. `-map 0:v:0 -map 1:a:0` is explicit so the
   * concat demuxer never sees the audio stream (which would otherwise
   * confuse it with empty audio tracks per video window).
   */
  _composeConcatMuxArgv({ concatListFile, audioFile, outputFile }) {
    return [
      '-y',
      '-f', 'concat',
      '-safe', '0',
      '-i', concatListFile,
      '-i', audioFile,
      '-map', '0:v:0',
      '-map', '1:a:0',
      '-c:v', 'copy',
      '-c:a', 'copy',
      '-movflags', '+faststart',
      '-shortest',
      '-f', 'mp4',
      outputFile,
    ];
  }

  /**
   * Build the refined ffmpeg argv for the on-demand compose path. Used
   * only when v3 timeline data is absent (legacy recordings). The
   * primary path is _buildWindowedComposePlan.
   *
   * Notable choices:
   *   - PTS reset per-input (setpts=PTS-STARTPTS / asetpts=PTS-STARTPTS),
   *     so a leg that joined the call late doesn't shove its tile to the
   *     end of the timeline.
   *   - `-fflags +genpts+discardcorrupt -err_detect ignore_err` — survives
   *     a truncated trailing fragment in any input (peer_leg-NNN.mp4 that
   *     ffmpeg never got a chance to finalize).
   *   - amix `duration=longest:dropout_transition=2:normalize=0` +
   *     dynaudnorm — handles legs of unequal length (audio-only joiner
   *     leaving mid-call) without dropping the mix at the shortest leg.
   *   - Tile size 640×360 (vs 480×270) — high enough to keep faces
   *     legible at 2x2 / 3x2 grids on a 1080p export.
   *
   * keptInputs: [{ legId, file, hasVideo, hasAudio, durationMs, synthetic? }]
   * options:    { tileW=640, tileH=360, fps=30 }
   */
  buildRefinedComposeArgv(keptInputs, outputFile, options = {}) {
    if (!Array.isArray(keptInputs) || keptInputs.length === 0) {
      throw new Error('buildRefinedComposeArgv: keptInputs must be non-empty');
    }
    const tileW = options.tileW || 640;
    const tileH = options.tileH || 360;
    const fps = options.fps || 30;
    const n = keptInputs.length;
    const { cols, rows } = this._composeGridDims(n);

    // Pre-input flags — survive truncated trailing fragments + cap thread fanout.
    const preInput = [
      '-y',
      '-fflags', '+genpts+discardcorrupt',
      '-err_detect', 'ignore_err',
      '-threads', '2',
    ];

    // Per-input -i list (real file or synthetic anullsrc / color=black
    // when the leg is audio-only or video-only). Synthetic legs use
    // lavfi inputs and inherit the kept leg's longest duration as the
    // implicit ceiling via amix duration=longest.
    const inputArgs = [];
    const videoLabels = [];
    const audioLabels = [];
    keptInputs.forEach((leg) => {
      if (leg.synthetic === 'video') {
        // video-missing leg: synthesize a black tile with the leg's audio.
        inputArgs.push('-f', 'lavfi', '-i', `color=c=black:s=${tileW}x${tileH}:r=${fps}`);
        inputArgs.push('-i', leg.file);
        // Real input is at offset (idx*2)+1; synthetic black is at (idx*2).
      } else if (leg.synthetic === 'audio') {
        inputArgs.push('-i', leg.file);
        inputArgs.push('-f', 'lavfi', '-i', 'anullsrc=r=48000:cl=stereo');
      } else {
        inputArgs.push('-i', leg.file);
      }
    });

    // Build filter_complex. We track an absolute input index because
    // synthetic legs consume two -i slots.
    const filterParts = [];
    let inputIdx = 0;
    keptInputs.forEach((leg, i) => {
      let videoStream, audioStream;
      if (leg.synthetic === 'video') {
        videoStream = `${inputIdx}:v`;
        audioStream = `${inputIdx + 1}:a`;
        inputIdx += 2;
      } else if (leg.synthetic === 'audio') {
        videoStream = `${inputIdx}:v`;
        audioStream = `${inputIdx + 1}:a`;
        inputIdx += 2;
      } else {
        videoStream = leg.hasVideo ? `${inputIdx}:v` : null;
        audioStream = leg.hasAudio ? `${inputIdx}:a` : null;
        inputIdx += 1;
      }
      if (videoStream) {
        filterParts.push(
          `[${videoStream}]setpts=PTS-STARTPTS,` +
          `scale=${tileW}:${tileH}:force_original_aspect_ratio=decrease,` +
          `pad=${tileW}:${tileH}:(ow-iw)/2:(oh-ih)/2,` +
          `fps=${fps},setsar=1[v${i}]`
        );
        videoLabels.push(`[v${i}]`);
      }
      if (audioStream) {
        filterParts.push(`[${audioStream}]asetpts=PTS-STARTPTS[a${i}]`);
        audioLabels.push(`[a${i}]`);
      }
    });

    // Compose video graph.
    const mapArgs = [];
    if (videoLabels.length === 1) {
      // Single-video degenerate path — output the lone scaled tile.
      filterParts.push(`${videoLabels[0]}null[vout]`);
      mapArgs.push('-map', '[vout]');
    } else if (videoLabels.length >= 2) {
      const layoutCells = [];
      for (let i = 0; i < videoLabels.length; i++) {
        const r = Math.floor(i / cols);
        const c = i % cols;
        layoutCells.push(`${c * tileW}_${r * tileH}`);
      }
      filterParts.push(
        `${videoLabels.join('')}xstack=inputs=${videoLabels.length}:` +
        `layout=${layoutCells.join('|')}:fill=black[vout]`
      );
      mapArgs.push('-map', '[vout]');
    }
    // Audio graph: amix all (or pass-through when only one).
    if (audioLabels.length === 1) {
      filterParts.push(`${audioLabels[0]}dynaudnorm=f=200:g=5[aout]`);
      mapArgs.push('-map', '[aout]');
    } else if (audioLabels.length >= 2) {
      filterParts.push(
        `${audioLabels.join('')}amix=inputs=${audioLabels.length}:` +
        `duration=longest:dropout_transition=2:normalize=0,` +
        `dynaudnorm=f=200:g=5[aout]`
      );
      mapArgs.push('-map', '[aout]');
    }

    const argv = [
      ...preInput,
      ...inputArgs,
      '-filter_complex', filterParts.join(';'),
      ...mapArgs,
    ];
    if (videoLabels.length > 0) {
      argv.push(
        '-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22',
        '-g', '60', '-pix_fmt', 'yuv420p',
      );
    }
    if (audioLabels.length > 0) {
      argv.push('-c:a', 'aac', '-b:a', '128k', '-ar', '48000');
    }
    // `-f mp4` is REQUIRED: outputFile is composed.mp4.tmp-<jobId> (atomic
    // write before the rename). The `.tmp-<jobId>` extension defeats
    // ffmpeg's filename-based muxer inference, producing
    //   Unable to choose an output format for '<file>'; use a standard
    //   extension for the filename or specify the format manually.
    // and exit code 234. Same flag the recording-leg spawn uses
    // (lines 706-707, 1775-1776).
    argv.push(
      '-max_muxing_queue_size', '1024',
      '-movflags', '+faststart',
      '-f', 'mp4',
      outputFile,
    );
    return { argv, cols, rows, videoCount: videoLabels.length, audioCount: audioLabels.length };
  }

  /**
   * Pure-ish triage of the per-peer candidate list. Each candidate has
   * `{ legId, file, participantId?, integrity? }`. ffprobes each file
   * (via the injected `probeFn` for tests) and bucket-sorts:
   *
   *   kept             — has video AND/OR audio + size > 0 + dur >= minDur
   *   skipped          — missing / 0-byte / no media / synthesizable-but-disabled
   *   repairCandidates — present but probe failed (likely truncated)
   *
   * For mismatched legs (video-only or audio-only), we synthesize the
   * missing side with a black tile / silent anullsrc so the leg can
   * still join the grid. The synthetic flag is propagated to the argv
   * builder.
   */
  async selectComposeInputs(candidates, { minLegDurationMs = 500, probeFn } = {}) {
    const probe = probeFn || (async (file) => {
      const { probeMp4 } = require('./integrityProbe');
      return probeMp4({ file });
    });
    const kept = [];
    const skipped = [];
    const repairCandidates = [];
    for (const c of (candidates || [])) {
      if (!c || !c.file) {
        skipped.push({ legId: c && c.legId, reason: 'no file path' });
        continue;
      }
      let st;
      try { st = fs.statSync(c.file); } catch (_) {
        skipped.push({ legId: c.legId, reason: 'missing' });
        continue;
      }
      if (!st || st.size === 0) {
        skipped.push({ legId: c.legId, reason: 'empty (0 bytes)' });
        continue;
      }
      // eslint-disable-next-line no-await-in-loop
      const p = await probe(c.file);
      if (!p || !p.ok) {
        // Probe failed — bytes on disk but ffprobe choked. Worth a repair pass.
        repairCandidates.push({ legId: c.legId, file: c.file, reason: (p && p.error) || 'probe failed' });
        continue;
      }
      if (!p.hasVideo && !p.hasAudio) {
        skipped.push({ legId: c.legId, reason: 'no media streams' });
        continue;
      }
      const dur = typeof p.durationMs === 'number' ? p.durationMs : 0;
      if (dur < minLegDurationMs) {
        skipped.push({ legId: c.legId, reason: `duration ${dur}ms < ${minLegDurationMs}ms` });
        continue;
      }
      let synthetic = null;
      if (!p.hasVideo) synthetic = 'video';   // synthesize black tile
      else if (!p.hasAudio) synthetic = 'audio'; // synthesize silent audio
      kept.push({
        legId: c.legId,
        file: c.file,
        participantId: c.participantId || null,
        hasVideo: p.hasVideo,
        hasAudio: p.hasAudio,
        durationMs: dur,
        codecVideo: p.codecVideo,
        codecAudio: p.codecAudio,
        synthetic,
      });
    }
    return { kept, skipped, repairCandidates };
  }

  // Update a compose-job record in Redis + local cache. Best-effort —
  // a Redis transient should not crash the job.
  async _composeJobWrite(jobId, mutation) {
    const cached = this._composeJobs.get(jobId) || {};
    const next = { ...cached, ...mutation, updatedAt: Date.now() };
    this._composeJobs.set(jobId, next);
    const redis = this.channelStore && this.channelStore.redis;
    if (redis && redis.connected && redis.client) {
      try {
        const ttl = 3600;
        const setArgs = ['compose-job:' + jobId, JSON.stringify(next)];
        // node-redis v4 — set(key, value, { EX: 3600 })
        await redis.client.set(setArgs[0], setArgs[1], { EX: ttl });
      } catch (err) {
        log.warn({ jobId, err: err.message }, 'compose-job write failed');
      }
    }
    return next;
  }

  async _composeJobRead(jobId) {
    const cached = this._composeJobs.get(jobId);
    if (cached) return cached;
    const redis = this.channelStore && this.channelStore.redis;
    if (!redis || !redis.connected || !redis.client) return null;
    try {
      const raw = await redis.client.get('compose-job:' + jobId);
      if (!raw) return null;
      const parsed = JSON.parse(raw);
      this._composeJobs.set(jobId, parsed);
      return parsed;
    } catch (err) {
      log.warn({ jobId, err: err.message }, 'compose-job read failed');
      return null;
    }
  }

  // Public getter used by the GET endpoint.
  async getComposeJob(jobId) { return this._composeJobRead(jobId); }

  // Returns the currently-running compose jobId for (arn, recordingId),
  // or null. Used by POST to dedupe in-flight requests.
  async getInflightComposeJobId(arn, recordingId) {
    const redis = this.channelStore && this.channelStore.redis;
    if (!redis || !redis.connected || !redis.client) return null;
    try {
      const v = await redis.client.get(`compose-job:byrec:${arn}:${recordingId}`);
      return v || null;
    } catch (_) { return null; }
  }

  /**
   * Persist the composed.mp4 metadata onto the recording record. Modeled
   * on markRecordingIntegrity (Redis list lSet + on-disk record.json
   * rewrite). composeStatus is one of 'ok' | 'failed' | 'skipped' |
   * 'degraded'. Returns true on successful Redis update.
   */
  async updateComposedSegment(arn, recordingId, composedSegment, composeStatus, report, segDirHint = null) {
    if (!recordingId) return false;
    const valid = composeStatus === 'ok' || composeStatus === 'failed'
      || composeStatus === 'skipped' || composeStatus === 'degraded';
    if (!valid) return false;
    let updated = false;
    // Track whether the Redis pass already rewrote record.json, so the
    // disk fallback below doesn't do it twice.
    let diskWritten = false;
    const redis = this.channelStore && this.channelStore.redis;
    if (redis && redis.connected) {
      try {
        const items = await redis.client.lRange(`recordings:${arn}`, 0, -1);
        for (let i = 0; i < items.length; i++) {
          let rec;
          try { rec = JSON.parse(items[i]); } catch { continue; }
          if (rec && rec.recordingId === recordingId) {
            if (composedSegment) rec.composedSegment = composedSegment;
            rec.composeStatus = composeStatus;
            if (report) rec.composeReport = report;
            rec.composeUpdatedAt = new Date().toISOString();
            try {
              await redis.client.lSet(`recordings:${arn}`, i, JSON.stringify(rec));
              updated = true;
            } catch (err) {
              log.warn({ arn, recordingId, err: err.message }, 'composedSegment LSET failed');
            }
            if (rec.path) {
              try {
                fs.writeFileSync(path.join(rec.path, 'record.json'), JSON.stringify(rec));
                diskWritten = true;
              } catch (_) {}
            }
            break;
          }
        }
      } catch (err) {
        log.error({ arn, recordingId, err: err.message }, 'updateComposedSegment read failed');
      }
    }

    // Filesystem fallback. Redis is a cache here, not the source of truth —
    // it is capped (LVS_RECORDING_LIST_MAX_ENTRIES) and wiped by any Redis
    // restart, while record.json on disk is permanent and is what
    // listRecordings() falls back to. Without this, a compose that finished
    // after the Redis entry aged out silently left composeStatus stuck at
    // 'queued' on disk forever — exactly the stranded-queued symptom.
    if (!diskWritten) {
      const dir = segDirHint || this.recordingDir(arn, recordingId);
      const jsonPath = path.join(dir, 'record.json');
      try {
        const rec = JSON.parse(fs.readFileSync(jsonPath, 'utf8'));
        if (rec && rec.recordingId === recordingId) {
          if (composedSegment) rec.composedSegment = composedSegment;
          rec.composeStatus = composeStatus;
          if (report) rec.composeReport = report;
          rec.composeUpdatedAt = new Date().toISOString();
          fs.writeFileSync(jsonPath, JSON.stringify(rec));
          updated = true;
        }
      } catch (_) { /* no on-disk record — nothing more we can do */ }
    }
    return updated;
  }

  /**
   * Absolute path to a recording's segment directory on this node.
   * `<outputDir>/<arnSafe>/<recordingId>` — the same layout
   * _startFfmpeg writes and the segment-serving route reads.
   */
  recordingDir(arn, recordingId) {
    return path.join(this.outputDir, arnSafe(arn), recordingId);
  }

  // ffprobe integrity grade of finalized files (integrityProbe.probeAll).
  // A method so tests can stand in for ffprobe.
  _probeIntegrity(files) {
    return probeAll(files);
  }

  // Probe the freshly-built composed.mp4 for its real duration. Used to
  // detect degraded outputs (where ffmpeg "succeeded" but the trailing
  // moof is truncated and the played-back file is half the expected len).
  async _probeComposedDurationMs(file) {
    try {
      const { probeMp4 } = require('./integrityProbe');
      const p = await probeMp4({ file });
      if (p && p.ok && typeof p.durationMs === 'number') return p.durationMs;
    } catch (_) {}
    return null;
  }

  /**
   * Acquire the per-(arn,recordingId) compose lock via Redis SET NX EX.
   * Returns { token, release(), renew() } on success, null on contention.
   * token is a uuid fence so the release Lua compare-and-deletes only
   * its own key (no risk of releasing a successor's lock after a TTL
   * expiry).
   *
   * The lock is renewed every ttl/3 while it is held (compare-and-expire on
   * the token), so a compose that runs past the TTL cannot lose it mid-run
   * and be started a second time. release() stops the renewal; a renewal
   * that finds the key no longer holds our token stops too and sets
   * `lost = true`. The renewal timer is unref'd.
   */
  async _acquireComposeLock(arn, recordingId, ttlSec = 300, { renewEveryMs } = {}) {
    const redis = this.channelStore && this.channelStore.redis;
    if (!redis || !redis.connected || !redis.client) {
      // No Redis → treat as solo pod with no lock. Best-effort.
      return { token: crypto.randomBytes(8).toString('hex'), lost: false, release: async () => {}, renew: async () => true };
    }
    const token = crypto.randomBytes(16).toString('hex');
    const key = `compose-lock:${arn}:${recordingId}`;
    let acquired;
    try {
      // node-redis v4: set(key, value, { NX: true, EX: ttlSec }).
      acquired = await redis.client.set(key, token, { NX: true, EX: ttlSec });
    } catch (err) {
      log.warn({ arn, recordingId, err: err.message }, 'compose-lock acquire failed');
      return null;
    }
    if (!acquired) return null;
    let timer = null;
    const stopRenewing = () => { if (timer) { clearInterval(timer); timer = null; } };
    const lock = {
      token,
      lost: false,
      async renew() {
        if (typeof redis.client.eval !== 'function') return true;
        const script = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('EXPIRE', KEYS[1], ARGV[2]) else return 0 end";
        let reply;
        try {
          reply = await redis.client.eval(script, { keys: [key], arguments: [token, String(ttlSec)] });
        } catch (err) {
          // Transient (Redis blip): the key keeps its TTL; try again next tick.
          log.warn({ arn, recordingId, err: err.message }, 'compose-lock renew failed');
          return true;
        }
        if (Number(reply) === 1) return true;
        lock.lost = true;
        stopRenewing();
        log.warn({ arn, recordingId }, 'compose-lock lost — another holder owns it now; renewal stopped');
        return false;
      },
      async release() {
        stopRenewing();
        // Compare-and-delete Lua so a stale TTL-expired token doesn't
        // release the next holder's lock.
        const script = "if redis.call('GET', KEYS[1]) == ARGV[1] then return redis.call('DEL', KEYS[1]) else return 0 end";
        try {
          if (typeof redis.client.eval === 'function') {
            await redis.client.eval(script, { keys: [key], arguments: [token] });
          } else {
            // Fallback for clients without eval — best-effort delete.
            await redis.client.del(key);
          }
        } catch (_) {}
      },
    };
    const every = Number.isFinite(renewEveryMs) && renewEveryMs > 0
      ? renewEveryMs
      : Math.max(1000, Math.floor((ttlSec * 1000) / 3));
    timer = setInterval(() => { lock.renew().catch(() => {}); }, every);
    if (timer.unref) timer.unref();
    return lock;
  }

  /**
   * v3 segment-and-concat orchestrator. Builds a plan: a list of window
   * video-only ffmpeg commands + one audio-mix command + a final
   * concat-mux command. Returned `prepass(spawnImpl)` runs the
   * windows-and-audio commands (sequentially — they're CPU-bound, not
   * I/O-bound, and parallelizing would just thrash the encoder). The
   * `finalArgv` is the concat-mux argv, which runComposeJob spawns
   * itself so its existing progress/exit-handling stays uniform.
   *
   * Inputs:
   *   kept     — [{ legId, file, hasVideo, hasAudio, synthetic, durationMs }]
   *   tracks   — record.tracks[] (carries startedAtMs/endedAtMs per legId)
   *   recordingDurationMs — total recording duration
   *   segDir   — where to write window-NNN.mp4 + audio.mp4 + list.txt
   *   composedTmp — where the final concat-mux should write
   */
  _buildWindowedComposePlan({ kept, tracks, recordingDurationMs, segDir, composedTmp, jobId }) {
    const { computePresenceWindows, layoutFor, projectLegs, separateParticipantLegs } = require('./composeLayout');

    // Index kept-legs by legId for fast lookup.
    const keptById = new Map();
    for (const k of kept) keptById.set(k.legId, k);

    // Project tracks → leg specs the presence-window walker needs.
    // Skip tracks whose leg wasn't kept by triage. A participant who
    // reconnected has several legs; where they overlap the earlier one is
    // cut so the participant is one tile at a time (and one voice).
    const legSpecs = separateParticipantLegs(projectLegs(tracks, recordingDurationMs)
      .filter((spec) => keptById.has(spec.legId)));

    // Anchor: every leg's startedAtMs must be the offset into THIS
    // recording. We compute presence windows, then for each window each
    // active leg's seek offset into its own file is
    //   max(0, window.startMs - leg.startedAtMs)
    const windows = computePresenceWindows(legSpecs, recordingDurationMs);
    if (windows.length === 0) {
      // No active windows — caller should have caught the empty-kept case.
      // Defensive: fall back to single-window across the whole recording.
      windows.push({
        startMs: 0,
        endMs: recordingDurationMs,
        activeLegIds: kept.map((k) => k.legId),
      });
    }

    // Cap layout dims at the largest window's tile count so callers know
    // the canvas size up-front.
    let maxN = 1;
    for (const w of windows) maxN = Math.max(maxN, w.activeLegIds.length);
    const maxLayout = layoutFor(maxN);

    // Scratch paths.
    const jobScratch = jobId || crypto.randomBytes(4).toString('hex');
    const audioFile = path.join(segDir, `compose-audio.tmp-${jobScratch}.m4a`);
    const concatListFile = path.join(segDir, `compose-list.tmp-${jobScratch}.txt`);
    const windowFiles = [];

    // Build per-window video-only argvs.
    const windowArgvs = windows.map((win, idx) => {
      const winFile = path.join(segDir, `compose-win-${String(idx + 1).padStart(3, '0')}.tmp-${jobScratch}.mp4`);
      windowFiles.push(winFile);
      // Map each active legId in this window → its kept-leg entry + the
      // seek offset into the file (max 0).
      const legsInWindow = win.activeLegIds.map((legId) => {
        const kk = keptById.get(legId);
        const spec = legSpecs.find((s) => s.legId === legId);
        const legOffsetInFileMs = Math.max(0, win.startMs - (spec ? spec.startedAtMs : 0));
        return {
          file: kk.file,
          hasVideo: kk.hasVideo,
          hasAudio: false, // window passes are video-only
          synthetic: kk.synthetic === 'video' ? 'video' : null,
          legOffsetInFileMs,
        };
      });
      return this._composeWindowVideoArgv({
        legsInWindow,
        windowDurMs: win.endMs - win.startMs,
        outputFile: winFile,
      });
    });

    // Audio-mix argv spans the whole recording. Every kept leg
    // contributes its audio (with adelay = its startedAtMs). Synthetic
    // audio (audio-only legs without hasAudio) becomes anullsrc.
    const audioLegs = kept.map((k) => {
      const spec = legSpecs.find((s) => s.legId === k.legId);
      return {
        file: k.file,
        hasAudio: !!k.hasAudio,
        synthetic: k.synthetic === 'audio' ? 'audio' : null,
        startedAtMs: spec ? spec.startedAtMs : 0,
        endedAtMs: spec ? spec.endedAtMs : recordingDurationMs,
        // Only a leg cut by separateParticipantLegs is trimmed; every other
        // leg's audio plays to the end of its file, as before.
        ...(spec && spec.clippedFromMs != null
          ? { audioDurationMs: Math.max(0, spec.endedAtMs - spec.startedAtMs) } : {}),
      };
    });
    const audioArgv = this._composeAudioMixArgv({
      legs: audioLegs,
      recordingDurationMs,
      outputFile: audioFile,
    });

    const finalArgv = this._composeConcatMuxArgv({
      concatListFile,
      audioFile,
      outputFile: composedTmp,
    });

    const cleanup = () => {
      for (const f of windowFiles) { try { fs.unlinkSync(f); } catch (_) {} }
      try { fs.unlinkSync(audioFile); } catch (_) {}
      try { fs.unlinkSync(concatListFile); } catch (_) {}
    };

    const prepass = async (spawnImpl) => {
      // 1. Render each window's video-only mp4. Each step's timeout is
      //    proportional to the media it renders (composeStepTimeoutMs).
      for (let i = 0; i < windowArgvs.length; i++) {
        // eslint-disable-next-line no-await-in-loop
        await this._spawnFfmpegStep({
          spawnImpl, argv: windowArgvs[i],
          stage: `window-${i + 1}`,
          timeoutMs: composeStepTimeoutMs(windows[i].endMs - windows[i].startMs),
        });
      }
      // 2. Render the full-timeline audio mix.
      await this._spawnFfmpegStep({
        spawnImpl, argv: audioArgv, stage: 'audio-mix',
        timeoutMs: composeStepTimeoutMs(recordingDurationMs),
      });
      // 3. Write concat-demuxer list. `file '<path>'` per window in order.
      const listBody = windowFiles
        .map((f) => `file '${f.replace(/'/g, "'\\''")}'`)
        .join('\n') + '\n';
      fs.writeFileSync(concatListFile, listBody);
    };

    return {
      prepass,
      cleanup,
      finalArgv,
      audioArgv,
      windows,
      windowCount: windows.length,
      maxCols: maxLayout.cols,
      maxRows: maxLayout.rows,
      // Sum of the presence windows we actually asked ffmpeg to render.
      // This — NOT recordingDurationMs — is what the output should match.
      // computePresenceWindows deliberately DROPS dead air (the gap before
      // the first joiner, after the last leaver, and any interval with
      // nobody publishing), so a perfectly good compose of a call where
      // someone left early is legitimately shorter than the recording.
      // Grading against recordingDurationMs marked those 'degraded'.
      plannedDurationMs: windows.reduce((acc, w) => acc + (w.endMs - w.startMs), 0),
    };
  }

  /**
   * Spawn an ffmpeg pre-pass step and resolve on exit. On non-zero
   * exit, throws a typed error with `stage` so runComposeJob can surface
   * which step failed. A step still running after `timeoutMs` is SIGKILLed
   * and rejects with `timedOut: true, retryable: true`.
   */
  _spawnFfmpegStep({ spawnImpl, argv, stage, timeoutMs }) {
    return new Promise((resolve, reject) => {
      let settled = false;
      let timer = null;
      const settle = (fn, v) => {
        if (settled) return;
        settled = true;
        if (timer) clearTimeout(timer);
        fn(v);
      };
      let proc;
      try {
        proc = spawnImpl('ffmpeg', argv, { stdio: ['ignore', 'ignore', 'pipe'] });
      } catch (err) {
        const e = new Error(`${stage} spawn failed: ${err.message}`);
        e.stage = stage;
        e.exitCode = -1;
        e.stderrTail = '';
        reject(e);
        return;
      }
      let stderrTail = '';
      if (proc.stderr) {
        proc.stderr.on('data', (chunk) => {
          stderrTail += chunk.toString();
          // Keep only the last ~2KB so a chatty step doesn't blow memory.
          if (stderrTail.length > 2048) stderrTail = stderrTail.slice(-2048);
        });
        if (typeof proc.stderr.on === 'function') proc.stderr.on('error', () => {});
      }
      if (Number.isFinite(timeoutMs) && timeoutMs > 0) {
        timer = setTimeout(() => {
          try { proc.kill('SIGKILL'); } catch (_) {}
          const e = new Error(`${stage} ffmpeg timed out after ${timeoutMs}ms`);
          e.stage = stage;
          e.exitCode = -1;
          e.timedOut = true;
          e.retryable = true;
          e.stderrTail = stderrTail;
          settle(reject, e);
        }, timeoutMs);
        if (timer.unref) timer.unref();
      }
      proc.on('error', (err) => {
        const e = new Error(`${stage} spawn failed: ${err.message}`);
        e.stage = stage;
        e.exitCode = -1;
        e.stderrTail = stderrTail;
        settle(reject, e);
      });
      proc.on('exit', (code, sig) => {
        if (code === 0) { settle(resolve); return; }
        const e = new Error(`${stage} ffmpeg exit=${code} signal=${sig}`);
        e.stage = stage;
        e.exitCode = code;
        e.stderrTail = stderrTail;
        settle(reject, e);
      });
    });
  }

  /**
   * Run a compose job synchronously in this process. Caller is
   * responsible for holding the semaphore slot AND the Redis lock.
   *
   * candidates: [{ legId, file, participantId?, integrity? }]
   * tracks (optional): record.tracks[] with v3 startedAtMs/endedAtMs.
   *   When provided alongside recordingDurationMs, runComposeJob uses
   *   the segment-and-concat pipeline: presence windows → per-window
   *   xstack → audio mix → concat-mux. Without them, falls back to the
   *   static buildRefinedComposeArgv pipeline (everyone-from-t=0 grid).
   * recordingDurationMs (optional): total recording duration ms.
   *
   * Returns: { ok, composedSegment?, composeStatus, report, error? }
   */
  /**
   * Run one compose (see _runComposeJob). Tracks the job so local media is
   * not released under it, and once a compose succeeds with its output in
   * storage, releases the legs and composed file this pod no longer needs.
   */
  async runComposeJob(opts = {}) {
    const id = opts.recordingId;
    if (!this._composeInProgress) this._composeInProgress = new Map();
    this._composeInProgress.set(id, (this._composeInProgress.get(id) || 0) + 1);
    let sources = null;
    let result = null;
    try {
      sources = await this._stageComposeSources(opts);
      result = await this._runComposeJob({ ...opts, candidates: sources.candidates });
      if (result && result.ok && result.composeStatus === 'ok' && opts.segDir
          && this._composeInProgress.get(id) === 1) {
        let record = null;
        try { record = JSON.parse(fs.readFileSync(path.join(opts.segDir, 'record.json'), 'utf8')); }
        catch (_) { /* no on-disk record: keep everything */ }
        if (record) this._releaseUploadedLocalMedia(record, opts.segDir);
      }
      return result;
    } finally {
      if (sources) {
        sources.release();
        if (sources.createdSegDir) this._dropUnrecordedComposeDir(opts.segDir, result);
      }
      const n = (this._composeInProgress.get(id) || 1) - 1;
      if (n > 0) this._composeInProgress.set(id, n);
      else this._composeInProgress.delete(id);
    }
  }

  /**
   * Make every compose source readable as a local file. A candidate whose
   * file is not on this pod's disk but which the record places in storage
   * (composeSources.storedSourceFor) is fetched into the scratch stage
   * (storedMediaStage) and the candidate's `file` points at that copy; the
   * copy is released by the caller when the job ends, however it ends.
   * Candidates neither here nor stored are passed through unchanged and
   * triage drops them as missing.
   *
   * The record is `opts.record`, else the record.json in segDir, else just
   * `opts.tracks`. Storage is read through `opts.sourceBackend`, else the
   * backend rebuilt from the record's storage snapshot, else `opts.backend`.
   * A stored source that cannot be fetched fails the job (retryable) rather
   * than composing without that participant.
   *
   * When segDir does not exist (the pod lost it, or never recorded this
   * recording) it is created for the job's outputs; with `opts.record` the
   * record is written beside them as record.json, so the janitor and the
   * compose reaper manage the directory like any other.
   *
   * Returns { candidates, release, createdSegDir }.
   */
  async _stageComposeSources({ arn, recordingId, segDir, candidates, tracks, record, backend, sourceBackend, stage }) {
    const noop = { candidates, release: () => {}, createdSegDir: false };
    let rec = record && record.recordingId === recordingId ? record : null;
    if (!rec && segDir) {
      try { rec = JSON.parse(fs.readFileSync(path.join(segDir, 'record.json'), 'utf8')); }
      catch (_) { rec = null; }
    }
    if (!rec) rec = { recordingId, tracks: Array.isArray(tracks) ? tracks : [] };
    const { stored } = classifyComposeSources(rec, candidates);
    if (stored.length === 0) return noop;

    let readBackend = sourceBackend && typeof sourceBackend.getReadStream === 'function' ? sourceBackend : null;
    if (!readBackend && rec._storage && rec._storage.destination === 's3') {
      try { readBackend = await this._backendForRecord(arn, rec, segDir); }
      catch (err) { log.warn({ arn, recordingId, err: err.message }, 'compose: storage backend for the recording could not be built'); }
    }
    if (!readBackend && backend && typeof backend.getReadStream === 'function') readBackend = backend;
    if (!readBackend || typeof readBackend.getReadStream !== 'function') {
      const err = new Error('compose sources are not on this pod and their storage cannot be read');
      err.code = 'ComposeSourceUnavailable';
      err.retryable = true;
      throw err;
    }

    const st = stage || getStage();
    const held = [];
    const releaseAll = () => { for (const h of held.splice(0)) { try { h.release(); } catch (_) {} } };
    const byFile = new Map();
    try {
      for (const c of stored) {
        // eslint-disable-next-line no-await-in-loop
        const h = await st.acquire({ backend: readBackend, key: c.stored.key, size: c.stored.size });
        held.push(h);
        byFile.set(c.file, h.path);
      }
    } catch (err) {
      releaseAll();
      const e = new Error(`compose source could not be fetched from storage: ${err.message}`);
      e.code = 'ComposeSourceUnavailable';
      e.retryable = true;
      throw e;
    }
    log.info({ arn, recordingId, staged: stored.map((c) => path.basename(c.file)) },
      'compose sources fetched from storage');

    let createdSegDir = false;
    if (segDir && !fs.existsSync(segDir)) {
      fs.mkdirSync(segDir, { recursive: true });
      createdSegDir = true;
      if (record && record.recordingId === recordingId) {
        try { fs.writeFileSync(path.join(segDir, 'record.json'), JSON.stringify({ ...record, path: segDir })); }
        catch (_) { /* the job still runs; _dropUnrecordedComposeDir tidies up */ }
      }
    }
    return {
      candidates: candidates.map((c) => (c && byFile.has(c.file) ? { ...c, file: byFile.get(c.file) } : c)),
      release: releaseAll,
      createdSegDir,
    };
  }

  // A recording directory this pod created only to run a compose from
  // storage, and that has no record.json (nothing would ever release it):
  // drop the composed output once storage holds it, and the directory with
  // it when nothing else is left.
  _dropUnrecordedComposeDir(segDir, result) {
    if (!segDir || fs.existsSync(path.join(segDir, 'record.json'))) return;
    const cs = result && result.composedSegment;
    if (cs && typeof cs.url === 'string' && cs.url && !cs.url.startsWith('file://')) {
      try { fs.unlinkSync(path.join(segDir, 'composed.mp4')); } catch (_) {}
    }
    try { fs.rmdirSync(segDir); } catch (_) { return; }
    try { fs.rmdirSync(path.dirname(segDir)); } catch (_) {}
  }

  // One compose job. The repair pass writes each repaired leg to a file
  // named for this job (see _composeJobSteps); they are removed here when
  // the job ends, however it ends. A concurrent job on the same recording
  // has its own names, so this never deletes an input it is still reading.
  async _runComposeJob(opts) {
    const jobTag = opts.jobId || crypto.randomBytes(4).toString('hex');
    const repairOutputs = [];
    try {
      return await this._composeJobSteps(opts, jobTag, repairOutputs);
    } finally {
      for (const file of repairOutputs) {
        try { fs.unlinkSync(file); } catch (_) {}
      }
    }
  }

  async _composeJobSteps({
    arn,
    recordingId,
    segDir,
    candidates,
    tracks = null,
    recordingDurationMs = null,
    minLegDurationMs = 500,
    jobId,
    backend = null,
    probeFn,
    spawnFn,
  }, jobTag, repairOutputs) {
    const startedAt = Date.now();
    const metricsMod = (() => { try { return require('../observability/metrics'); } catch (_) { return null; } })();
    const composedFinal = path.join(segDir, 'composed.mp4');
    const composedTmp = path.join(segDir, `composed.mp4.tmp-${jobTag}`);
    const composedPrev = path.join(segDir, 'composed.prev.mp4');
    this._emitRecordingEvent(arn, 'compose.started', { recordingId, jobId });

    // 1. Triage inputs.
    const triage = await this.selectComposeInputs(candidates, { minLegDurationMs, probeFn });
    let { kept } = triage;
    const { skipped, repairCandidates } = triage;
    const repairedLegIds = [];

    // 2. Repair pass (bounded to 30s total). Use RecordingRepair primitive
    // when available; otherwise fall back to an inline ffmpeg -c copy
    // re-mux + re-probe.
    if (repairCandidates.length > 0) {
      const REPAIR_BUDGET_MS = 30000;
      const repairStart = Date.now();
      for (const r of repairCandidates) {
        if (Date.now() - repairStart > REPAIR_BUDGET_MS) break;
        const repairedPath = path.join(
          path.dirname(r.file),
          `${path.basename(r.file, '.mp4')}.repaired-${jobTag}.mp4`
        );
        repairOutputs.push(repairedPath);
        try {
          // eslint-disable-next-line no-await-in-loop
          await this._spawnFfmpegStep({
            spawnImpl: spawn,
            argv: [
              '-y',
              '-err_detect', 'ignore_err',
              '-i', r.file,
              '-c', 'copy',
              '-movflags', '+faststart',
              repairedPath,
            ],
            stage: `repair-${r.legId}`,
            timeoutMs: composeStepTimeoutMs(r.durationMs || recordingDurationMs),
          });
          // Re-triage just this one path.
          // eslint-disable-next-line no-await-in-loop
          const post = await this.selectComposeInputs(
            [{ legId: r.legId, file: repairedPath }],
            { minLegDurationMs, probeFn },
          );
          if (post.kept.length === 1) {
            kept.push(post.kept[0]);
            repairedLegIds.push(r.legId);
            if (metricsMod) metricsMod.incComposeInputs('repaired', 1);
          } else {
            skipped.push({ legId: r.legId, reason: 'repair did not produce playable file' });
          }
        } catch (err) {
          skipped.push({ legId: r.legId, reason: `repair failed: ${err.message}` });
        }
      }
    }

    if (metricsMod) {
      metricsMod.incComposeInputs('kept', kept.length);
      metricsMod.incComposeInputs('skipped', skipped.length);
    }

    // 3. Need at least ONE viable input. A single leg composes onto a 1x1
    //    canvas (layoutFor(1)) — that is a legitimate, playable output, and
    //    it is the only thing that makes a solo call playable at all. It is
    //    also strictly better than failing a 3-leg recording whose other two
    //    legs were unrecoverable: one tile beats a 404.
    //    `force` no longer gates leg count (it still forces a re-compose over
    //    an existing composed.mp4); only "nothing viable" is fatal.
    if (kept.length === 0) {
      const err = new Error('not enough viable inputs to compose');
      err.code = 'NoViableInputs';
      err.kept = kept.length;
      err.skipped = skipped;
      throw err;
    }

    // 4. Backup any existing composed.mp4 so a failed re-compose can roll back.
    let backedUp = false;
    if (fs.existsSync(composedFinal)) {
      try {
        fs.renameSync(composedFinal, composedPrev);
        backedUp = true;
      } catch (err) {
        log.warn({ arn, recordingId, err: err.message }, 'composed.prev backup failed (continuing)');
      }
    }

    // 5. Pick pipeline: windowed (v3 timeline-aware) or static fallback.
    // Windowed requires `tracks` with startedAtMs/endedAtMs + a
    // recordingDurationMs. When unavailable, fall back to the static
    // grid — old recordings without v3 timeline data, or tests that
    // hand-craft candidate lists, still compose.
    const canUseWindowed = Array.isArray(tracks)
      && tracks.length > 0
      && typeof recordingDurationMs === 'number'
      && recordingDurationMs > 0
      && tracks.some((t) => typeof t.startedAtMs === 'number');

    let argv;
    let cols;
    let rows;
    let cleanupFn = () => {};
    // Duration the chosen pipeline is EXPECTED to produce. Set by the
    // windowed branch to the sum of the rendered presence windows.
    let plannedDurationMs = null;

    if (canUseWindowed) {
      const built = this._buildWindowedComposePlan({
        kept, tracks, recordingDurationMs, segDir, composedTmp, jobId,
      });
      argv = built.finalArgv;
      cols = built.maxCols;
      rows = built.maxRows;
      plannedDurationMs = built.plannedDurationMs;
      log.info({ arn, recordingId, jobId, nKept: kept.length,
                 nWindows: built.windowCount, maxCols: cols, maxRows: rows,
                 repairedLegIds }, 'compose started (windowed)');
      // Pre-pass: render each window's video + the audio mix. The argv
      // returned is just the final concat-mux step.
      try {
        const spawnImpl = spawnFn || spawn;
        await built.prepass(spawnImpl);
      } catch (err) {
        // Pre-pass failures (window-video or audio-mix) are surfaced as
        // a ComposeFailed at the same exit point as the final mux.
        if (backedUp) {
          try { fs.renameSync(composedPrev, composedFinal); } catch (_) {}
        }
        const report = {
          inputs: [
            ...kept.map((k) => ({ legId: k.legId, kept: true, reason: 'ok' })),
            ...skipped.map((s) => ({ legId: s.legId, kept: false, reason: s.reason })),
          ],
          gridCols: cols, gridRows: rows,
          ffmpegExitCode: err.exitCode || -1,
          wallMs: Date.now() - startedAt,
          outputBytes: 0,
          outputProbedDurationMs: null,
          repairedLegIds,
          windowedFailure: err.stage || 'prepass',
        };
        log.warn({ arn, recordingId, jobId, stage: err.stage, msg: err.message }, 'compose windowed pre-pass failed');
        if (metricsMod) metricsMod.incComposeTotal('failed');
        this._emitRecordingEvent(arn, 'compose.failed', {
          recordingId, jobId,
          wallMs: Date.now() - startedAt,
          stage: err.stage || 'prepass',
          reason: err.message,
        });
        try { built.cleanup(); } catch (_) {}
        const e = new Error(err.message);
        e.code = 'ComposeFailed';
        e.report = report;
        e.stderrTail = err.stderrTail || '';
        if (err.timedOut) { e.timedOut = true; e.retryable = true; report.timedOut = true; }
        throw e;
      }
      cleanupFn = built.cleanup;
    } else {
      const built = this.buildRefinedComposeArgv(kept, composedTmp);
      argv = built.argv;
      cols = built.cols;
      rows = built.rows;
      log.info({ arn, recordingId, jobId, nKept: kept.length, cols, rows, repairedLegIds }, 'compose started');
    }

    const stderrTail = [];
    let progressPct = 0;
    // The bar the output is graded against (progress % + the degraded
    // check). For the windowed pipeline this is the sum of the presence
    // windows actually planned, NOT the recording's wall duration —
    // dead air is deliberately dropped, so grading against the wall clock
    // labelled every call where somebody left early as 'degraded'.
    const expectedMaxMs = canUseWindowed
      ? Math.max(1, plannedDurationMs != null ? plannedDurationMs : recordingDurationMs)
      : Math.max(...kept.map((k) => k.durationMs || 0), 1);
    const spawnImpl = spawnFn || spawn;
    const finalStepTimeoutMs = composeStepTimeoutMs(expectedMaxMs);

    const result = await new Promise((resolve) => {
      let settled = false;
      let proc;
      try {
        proc = spawnImpl('ffmpeg', argv, { stdio: ['ignore', 'ignore', 'pipe'] });
      } catch (err) {
        resolve({ exitCode: -1, spawnError: err.message });
        return;
      }
      // Kill a final mux that runs past its budget; the job fails
      // retryable and the compose reaper re-drives it.
      const stepTimer = setTimeout(() => {
        if (settled) return;
        settled = true;
        try { proc.kill('SIGKILL'); } catch (_) {}
        resolve({ exitCode: -1, timedOut: true, spawnError: `final mux timed out after ${finalStepTimeoutMs}ms` });
      }, finalStepTimeoutMs);
      if (stepTimer.unref) stepTimer.unref();
      const handleStderr = (chunk) => {
        const lines = chunk.toString().split(/\r?\n/);
        for (const line of lines) {
          if (!line) continue;
          stderrTail.push(line);
          while (stderrTail.length > 5) stderrTail.shift();
          // Parse `frame=NN time=HH:MM:SS.ms` for progress.
          const m = line.match(/time=(\d+):(\d+):(\d+(?:\.\d+)?)/);
          if (m) {
            const hours = parseInt(m[1], 10) || 0;
            const mins = parseInt(m[2], 10) || 0;
            const secs = parseFloat(m[3]) || 0;
            const elapsedMs = ((hours * 3600) + (mins * 60) + secs) * 1000;
            const pct = Math.min(99, Math.round((elapsedMs / expectedMaxMs) * 100));
            if (pct > progressPct) {
              const prevBucket = Math.floor(progressPct / 10);
              const nextBucket = Math.floor(pct / 10);
              progressPct = pct;
              // Best-effort progress write; don't await inside the stderr handler.
              if (jobId) {
                this._composeJobWrite(jobId, {
                  status: 'running',
                  progressPct,
                  stderrTail: stderrTail.join('\n'),
                }).catch(() => {});
              }
              // Throttled event emit: only once per 10% bucket so the
              // FE gets enough granularity for a progress bar without
              // 100 messages per recording. Keeps SSE traffic linear in
              // recording count, not in ffmpeg frame count.
              if (nextBucket > prevBucket) {
                this._emitRecordingEvent(arn, 'compose.progress', { recordingId, jobId, progressPct });
              }
            }
          }
        }
      };
      if (proc.stderr) {
        proc.stderr.on('data', handleStderr);
        proc.stderr.on('error', () => {});
      }
      proc.on('error', (err) => {
        if (settled) return;
        settled = true;
        clearTimeout(stepTimer);
        resolve({ exitCode: -1, spawnError: err.message });
      });
      proc.on('exit', (exitCode, signal) => {
        if (settled) return;
        settled = true;
        clearTimeout(stepTimer);
        resolve({ exitCode: typeof exitCode === 'number' ? exitCode : -1, signal });
      });
    });

    const wallMs = Date.now() - startedAt;

    // 6. Handle exit code + atomic rename.
    if (result.exitCode !== 0 || !fs.existsSync(composedTmp)) {
      try { fs.unlinkSync(composedTmp); } catch (_) {}
      if (backedUp) {
        try { fs.renameSync(composedPrev, composedFinal); } catch (_) {}
      }
      try { cleanupFn(); } catch (_) {}
      const report = {
        inputs: [
          ...kept.map((k) => ({ legId: k.legId, kept: true, reason: 'ok' })),
          ...skipped.map((s) => ({ legId: s.legId, kept: false, reason: s.reason })),
        ],
        gridCols: cols,
        gridRows: rows,
        ffmpegExitCode: result.exitCode,
        wallMs,
        outputBytes: 0,
        outputProbedDurationMs: null,
        repairedLegIds,
        ...(result.timedOut ? { timedOut: true, windowedFailure: 'final-mux' } : {}),
      };
      log.warn({ arn, recordingId, jobId, exitCode: result.exitCode, wallMs, timedOut: !!result.timedOut }, 'compose failed');
      if (metricsMod) {
        metricsMod.incComposeTotal('failed');
        metricsMod.observeComposeDuration(kept.length, wallMs / 1000);
      }
      this._emitRecordingEvent(arn, 'compose.failed', {
        recordingId, jobId, wallMs,
        exitCode: result.exitCode,
        reason: result.spawnError || `ffmpeg exit=${result.exitCode}`,
      });
      const err = new Error(result.spawnError || `ffmpeg exit=${result.exitCode}`);
      err.code = 'ComposeFailed';
      err.report = report;
      err.stderrTail = stderrTail.join('\n');
      if (result.timedOut) { err.timedOut = true; err.retryable = true; }
      throw err;
    }

    // Atomic rename .tmp → composed.mp4
    try {
      fs.renameSync(composedTmp, composedFinal);
    } catch (err) {
      throw new Error(`atomic rename failed: ${err.message}`);
    }
    if (backedUp) {
      try { fs.unlinkSync(composedPrev); } catch (_) {}
    }
    // Drop window-segment scratch files (windowed pipeline only).
    try { cleanupFn(); } catch (_) {}

    // 7. Probe duration for degraded detection.
    const outputProbedDurationMs = await this._probeComposedDurationMs(composedFinal);
    let outputBytes = 0;
    try { outputBytes = fs.statSync(composedFinal).size; } catch (_) {}

    // 'degraded' means ffmpeg claimed success but the muxed output is
    // materially shorter than what the plan called for — a truncated tail.
    // It does NOT mean "shorter than the recording": see expectedMaxMs.
    let composeStatus = 'ok';
    if (outputProbedDurationMs != null && outputProbedDurationMs < (expectedMaxMs * 0.9)) {
      composeStatus = 'degraded';
    }

    // 8. Upload (when a backend is provided). A failed upload goes to the
    //    retry queue; until it lands composedSegment keeps the local
    //    file:// URL and says uploadStatus 'pending' (or 'failed' when it
    //    could not be queued), and the key is listed in the record's
    //    pendingUploads/failedUploads.
    const arnSafeStr = arnSafe(arn);
    const composedKey = `${arnSafeStr}/${recordingId}/composed.mp4`;
    let composedUrl = `file://${composedFinal}`;
    let composedUploadStatus = null;
    if (backend && typeof backend.putFile === 'function') {
      try {
        const up = await backend.putFile(composedKey, composedFinal, 'video/mp4');
        if (up && up.url) composedUrl = up.url;
        if (up && up.size) outputBytes = up.size;
      } catch (upErr) {
        const storage = await this._storageSnapshotForRecording(arn, recordingId, segDir);
        const queued = storage ? await this._enqueueUploadRetry({
          arn, recordingId, storage, kind: 'composed',
          localPath: composedFinal, key: composedKey, contentType: 'video/mp4',
        }) : false;
        composedUploadStatus = queued ? 'pending' : 'failed';
        log.warn({ arn, recordingId, key: composedKey, queued, err: upErr.message },
          queued ? 'compose upload failed — queued for retry' : 'compose upload failed — not queued; keeping file:// URL');
      }
    }

    const composedSegment = {
      key: composedKey,
      url: composedUrl,
      size: outputBytes,
      legCount: kept.length,
      composedAt: new Date().toISOString(),
      ...(composedUploadStatus ? { uploadStatus: composedUploadStatus } : {}),
    };
    const report = {
      inputs: [
        ...kept.map((k) => ({ legId: k.legId, kept: true, reason: 'ok' })),
        ...skipped.map((s) => ({ legId: s.legId, kept: false, reason: s.reason })),
      ],
      gridCols: cols,
      gridRows: rows,
      ffmpegExitCode: 0,
      wallMs,
      outputBytes,
      outputProbedDurationMs,
      // What the pipeline planned to render (sum of presence windows for
      // the windowed path). outputProbedDurationMs is graded against this.
      expectedDurationMs: expectedMaxMs,
      recordingDurationMs,
      repairedLegIds,
    };

    // 9. Persist + emit telemetry.
    await this.updateComposedSegment(arn, recordingId, composedSegment, composeStatus, report, segDir);
    if (composedUploadStatus) {
      await this._patchPersistedRecord(arn, recordingId, (r) => {
        _markUploadOutstanding(r, composedKey, composedUploadStatus === 'pending');
      }).catch((err) => log.warn({ arn, recordingId, err: err.message },
        'could not mark composed upload outstanding on the record'));
    }
    if (metricsMod) {
      metricsMod.incComposeTotal(composeStatus);
      metricsMod.observeComposeDuration(kept.length, wallMs / 1000);
    }
    this._emitRecordingEvent(arn, 'compose.completed', {
      recordingId, jobId, wallMs,
      composeStatus,
      composedSegment,
      outputProbedDurationMs,
    });
    log.info({ arn, recordingId, jobId, wallMs, composeStatus, outputBytes, outputProbedDurationMs }, 'compose ok');

    return {
      ok: true,
      composedSegment,
      composeStatus,
      report,
      stderrTail: stderrTail.join('\n'),
    };
  }

  /**
   * Hot-path POST handler entrypoint. Validates lock state, spawns the
   * background compose, returns immediately with a jobId. The actual
   * compose runs in this same process (single-pod) under the
   * (arn, recordingId) lock.
   */
  async enqueueComposeJob({ arn, recordingId, segDir, candidates, tracks = null, recordingDurationMs = null, force, minLegDurationMs, backend, record = null }) {
    // Dedupe in-flight: caller may want to surface the running jobId
    // instead of starting a new one.
    const existing = await this.getInflightComposeJobId(arn, recordingId);
    if (existing) {
      const j = await this._composeJobRead(existing);
      // Treat any non-terminal record as live. If the cached record is
      // gone (TTL expired) we still surface the id — the GET endpoint
      // returns 404 if Redis lost it.
      if (!j || j.status === 'queued' || j.status === 'running') {
        return { composeJobId: existing, status: (j && j.status) || 'running', dedup: true };
      }
    }

    // Capacity check.
    if (!this._composeSemaphoreAcquire()) {
      if (require('../observability/metrics').incComposeQueueFull) {
        require('../observability/metrics').incComposeQueueFull();
      }
      const err = new Error('compose queue full');
      err.code = 'ComposeQueueFull';
      err.queueDepth = this._composeSemaphore.capacity;
      throw err;
    }

    const jobId = crypto.randomUUID
      ? crypto.randomUUID()
      : crypto.randomBytes(16).toString('hex');

    // Acquire the per-recording lock. If we lose the race, release the
    // semaphore + return the in-flight id (read after lock acquire fails
    // to handle the case where another pod just won).
    const lock = await this._acquireComposeLock(arn, recordingId);
    if (!lock) {
      this._composeSemaphoreRelease();
      const id2 = await this.getInflightComposeJobId(arn, recordingId);
      if (id2) return { composeJobId: id2, status: 'running', dedup: true };
      const err = new Error('another compose is already running for this recording');
      err.code = 'ComposeLockHeld';
      throw err;
    }

    // Persist the initial job record + byrec pointer.
    await this._composeJobWrite(jobId, {
      jobId, arn, recordingId,
      status: 'queued',
      progressPct: 0,
      createdAt: Date.now(),
    });
    const redis = this.channelStore && this.channelStore.redis;
    if (redis && redis.connected && redis.client) {
      try { await redis.client.set(`compose-job:byrec:${arn}:${recordingId}`, jobId, { EX: 3600 }); }
      catch (_) {}
    }

    // Detach. Errors land in the job record, never throw to the request path.
    setImmediate(async () => {
      try {
        await this._composeJobWrite(jobId, { status: 'running', progressPct: 0 });
        const result = await this.runComposeJob({
          arn, recordingId, segDir, candidates, tracks, recordingDurationMs,
          force, minLegDurationMs, jobId, backend, record,
        });
        await this._composeJobWrite(jobId, {
          status: result.composeStatus === 'degraded' ? 'ok' : 'ok', // both terminal-ok
          progressPct: 100,
          composedSegment: result.composedSegment,
          report: result.report,
          stderrTail: result.stderrTail,
          composeStatus: result.composeStatus,
        });
      } catch (err) {
        await this._composeJobWrite(jobId, {
          status: 'failed',
          progressPct: 100,
          error: err.message,
          stderrTail: err.stderrTail || null,
          report: err.report || null,
          ...(err.retryable ? { retryable: true } : {}),
        });
        log.warn({ arn, recordingId, jobId, err: err.message, retryable: !!err.retryable }, 'compose job errored');
        if (err.retryable) {
          await this._noteRetryableComposeFailure(arn, recordingId, segDir, err).catch(() => {});
        }
      } finally {
        try { await lock.release(); } catch (_) {}
        this._composeSemaphoreRelease();
        const r = this.channelStore && this.channelStore.redis;
        if (r && r.connected && r.client) {
          try { await r.client.del(`compose-job:byrec:${arn}:${recordingId}`); } catch (_) {}
        }
      }
    });
    return { composeJobId: jobId, status: 'queued', dedup: false };
  }

  /**
   * Count a retryable compose failure (an ffmpeg step timed out) on the
   * persisted record. composeStatus is left as it was so the compose reaper
   * re-drives the job; once LVS_COMPOSE_MAX_RETRYABLE_FAILURES is reached
   * the record is stamped 'failed' so a job that always times out stops
   * consuming the compose semaphore. Returns { failures, exhausted }.
   */
  async _noteRetryableComposeFailure(arn, recordingId, segDir, err) {
    const max = composeMaxRetryableFailures();
    let failures = 0;
    const rec = await this._patchPersistedRecord(arn, recordingId, (r) => {
      r.composeRetryableFailures = (Number(r.composeRetryableFailures) || 0) + 1;
      r.composeLastError = err && err.message ? String(err.message).slice(0, 300) : 'compose failed';
      failures = r.composeRetryableFailures;
    });
    const exhausted = !!rec && failures >= max;
    if (exhausted) {
      await this.updateComposedSegment(arn, recordingId, null, 'failed',
        { reason: 'ComposeRetriesExhausted', message: err && err.message, retryableFailures: failures },
        segDir);
    }
    log.warn({ arn, recordingId, failures, max, exhausted },
      exhausted ? 'compose failed retryably too many times — marked failed' : 'compose failed retryably — the compose reaper will retry it');
    return { failures, exhausted };
  }

  /**
   * Scan the recordings outputDir for records whose compose never
   * completed, and return them as re-drivable work items.
   *
   * Why this exists: compose is deliberately fire-and-forget after
   * _persistRecord so finalize doesn't block on ffmpeg. Nothing re-drove
   * the job, so `composeStatus: 'queued'` was terminal in practice — any
   * process restart between the persist and the ffmpeg exit stranded the
   * recording permanently with no composed.mp4 and no error anywhere.
   *
   * A record is stranded when it has leg media on disk, no composed.mp4,
   * and a non-terminal or never-attempted compose status:
   *   'queued'    — enqueued, then the process died (or Redis lost the job)
   *   'running'   — same, one step later
   *   'skipped'   — pre-fix solo recordings that were never eligible
   *   undefined   — composePerPeer was off for that session
   *
   * `statuses` selects which of those to include. Returns descriptors
   * only; the caller decides whether to actually compose (so this is
   * usable for dry-run auditing too).
   *
   * Synthetic fixture rows (`smoke-*` recording ids / `arn:smoke:*`) have
   * no media on disk by construction and are always excluded — including
   * them produces a permanent stream of false failures.
   */
  findStrandedComposeJobs({ rootDir = null, statuses = ['queued', 'running'] } = {}) {
    const root = rootDir || this.outputDir;
    const wanted = new Set(statuses);
    const out = [];
    const counts = { scanned: 0, alreadyComposed: 0, noRecordJson: 0, noMedia: 0, fixture: 0, otherStatus: 0, stranded: 0 };
    let chanDirs;
    try { chanDirs = fs.readdirSync(root); } catch (_) { return { jobs: out, counts }; }
    for (const channel of chanDirs) {
      if (/^arn_?smoke/i.test(channel)) { counts.fixture += 1; continue; }
      let recDirs;
      try { recDirs = fs.readdirSync(path.join(root, channel)); } catch (_) { continue; }
      for (const rec of recDirs) {
        const segDir = path.join(root, channel, rec);
        let entries;
        try { entries = fs.readdirSync(segDir); } catch (_) { continue; }
        counts.scanned += 1;
        if (/^smoke-/i.test(rec)) { counts.fixture += 1; continue; }
        if (entries.includes('composed.mp4')) { counts.alreadyComposed += 1; continue; }
        let record;
        try { record = JSON.parse(fs.readFileSync(path.join(segDir, 'record.json'), 'utf8')); }
        catch (_) { counts.noRecordJson += 1; continue; }
        const status = record.composeStatus || '(unset)';
        if (!wanted.has(status)) { counts.otherStatus += 1; continue; }

        // Prefer tracks[] (multi-leg mode), fall back to whatever leg
        // mp4s are actually on disk — a record written before the leg
        // upload finished can have an empty tracks[] with real media.
        // A leg that is no longer on disk still counts when the record
        // places it in storage: runComposeJob fetches it from there.
        let candidates = (Array.isArray(record.tracks) ? record.tracks : [])
          .filter((t) => t && (t.file || t.key))
          .map((t) => ({ legId: t.legId || null, file: t.file || t.key, participantId: t.participantId || null, integrity: t.integrity || null }))
          // record.file paths embed the ORIGINAL outputDir, which moves
          // when the repo/mount is renamed. Re-anchor onto segDir.
          .map((c) => ({ ...c, file: path.join(segDir, path.basename(c.file)) }))
          .filter((c) => {
            try { if (fs.statSync(c.file).size > 0) return true; } catch (_) { /* not on disk */ }
            return !!storedSourceFor(record, path.basename(c.file));
          });
        if (candidates.length === 0) {
          candidates = entries
            .filter((f) => /^peer_leg-\d{3}\.mp4$/.test(f))
            .sort()
            .map((f) => ({ legId: f.replace(/^peer_|\.mp4$/g, ''), file: path.join(segDir, f), participantId: null, integrity: null }))
            .filter((c) => { try { return fs.statSync(c.file).size > 0; } catch (_) { return false; } });
        }
        if (candidates.length === 0) { counts.noMedia += 1; continue; }

        counts.stranded += 1;
        out.push({
          arn: record.arn || null,
          channelDir: channel,
          recordingId: record.recordingId || rec,
          segDir,
          status,
          candidates,
          tracks: Array.isArray(record.tracks) && record.tracks.length > 0 ? record.tracks : null,
          recordingDurationMs: (record.timeline && record.timeline.durationMs) || record.durationMs || null,
          record,
        });
      }
    }
    return { jobs: out, counts };
  }

  /**
   * Re-drive stranded compose jobs found by findStrandedComposeJobs.
   * Runs them SEQUENTIALLY through runComposeJob under the same per-pod
   * compose semaphore and per-recording Redis lock as a fresh job
   * (enqueueComposeJob), so a resumed job never runs alongside a fresh one
   * for the same recording, here or on another pod, and never pushes the pod
   * past LVS_COMPOSE_MAX_CONCURRENCY. When the semaphore is full the pass
   * stops and leaves the rest for the next one (summary.deferred); a job
   * whose lock is held elsewhere is skipped (summary.locked). Without Redis
   * the lock is a no-op and the on-disk record.json fallback in
   * updateComposedSegment carries the result.
   *
   * The output is uploaded to the storage the recording was written for,
   * rebuilt from the record's credential-free `_storage` snapshot
   * (_backendForRecord), so an S3 recording's resumed compose lands in S3.
   *
   * Idempotent: a job whose composed.mp4 now exists is skipped on the
   * next pass, and a permanently unrecoverable one is stamped
   * 'failed' so it stops being re-tried forever. A retryable failure (an
   * ffmpeg step timed out) is counted and retried on a later pass, up to
   * LVS_COMPOSE_MAX_RETRYABLE_FAILURES.
   *
   * @param {object}   opts
   * @param {string}   [opts.rootDir]
   * @param {string[]} [opts.statuses]
   * @param {number}   [opts.limit]     max jobs per invocation (default 25)
   * @param {boolean}  [opts.dryRun]
   * @param {function} [opts.onProgress] called with each result
   */
  async resumeStrandedComposeJobs({
    rootDir = null,
    statuses = ['queued', 'running'],
    limit = 25,
    dryRun = false,
    onProgress = null,
  } = {}) {
    const { jobs, counts } = this.findStrandedComposeJobs({ rootDir, statuses });
    const summary = { ...counts, attempted: 0, recovered: 0, degraded: 0, failed: 0, retryable: 0, locked: 0, deferred: 0, dryRun };
    const results = [];
    const batch = jobs.slice(0, limit);
    for (let i = 0; i < batch.length; i++) {
      const job = batch[i];
      if (dryRun) {
        results.push({ ...job, record: undefined, outcome: 'would-compose' });
        continue;
      }
      const arn = job.arn || _arnFromSafeDir(job.channelDir);
      // A compose for this recording is already running on this pod (a
      // fresh job whose record still says 'queued').
      if (this._composeInProgress && this._composeInProgress.has(job.recordingId)) {
        summary.locked += 1;
        continue;
      }
      if (!this._composeSemaphoreAcquire()) {
        summary.deferred = batch.length - i;
        break;
      }
      let lock = null;
      let outcome;
      try {
        // eslint-disable-next-line no-await-in-loop
        lock = await this._acquireComposeLock(arn, job.recordingId);
        if (!lock) {
          summary.locked += 1;
          continue;
        }
        summary.attempted += 1;
        let backend = null;
        try {
          // eslint-disable-next-line no-await-in-loop
          backend = await this._backendForRecord(arn, job.record, job.segDir);
        } catch (err) {
          log.warn({ arn, recordingId: job.recordingId, err: err.message },
            'compose reaper could not rebuild the storage backend — output stays local');
        }
        if (!backend) {
          log.warn({ arn, recordingId: job.recordingId, destination: job.record && job.record.destination },
            'compose reaper has no storage backend for this recording — output stays local');
        }
        try {
          // eslint-disable-next-line no-await-in-loop
          const r = await this.runComposeJob({
            arn,
            recordingId: job.recordingId,
            segDir: job.segDir,
            candidates: job.candidates,
            tracks: job.tracks,
            recordingDurationMs: job.recordingDurationMs,
            force: true,
            minLegDurationMs: 500,
            jobId: `resume-${crypto.randomBytes(4).toString('hex')}`,
            backend,
            record: job.record,
          });
          outcome = r.composeStatus;
          if (r.composeStatus === 'degraded') summary.degraded += 1;
          else summary.recovered += 1;
        } catch (err) {
          if (err.retryable) {
            summary.retryable += 1;
            outcome = `retryable: ${err.message}`;
            // eslint-disable-next-line no-await-in-loop
            await this._noteRetryableComposeFailure(arn, job.recordingId, job.segDir, err).catch(() => {});
          } else {
            summary.failed += 1;
            outcome = `failed: ${err.message}`;
            // Stamp terminal-failed so the next sweep doesn't retry a
            // recording whose media is genuinely unrecoverable. Without this
            // the sweep would burn ffmpeg on the same dead legs every boot.
            // eslint-disable-next-line no-await-in-loop
            await this.updateComposedSegment(arn, job.recordingId, null, 'failed',
              { reason: err.code || 'ComposeFailed', message: err.message }, job.segDir).catch(() => {});
          }
        }
      } finally {
        if (lock) {
          // eslint-disable-next-line no-await-in-loop
          try { await lock.release(); } catch (_) {}
        }
        this._composeSemaphoreRelease();
      }
      results.push({ arn, recordingId: job.recordingId, segDir: job.segDir, was: job.status, outcome });
      if (onProgress) { try { onProgress(results[results.length - 1], summary); } catch (_) {} }
    }
    summary.remaining = Math.max(0, jobs.length - (dryRun ? 0 : summary.attempted));
    return { summary, results };
  }

  /**
   * Boot hook + periodic reaper for stranded compose jobs. Idempotent and
   * self-throttling: one pass at a time, `limit` jobs per pass, so a
   * 200-deep backlog drains over several ticks instead of pinning every
   * core on ffmpeg at startup.
   */
  startComposeReaper({ intervalMs = 300000, limit = 5, statuses = ['queued', 'running', 'skipped'] } = {}) {
    if (this._composeReaperTimer) return;
    const pass = async () => {
      if (this._composeReaperRunning) return;
      this._composeReaperRunning = true;
      try {
        const { summary } = await this.resumeStrandedComposeJobs({ statuses, limit });
        if (summary.attempted > 0) {
          log.info({ ...summary }, 'compose reaper pass');
        }
      } catch (err) {
        log.warn({ err: err && err.message }, 'compose reaper pass failed');
      } finally {
        this._composeReaperRunning = false;
      }
    };
    this._composeReaperTimer = setInterval(() => { pass().catch(() => {}); }, intervalMs);
    if (this._composeReaperTimer.unref) this._composeReaperTimer.unref();
    // Kick one pass immediately — the boot-time backlog is the whole point.
    setImmediate(() => { pass().catch(() => {}); });
    return this._composeReaperTimer;
  }

  stopComposeReaper() {
    if (this._composeReaperTimer) {
      clearInterval(this._composeReaperTimer);
      this._composeReaperTimer = null;
    }
  }

  /**
   * Startup sweep: remove `composed.mp4.tmp-*` files left behind by a
   * pod crash mid-compose. Walks the recordings outputDir. Best-effort —
   * a missing dir or unreadable subdir is logged once and skipped.
   * Also creates the stored-media scratch stage, which removes scratch
   * copies left by a process that is no longer running.
   */
  sweepOrphanComposeTmp(rootDir) {
    try { getStage(); } catch (err) { log.warn({ err: err.message }, 'stored-media stage sweep failed'); }
    const root = rootDir || this.outputDir;
    if (!root) return { swept: 0 };
    let swept = 0;
    let scanned = 0;
    let chanDirs;
    try { chanDirs = fs.readdirSync(root); }
    catch (_) { return { swept: 0 }; }
    for (const channel of chanDirs) {
      let recDirs;
      try { recDirs = fs.readdirSync(path.join(root, channel)); }
      catch (_) { continue; }
      for (const rec of recDirs) {
        let entries;
        try { entries = fs.readdirSync(path.join(root, channel, rec)); }
        catch (_) { continue; }
        for (const entry of entries) {
          if (!/^composed\.mp4\.tmp-/.test(entry)) continue;
          scanned += 1;
          const fp = path.join(root, channel, rec, entry);
          try { fs.unlinkSync(fp); swept += 1; }
          catch (_) {}
        }
      }
    }
    if (swept > 0 || scanned > 0) {
      log.info({ root, scanned, swept }, 'compose-tmp sweep');
    }
    return { swept, scanned };
  }

  // The live session a retry entry belongs to, if that recording is still
  // capturing (not yet finalizing).
  _liveSessionForRetry(entry) {
    const live = this.activeRecordings.get(entry.arn);
    return (live && live.recordingId === entry.recordingId && !live._stopping) ? live : null;
  }

  /**
   * A storage backend for a recording, rebuilt from its credential-free
   * storage snapshot (record._storage / a retry entry's `storage`). The
   * channel's current config is used instead only when it still names the
   * same destination, because it carries any per-channel credentials the
   * snapshot omits. Shared by the upload-retry path and the compose reaper.
   */
  async _backendForStorageSnapshot(arn, snapshot) {
    if (!snapshot || !snapshot.destination) throw new Error('no storage snapshot');
    let cfg = null;
    try {
      const ch = this.channelStore && typeof this.channelStore.get === 'function'
        && await this.channelStore.get(arn);
      cfg = (ch && ch.recordingConfiguration) || null;
    } catch (_) { /* fall back to the snapshot */ }
    if (!cfg || (cfg.destination || 'local') !== snapshot.destination) {
      cfg = { destination: snapshot.destination, s3: snapshot.s3 };
    }
    return this._backendFor(cfg);
  }

  /**
   * The credential-free storage snapshot a recording was written for: the
   * `_storage` finalize stamped on its record.json, else one built from the
   * channel's current recording config. Null when neither is available.
   */
  async _storageSnapshotForRecording(arn, recordingId, segDir = null) {
    try {
      const dir = segDir || this.recordingDir(arn, recordingId);
      const rec = JSON.parse(fs.readFileSync(path.join(dir, 'record.json'), 'utf8'));
      if (rec && rec._storage && rec._storage.destination) return rec._storage;
    } catch (_) { /* no on-disk record */ }
    try {
      const ch = this.channelStore && typeof this.channelStore.get === 'function'
        && await this.channelStore.get(arn);
      const cfg = ch && ch.recordingConfiguration;
      if (cfg) return buildStorageSnapshot(cfg.destination || 'local', cfg, this.outputDir);
    } catch (_) { /* channel gone or store down */ }
    return null;
  }

  /**
   * Storage backend for a persisted record (the compose reaper's resumed
   * jobs). Rebuilt from record._storage; a record without one falls back to
   * the channel's config, and a local (or unlabelled) record to local disk.
   * Null when an S3 record's storage cannot be determined.
   */
  async _backendForRecord(arn, record, segDir = null) {
    let snapshot = record && record._storage && record._storage.destination ? record._storage : null;
    if (!snapshot) snapshot = await this._storageSnapshotForRecording(arn, record && record.recordingId, segDir);
    if (!snapshot && (!record || !record.destination || record.destination === 'local')) {
      snapshot = { destination: 'local', outputDir: this.outputDir };
    }
    if (!snapshot) return null;
    return this._backendForStorageSnapshot(arn, snapshot);
  }

  /**
   * Upload-retry `upload` for entries this manager enqueued (segments, legs,
   * composed output, thumbnail). Targets the storage the recording was
   * written for (entry.storage).
   */
  async _uploadRetriedSegment(entry) {
    if (!entry || !entry.localPath || !entry.s3Key || !entry.storage) {
      throw new Error('malformed retry entry');
    }
    if (!fs.existsSync(entry.localPath)) throw new Error('local file missing');
    const backend = await this._backendForStorageSnapshot(entry.arn, entry.storage);
    return backend.putFile(entry.s3Key, entry.localPath, entry.contentType || 'video/mp4');
  }

  /**
   * Upload-retry `onUploaded`: the file is in storage now. A segment of a
   * recording still capturing goes into session.segments (finalize builds
   * the record from those). Otherwise the persisted record is patched by
   * the entry's kind — segments[], the leg's tracks[] entry, composedSegment
   * or thumbnailKey/thumbnailUrl — the key leaves pendingUploads, and a
   * held-back recording.completed (and transcription) is released once no
   * segment or leg upload is pending. Throws when no record exists yet (the
   * recording is mid-finalize) so the queue retries the entry later.
   */
  async _onRetriedSegmentUploaded(entry, result) {
    if (!result || !result.url) throw new Error('retry upload returned no url');
    const kind = UPLOAD_KINDS.has(entry.kind) ? entry.kind : 'segment';
    let size = Number.isFinite(result.size) ? result.size : null;
    if (size == null) { try { size = fs.statSync(entry.localPath).size; } catch (_) { size = 0; } }
    const key = entry.s3Key;
    const file = entry.file || path.basename(entry.localPath);

    if (kind === 'segment') {
      const live = this._liveSessionForRetry(entry);
      if (live) {
        if (!live.segments.find((x) => x.file === file)) {
          live.segments.push({ key, url: result.url, size, file });
          live.segments.sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : 0));
        }
        if (live.failedUploads) live.failedUploads.delete(file);
        return;
      }
    }

    let webhookProfile = null;
    const rec = await this._patchPersistedRecord(entry.arn, entry.recordingId, (r) => {
      if (kind === 'segment') {
        const seg = { key, url: result.url, size };
        if (!Array.isArray(r.segments)) r.segments = [];
        if (!r.segments.some((x) => x.key === key)) {
          r.segments.push(seg);
          r.segments.sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0));
        }
        r.totalSize = r.segments.reduce((acc, x) => acc + (x.size || 0), 0);
        r.sizeBytes = r.totalSize;
        r.s3Url = r.segments[0] ? r.segments[0].url : null;
      } else if (kind === 'leg') {
        const t = (Array.isArray(r.tracks) ? r.tracks : [])
          .find((x) => x && (x.key === key || (entry.legId && x.legId === entry.legId)));
        if (t) {
          t.key = key;
          t.url = result.url;
          t.size = size;
          delete t.uploadStatus;
        }
      } else if (kind === 'composed') {
        if (r.composedSegment && r.composedSegment.key === key) {
          r.composedSegment.url = result.url;
          r.composedSegment.size = size;
          delete r.composedSegment.uploadStatus;
        }
      } else if (kind === 'thumbnail') {
        r.thumbnailKey = key;
        // Same rule as finalize: keep the HTTP route unless storage gave a
        // browser-fetchable http(s) URL.
        if (/^https?:\/\//.test(String(result.url))) r.thumbnailUrl = result.url;
      }
      if (Array.isArray(r.pendingUploads)) r.pendingUploads = r.pendingUploads.filter((k) => k !== key);
      if (Array.isArray(r.failedUploads)) r.failedUploads = r.failedUploads.filter((k) => k !== key);
      _settleUploadStatus(r);
      webhookProfile = _takeDeferredWebhookProfile(r);
    });
    if (!rec) throw new Error('recording record not found');
    log.info({ arn: entry.arn, recordingId: entry.recordingId, kind, key, uploadStatus: rec.uploadStatus },
      'retried upload stored; recording record patched');
    if (webhookProfile) this._releaseDeferredCompletion(entry.arn, rec, webhookProfile);
    if (rec.uploadStatus === 'ok') {
      this._releaseUploadedLocalMedia(rec, rec.path || this.recordingDir(entry.arn, entry.recordingId));
    }
  }

  /**
   * Upload-retry `onExhausted`: storage never accepted the file. The local
   * file is kept; the key moves from pendingUploads to failedUploads (a leg
   * or composed output is marked uploadStatus 'failed' on its own entry). If
   * other media did reach storage, the held-back recording.completed is sent
   * with what is there.
   */
  async _onRetriedSegmentExhausted(entry) {
    const kind = UPLOAD_KINDS.has(entry.kind) ? entry.kind : 'segment';
    const file = entry.file || path.basename(entry.localPath || '');
    if (kind === 'segment') {
      const live = this._liveSessionForRetry(entry);
      if (live) {
        // Not queued any more: finalize's upload pass may enqueue it again.
        const fu = live.failedUploads && live.failedUploads.get(file);
        if (fu) fu.queued = false;
        return;
      }
    }
    let webhookProfile = null;
    const rec = await this._patchPersistedRecord(entry.arn, entry.recordingId, (r) => {
      if (!Array.isArray(r.pendingUploads) || !r.pendingUploads.includes(entry.s3Key)) return;
      r.pendingUploads = r.pendingUploads.filter((k) => k !== entry.s3Key);
      r.failedUploads = [...(r.failedUploads || []).filter((k) => k !== entry.s3Key), entry.s3Key];
      if (kind === 'leg') {
        const t = (Array.isArray(r.tracks) ? r.tracks : []).find((x) => x && x.key === entry.s3Key);
        if (t && !t.url) t.uploadStatus = 'failed';
      } else if (kind === 'composed' && r.composedSegment && r.composedSegment.key === entry.s3Key) {
        r.composedSegment.uploadStatus = 'failed';
      }
      _settleUploadStatus(r);
      webhookProfile = _takeDeferredWebhookProfile(r);
    });
    if (!rec) {
      log.warn({ arn: entry.arn, recordingId: entry.recordingId, kind, key: entry.s3Key },
        'upload retry exhausted for a recording with no persisted record');
      return;
    }
    log.error({ arn: entry.arn, recordingId: entry.recordingId, kind, key: entry.s3Key,
                localPath: entry.localPath, uploadStatus: rec.uploadStatus },
      'upload never reached storage; local file kept');
    if (webhookProfile) this._releaseDeferredCompletion(entry.arn, rec, webhookProfile);
  }

  /**
   * Send the recording.completed webhook (and the transcription enqueue)
   * that finalize held back while segment/leg uploads were pending.
   */
  _releaseDeferredCompletion(arn, rec, profile) {
    this._emitRecordingCompleted(arn, rec, profile);
    this._enqueueTranscription(arn, rec, profile);
  }

  /**
   * Read-modify-write one persisted recording record: the Redis list entry
   * (and the record.json beside the media) when Redis holds it, else the
   * on-disk record.json alone — the same two stores _persistRecord writes
   * and listRecordings reads. `mutate(rec)` edits in place. Returns the
   * updated record, or null when neither store has it. Redis errors
   * propagate so the caller can retry rather than leave the stores split.
   */
  async _patchPersistedRecord(arn, recordingId, mutate) {
    const redis = this.channelStore && this.channelStore.redis;
    if (redis && redis.connected) {
      const listKey = `recordings:${arn}`;
      const items = await redis.client.lRange(listKey, 0, -1);
      for (let i = 0; i < items.length; i++) {
        let rec;
        try { rec = JSON.parse(items[i]); } catch { continue; }
        if (!rec || rec.recordingId !== recordingId) continue;
        mutate(rec);
        await redis.client.lSet(listKey, i, JSON.stringify(rec));
        if (rec.path) {
          try { fs.writeFileSync(path.join(rec.path, 'record.json'), JSON.stringify(rec)); } catch (_) {}
        }
        return rec;
      }
    }
    const jsonPath = path.join(this.recordingDir(arn, recordingId), 'record.json');
    let rec;
    try { rec = JSON.parse(fs.readFileSync(jsonPath, 'utf8')); } catch (_) { return null; }
    if (!rec || rec.recordingId !== recordingId) return null;
    mutate(rec);
    fs.writeFileSync(jsonPath, JSON.stringify(rec));
    return rec;
  }

  /**
   * Send the recording.completed webhook for a persisted record. `profile`
   * is { profile, version, composePerPeer, transcribe } as resolved when the
   * recording ran — finalize passes the live resolution, the deferred
   * upload-pending path passes the copy stashed on the record.
   */
  _emitRecordingCompleted(arn, record, profile) {
    if (!this.webhookDispatcher) return;
    this.webhookDispatcher.emit(arn, 'recording.completed', {
      recordingId: record.recordingId,
      // The recording's REAL clock, carried on the wire.
      //
      // These were never sent, and platform-api had no choice but to
      // synthesize them: `startedAt = Date.now() - durationMs`,
      // `endedAt = Date.now()`, both evaluated at webhook-HANDLING time
      // (platform-api routes/lvsWebhooks.ts:493). That is a different
      // value on every delivery — and platform-api's recording fan-out
      // table keys its sort key on `${startedAt}#${recordingId}`, so a
      // redelivery (retry, dual subscription, replay) of one identical
      // event landed on a DIFFERENT key and produced a SECOND list row
      // for the same call. Observed in live data: recordingId
      // 2026-09-07T10-30-33-757Z-4b2365cf held two fan-out rows whose
      // only difference was 30ms of `startedAt`, byte-identical
      // otherwise. `putRecording`'s "idempotent — re-running the same
      // webhook payload overwrites both tables" docblock was false for
      // exactly this reason.
      //
      // We have both values here — they are on `record` already
      // (:1299-1300) — so the honest fix is to send them and let the
      // consumer's write be deterministic in its own payload.
      startedAt: record.startedAt,
      endedAt: record.endedAt,
      segments: record.segments,
      totalSize: record.totalSize,
      durationMs: record.durationMs,
      destination: record.destination,
      // W8 — thumbnail surfaced to webhook consumers (platform-api
      // persists into video-call-recordings.thumbnailUrl).
      thumbnailUrl: record.thumbnailUrl,
      // NO composedUrl here — deliberately. It used to be sent as
      // `record.composedUrl`, a property nothing in this file ever
      // assigns, so the key was `undefined` at every emit and vanished
      // in JSON.stringify: platform-api (routes/lvsWebhooks.ts) has been
      // reading a field that could never arrive.
      //
      // It cannot be populated from here either. Compose is a
      // fire-and-forget background job kicked off AFTER this webhook
      // (:1656), and it writes `composedSegment` — not `composedUrl` —
      // via updateComposedSegment(). By the time a composed render
      // exists, this webhook has long since fired and never fires again.
      //
      // The composed URL is published two other ways, and those are the
      // supported ones:
      //   * signal `recording.compose.completed` on streamEventsHub
      //     (:4093), carrying composedSegment.url — declared upstream as
      //     sfu.recording.compose.completed;
      //   * pull: GET /api/channels/:arn/recordings/:id/composed-url-current
      //     (api/recordings/composed-url.js), which re-derives it live.
      //
      // Do NOT "fix" this by emitting a compose webhook: platform-api
      // routes webhooks by substring, and a type containing both
      // "recording" and "completed" would be mistaken for a finished
      // recording.
      tracks: record.tracks,
      // Wave 3 / ADR-002 — canonical recording-shape identifier.
      // Platform-api lvsWebhooks reads this to decide whether to
      // enqueue a transcription job (etc.) without re-reading
      // channel config. profileVersion is the registry version at
      // recording-start so in-flight rows finalize under the
      // semantics they began with even after the registry advances.
      recordingProfile: profile.profile,
      profileVersion: profile.version,
      // Denormalized legacy fields — kept alongside recordingProfile
      // for one release window so older lvsWebhooks consumers (that
      // read `transcribe` directly) keep working during the cutover.
      // Remove after platform-api fully migrates.
      composePerPeer: profile.composePerPeer === true,
      transcribe: profile.transcribe === true,
    }).then(
      () => { try { metrics.recordWebhookDelivery('recording.completed', 'ok'); } catch (_) {} },
      () => { try { metrics.recordWebhookDelivery('recording.completed', 'fail'); } catch (_) {} },
    );
  }

  async _persistRecord(arn, record) {
    // Always write a record.json alongside the recording files as a durable fallback.
    if (record.path) {
      try { fs.writeFileSync(path.join(record.path, 'record.json'), JSON.stringify(record)); } catch (_) {}
    }
    const redis = this.channelStore && this.channelStore.redis;
    if (!redis || !redis.connected) return;
    try {
      await redis.client.rPush(`recordings:${arn}`, JSON.stringify(record));
      // Cap the list so unbounded recording history doesn't exhaust Redis
      // memory. Keeps the newest `cap` entries (right end of the list).
      // LVS_RECORDING_LIST_MAX_ENTRIES defaults to 500 — enough for ~41 days
      // of hourly recordings per channel, well above any real-world retention
      // window. Operators can raise it without a redeploy via the env var.
      const cap = parseInt(process.env.LVS_RECORDING_LIST_MAX_ENTRIES, 10) || 500;
      await redis.client.lTrim(`recordings:${arn}`, -cap, -1);
    } catch (err) {
      log.error({ arn, err: err.message }, 'persist failed');
    }
  }

  /**
   * hub#1275 — record the outcome of a mux-repair on the persisted record
   * (the Redis list entry and the record.json beside the media, through
   * _patchPersistedRecord). Called by the repair worker after a successful
   * re-mux (`ok`) and by the queue when it gives up (`truncated`).
   *
   *   legId  — the repair was of one per-peer leg: that track's integrity
   *            and `repair` ('repaired' | 'failed') are set, and the
   *            recording's integrity is recomputed only once no leg is still
   *            queued for repair: 'truncated' if any leg is, 'degraded' (with
   *            muxRepair 'none') if a leg nobody could repair still is,
   *            else 'ok'. Without legId the recording's integrity is set.
   *   s3Key, size — the repaired file was re-uploaded to s3Key and is now
   *            `size` bytes: the segment / track entry for that key gets the
   *            new size, so local-media release (which deletes only a file
   *            whose size matches what storage holds) can release it.
   *
   * Once the recording is no longer 'degraded' its local media is released
   * when RECORDING_DELETE_LOCAL_AFTER_UPLOAD allows. Returns true when the
   * record was updated.
   */
  async markRecordingIntegrity(arn, recordingId, integrity, { legId = null, s3Key = null, size = null } = {}) {
    if (!recordingId || !integrity) return false;
    const valid = integrity === 'ok' || integrity === 'degraded' || integrity === 'truncated';
    if (!valid) return false;
    let rec;
    try {
      rec = await this._patchPersistedRecord(arn, recordingId, (r) => {
        const now = new Date().toISOString();
        const tracks = Array.isArray(r.tracks) ? r.tracks : [];
        if (s3Key && Number.isFinite(size) && size > 0) {
          for (const e of [...tracks, ...(Array.isArray(r.segments) ? r.segments : [])]) {
            if (e && e.key === s3Key) e.size = size;
          }
        }
        if (legId) {
          const t = tracks.find((x) => x && x.legId === legId);
          if (t) {
            t.integrity = integrity;
            if (t.repair === 'queued' || t.repair === 'pending') {
              t.repair = integrity === 'ok' ? 'repaired' : 'failed';
            }
          }
          if (!tracks.some((x) => x && x.repair === 'queued')) {
            if (tracks.some((x) => x && x.integrity === 'truncated')) r.integrity = 'truncated';
            else if (tracks.some((x) => x && x.integrity === 'degraded')) {
              r.integrity = 'degraded';
              r.muxRepair = 'none';
            } else r.integrity = 'ok';
          }
        } else {
          r.integrity = integrity;
        }
        r.integrityUpdatedAt = now;
      });
    } catch (err) {
      log.warn({ arn, recordingId, legId, err: err.message }, 'integrity update failed');
      return false;
    }
    if (!rec) return false;
    if (rec.integrity !== 'degraded' && rec.path) this._releaseUploadedLocalMedia(rec, rec.path);
    return true;
  }

  async listRecordings(arn) {
    const redis = this.channelStore && this.channelStore.redis;
    if (redis && redis.connected) {
      try {
        const items = await redis.client.lRange(`recordings:${arn}`, 0, -1);
        return items.map(it => { try { return JSON.parse(it); } catch { return null; } }).filter(Boolean);
      } catch (err) {
        log.error({ arn, err: err.message }, 'list failed');
      }
    }
    // Filesystem fallback: scan channelDir for record.json files written by _persistRecord.
    try {
      const dir = this.channelDir(arn);
      if (!fs.existsSync(dir)) return [];
      const results = [];
      for (const entry of fs.readdirSync(dir)) {
        const jsonPath = path.join(dir, entry, 'record.json');
        try {
          const raw = fs.readFileSync(jsonPath, 'utf8');
          results.push(JSON.parse(raw));
        } catch (_) {}
      }
      return results.sort((a, b) => (a.startedAt < b.startedAt ? -1 : 1));
    } catch (err) {
      log.error({ arn, err: err.message }, 'fs list failed');
      return [];
    }
  }

  // Three-pass tick:
  //   1. Stop recordings for channels whose producer count is zero.
  //   2. K14: try to START recordings for "wanted" channels not yet
  //      running (handles the DTLS-not-yet-connected race that makes the
  //      inline startRecording call NO_PRODUCERS).
  //   3. If a wanted channel was successfully started OR the channel was
  //      deleted, clear the wanted bit.
  async tick() {
    // Pass 1: stop dead. A per-peer recording whose last producer went away
    // is held open for the reconnect window first (recordingReconnectWindowMs)
    // and resumes if a publisher returns; finalized when the window lapses.
    for (const arn of [...this.activeRecordings.keys()]) {
      const s = this.activeRecordings.get(arn);
      const n = countProducersForChannel(this, arn);
      if (n > 0) {
        if (s && s._reconnectHoldSince != null) {
          log.info({ arn, recordingId: s.recordingId, awayMs: Date.now() - s._reconnectHoldSince },
            'publisher returned within the reconnect window — recording continues');
          s._reconnectHoldSince = null;
        }
        // A single-file recording whose producers were replaced (encoder
        // reconnect): pass 2 finalizes it and records the new producers.
        if (s && !s._stopping && singleFileInputGone(this, arn, s)) {
          if (s._inputGoneAt == null) s._inputGoneAt = Date.now();
          this._wantedChannels.add(arn);
        }
        continue;
      }
      const windowMs = s && !s._stopping && Array.isArray(s.legSessions) ? recordingReconnectWindowMs() : 0;
      if (windowMs > 0) {
        if (s._reconnectHoldSince == null) {
          s._reconnectHoldSince = Date.now();
          log.info({ arn, recordingId: s.recordingId, windowMs },
            'no producers — holding the recording open for the reconnect window');
          continue;
        }
        if (Date.now() - s._reconnectHoldSince < windowMs) continue;
        log.info({ arn, recordingId: s.recordingId, windowMs }, 'reconnect window lapsed — finalizing');
      }
      await this.stopRecording(arn).catch(e => log.error({ arn, err: e.message }, 'tick stop failed'));
    }

    // Pass 2: start wanted (K14).
    for (const arn of [...this._wantedChannels]) {
      if (this.isRunning(arn) || this.pending.has(arn)) continue;
      try {
        const session = await this.startRecording(arn);
        if (session) {
          // Successful start. The wanted bit can be cleared — Pass 1 above
          // will tear down the session when producers drop to zero.
          this._wantedChannels.delete(arn);
        } else {
          // Null return = recording disabled in config OR channel record
          // missing. Previously the wanted bit stayed set and tick would
          // re-attempt forever, spamming the W5 "config disabled" warn.
          // Clear it — caller can re-request if config flips on later.
          log.info({ arn }, 'recording tick — wanted channel not recordable (config/missing), clearing');
          this._wantedChannels.delete(arn);
        }
      } catch (err) {
        // NO_PRODUCERS → DTLS still in handshake; retry next tick.
        // Anything else is non-retryable — clear wanted to avoid looping
        // forever (e.g., recording disabled, INSUFFICIENT_DISK, missing
        // channel record).
        // AWAITING_PARTICIPANTS is retryable for the same reason NO_PRODUCERS
        // is: the condition is expected to change on its own, when the other
        // person joins.
        // LOCK_UNAVAILABLE (Redis down) is retryable too: the start is
        // refused rather than run unfenced, and retried once the lock is back.
        // CONFLICT too: someone holds `recording:<arn>` for a bounded time
        // (a concurrent start, or a finalize on another pod). Dropping the
        // channel on it left a reconnected broadcast unrecorded for good.
        const retryable = err && (err.code === 'NO_PRODUCERS' || err.code === 'AWAITING_PARTICIPANTS'
          || err.code === 'LOCK_UNAVAILABLE' || err.code === 'CONFLICT');
        if (!retryable) {
          log.warn({ arn, err: err && err.message }, 'recording tick — clearing wanted (non-retryable)');
          this._wantedChannels.delete(arn);
        } else {
          // NO_PRODUCERS — but if the channel currently has ZERO producers
          // (publisher dropped off without ever connecting DTLS), retrying
          // forever is pointless and leaks the wanted entry. Only retain
          // wanted when at least one producer exists (i.e., we're racing
          // DTLS, not waiting on a publisher that vanished).
          const producerCount = countProducersForChannel(this, arn);
          if (producerCount === 0) {
            log.info({ arn }, 'recording tick — wanted channel has 0 producers, clearing');
            this._wantedChannels.delete(arn);
          }
        }
      }
    }
  }

  // Tick interval defaults to 1s. Previously 3s, which let brief call
  // sessions (<3s WHIP setup → publish → bye) miss the start window entirely:
  // the tick loop would fire AFTER all producers had already closed, so the
  // first DTLS-completed tick observation came back NO_PRODUCERS and the
  // recording was never created. 1s is still cheap (the pass is O(n) over a
  // tiny set) and matches the timer cadence used by HlsMuxer.requestChannel.
  startTickLoop(intervalMs = 1000) {
    if (this._tickTimer) return;
    this._tickTimer = setInterval(() => this.tick().catch(() => {}), intervalMs);
    this.startLocalJanitor();
  }

  /**
   * Delete this recording's local files that storage verifiably holds
   * (localMediaRelease 'after-upload' mode). Never throws; a no-op for a
   * local destination, with RECORDING_DELETE_LOCAL_AFTER_UPLOAD=false,
   * while a compose for the recording is running on this pod, or while
   * another reader has the recording pinned (storedMediaStage.pinRecording).
   */
  _releaseUploadedLocalMedia(record, segDir, { repairQueued } = {}) {
    if (!record || !segDir || !deleteAfterUploadEnabled()) return null;
    if (this._composeInProgress && (this._composeInProgress.get(record.recordingId) || 0) > 1) return null;
    // Another reader (a clip cut, a mux-repair) is using the local files.
    if (isRecordingPinned(record.recordingId)) return null;
    try {
      const r = releaseLocalMedia(record, segDir, { mode: 'after-upload', repairQueued, root: this.outputDir });
      if (r.removed.length > 0 || r.kept.length > 0) {
        log.info({ recordingId: record.recordingId, removed: r.removed, kept: r.kept, blocker: r.blocker },
          'local recording media released after upload');
      }
      return r;
    } catch (err) {
      log.warn({ recordingId: record.recordingId, err: err.message }, 'local media release failed');
      return null;
    }
  }

  /**
   * Start the per-pod LocalRecordingJanitor (every pod, not leader-elected).
   * Off unless RECORDING_LOCAL_JANITOR_ENABLED=true (see the header of
   * localMediaRelease.js for what reads local files and how each falls back
   * to storage).
   */
  startLocalJanitor() {
    if (this._localJanitor) return this._localJanitor;
    const v = process.env.RECORDING_LOCAL_JANITOR_ENABLED;
    if (v == null || !/^(1|true|on|yes)$/i.test(String(v).trim())) return null;
    this._localJanitor = new LocalRecordingJanitor({
      outputDir: this.outputDir,
      isBusy: (recordingId) => (this._composeInProgress && this._composeInProgress.has(recordingId))
        || isRecordingPinned(recordingId)
        || [...this.activeRecordings.values()].some((s) => s && s.recordingId === recordingId),
    });
    this._localJanitor.start();
    return this._localJanitor;
  }

  /**
   * Finalize every active recording (shutdown). Finalizes run concurrently:
   * each one can wait 15-20 s for ffmpeg to flush, and the shutdown budget
   * (SHUTDOWN_TEARDOWN_MS) is one such wait, not one per recording. Nothing
   * a finalize touches is shared across recordings — the stop lock is per
   * channel (`recording:<arn>`), the Redis index is a per-channel list,
   * uploads and ffmpeg/ffprobe children are per recording, and the compose
   * semaphore is only tried (never waited on) by the background compose
   * kicked after persist — so they are not bounded. One failing finalize
   * does not stop the others. Returns [{ arn, ok, error? }].
   */
  async stopAll() {
    if (this._tickTimer) { clearInterval(this._tickTimer); this._tickTimer = null; }
    if (this._localJanitor) { this._localJanitor.stop(); this._localJanitor = null; }
    this.stopComposeReaper();
    const arns = [...this.activeRecordings.keys()];
    const settled = await Promise.allSettled(arns.map((arn) => this.stopRecording(arn)));
    if (this.thumbnailRecorder && typeof this.thumbnailRecorder.stop === 'function') this.thumbnailRecorder.stop();
    return settled.map((r, i) => {
      if (r.status === 'fulfilled') return { arn: arns[i], ok: true };
      const error = (r.reason && r.reason.message) || String(r.reason);
      log.error({ arn: arns[i], err: error }, 'stopAll — finalize failed');
      return { arn: arns[i], ok: false, error };
    });
  }
}

module.exports = RecordingManager;
