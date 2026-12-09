const log = require('../log').child({ subsystem: 'tap-manager' });
// Per-channel "tap" manager: fan-out producers to external consumers
// (transcription, moderation, agentic services, archival, etc.) without
// involving WHEP/HLS clients.
//
// Three destination types:
//   { type: 'rtp', target: 'host:port' } - raw RTP via PlainTransport.connect
//   { type: 'webhook-pcm', url, chunkMs?, perParticipant? } - decode audio to
//       PCM 16k mono via ffmpeg, POST chunkMs frames to url as
//       application/octet-stream. With perParticipant:true, one pipeline per
//       non-screen audio producer (children keyed by producerId under one tap
//       record); each POST adds X-Participant-Id / X-Producer-Id headers and
//       the churn poller converges children as speakers come and go.
//   { type: 'whip', url, bearer? } - outbound WHIP push (v1: opus/vp8 passthru)
//
// Persists to Redis (`tap:<tapId>`) so a pod restart can re-establish taps for
// channels that have producers (others stay in Redis until producer reappears).
//
// Producer churn. Every leg (consumer) watches its producer: on
// `producerclose` / `transportclose` (or the room's producerRemoved /
// producerUnpiped, or an unexpected ffmpeg exit) the tap's media is torn
// down — ffmpeg stopped, consumers and transports closed, a WHIP resource
// DELETEd — and the tap stays listed with `state: 'waiting'`. It re-attaches
// when a producer of a requested kind appears again: RoomManager
// `producerAdded` / MeshPipeManager `producerPiped` schedule a reconcile of
// that channel after TAP_REATTACH_SETTLE_MS (so audio and video of a
// reconnecting publisher land together) for taps already on this pod, and
// the restore poller (TAP_RESTORE_INTERVAL_MS) retries anything missed and
// adopts persisted taps. Per-participant taps do the same per child. Failed
// re-attaches (and ffmpeg crash loops) back off exponentially and stop after
// TAP_REATTACH_MAX_FAILURES consecutive failures (`state: 'failed'`; DELETE
// still works). States: 'active' | 'waiting' | 'failed'.
//
// Ownership. A tap runs on exactly one pod. The persisted record carries
// `owner` (node id) and `ownerSeenAt` (refreshed by the owner on every
// restore tick). A pod adopts a record it is not running only when it owns
// the record's channel (ChannelRouter fenced lease) AND the record has no
// owner, names this pod (its previous incarnation), or its owner stopped
// refreshing for TAP_OWNER_STALE_MS. A pod whose record was adopted by
// another pod stops its copy at its next tick; a pod holding a non-active tap
// for a channel another pod now owns hands it off (clears `owner`). Drain
// (stopAll) keeps records and clears `owner` so the next owner adopts at once.
// Ownership is read from an injected `ownership` ({ nodeId, isLocalOwner(arn),
// ownerNodeIdOf?(arn) }) or derived from the MeshPipeManager's node id and its
// ownership fence (the ChannelRouter). Without either (single-node dev) the
// legacy rule applies: restore wherever a producer is present.
//
// Bucket index (Wave 8 Stream 8.2 — T2-2 fix):
//
//   Legacy listAllFromRedis() / restoreFromRedis() issued `KEYS tap:*` + N×HGETALL
//   — O(keyspace) blocking call. At scale (many taps across many channels) this
//   adds measurable Redis stall time.
//
//   Bucket index maintains 64 Redis SETs keyed `tap:bucket:<0..63>`. Every
//   _persist / _unpersist dual-writes to the matching bucket SET. listAllFromRedis()
//   with TAP_MANAGER_USE_BUCKET=true reads all 64 SETs via SUNION (one round-trip)
//   then fetches each HASH individually — O(taps + buckets), no keyspace scan.
//
//   Bucket assignment: bucketId = fnv1a32(tapId) % TAP_BUCKET_COUNT (64).
//   FNV-1a 32-bit hash — pure JS, no crypto module, consistent across Node versions.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { spawn } = require('child_process');
const http = require('http');
const https = require('https');
const { URL } = require('url');
const sdpTransform = require('sdp-transform');
const { pickFreeUdpPort } = require('../utils/freeUdpPort');
const { TAP_MANAGER_USE_BUCKET } = require('../config/flags');

// Resolve ffmpeg from PATH like RecordingManager does — the previous
// hardcoded /usr/local/bin/ffmpeg is wrong on Apple-Silicon homebrew
// (/opt/homebrew/bin), and the resulting spawn ENOENT was an UNHANDLED
// 'error' event that took the whole SFU down whenever a persisted tap
// re-armed on boot (found 2026-08-25 during the live-captions wave).
const FFMPEG = process.env.FFMPEG_BIN || 'ffmpeg';
const ANNOUNCED_IP = process.env.MESH_ANNOUNCED_IP || '127.0.0.1';

/** Who made a tap: 'channel' (its stream key) or 'operator' (anything else; fails closed). */
function tapCreator(v) { return v === 'channel' ? 'channel' : 'operator'; }

// A WHIP resource Location can carry a capability (a session token in the
// path or query), so logs get its origin only, never the path.
function locationForLog(loc) {
  if (!loc) return null;
  try { return new URL(String(loc)).origin; } catch (_) { return '(relative)'; }
}

function envInt(name, fallback) {
  const n = parseInt(process.env[name], 10);
  return Number.isFinite(n) && n > 0 ? n : fallback;
}
const TAP_RESTORE_INTERVAL_MS = envInt('TAP_RESTORE_INTERVAL_MS', 30000);
const DEFAULT_REATTACH_MAX_FAILURES = envInt('TAP_REATTACH_MAX_FAILURES', 5);
const DEFAULT_REATTACH_SETTLE_MS = envInt('TAP_REATTACH_SETTLE_MS', 1000);
const DEFAULT_OWNER_STALE_MS = envInt('TAP_OWNER_STALE_MS', 3 * TAP_RESTORE_INTERVAL_MS);
const REATTACH_BACKOFF_MAX_MS = 60000;
// A leg that ran this long before ffmpeg died was healthy; its failure
// count starts over instead of accumulating.
const HEALTHY_RUN_MS = 60000;
const FFMPEG_KILL_GRACE_MS = 5000;

function reattachBackoffMs(failures) {
  return Math.min(REATTACH_BACKOFF_MAX_MS, 1000 * 2 ** Math.max(0, failures - 1));
}

/**
 * Stop a tap's ffmpeg so it never outlives its leg: SIGTERM, then SIGKILL if
 * it has not exited after FFMPEG_KILL_GRACE_MS. Marks the process as stopped
 * by us so its exit is not reported as a crash. Idempotent.
 */
function stopFfmpeg(proc) {
  if (!proc || proc._tapStopping) return;
  proc._tapStopping = true;
  const exited = () => proc.exitCode != null || proc.signalCode != null;
  if (exited()) return;
  const timer = setTimeout(() => {
    if (!exited()) { try { proc.kill('SIGKILL'); } catch (_) { /* gone */ } }
  }, FFMPEG_KILL_GRACE_MS);
  if (typeof timer.unref === 'function') timer.unref();
  if (typeof proc.once === 'function') proc.once('exit', () => clearTimeout(timer));
  try { proc.kill('SIGTERM'); } catch (_) { /* gone */ }
}

/**
 * Wire an ffmpeg child's 'error' (spawn failure, e.g. missing binary — must
 * never become an unhandled 'error' that crashes the SFU) and 'exit' to one
 * report: `onExit` runs once, only when the process ended without
 * stopFfmpeg() having been called on it.
 */
function watchFfmpeg(proc, onExit) {
  let reported = false;
  const report = (info) => {
    if (reported) return;
    reported = true;
    if (proc._tapStopping || typeof onExit !== 'function') return;
    try { onExit(info); } catch (_) { /* reporter must not throw into the emitter */ }
  };
  proc.on('error', (error) => report({ error }));
  proc.on('exit', (code, signal) => report({ code, signal }));
}

// ── Bucket index constants ────────────────────────────────────────────────────
const TAP_BUCKET_COUNT = 64;
const TAP_BUCKET_KEY_PREFIX = 'tap:bucket:';

/**
 * FNV-1a 32-bit hash. Returns an unsigned integer in [0, 2^32).
 * Stable across Node versions (no native bindings). Used to assign a tapId to
 * one of the TAP_BUCKET_COUNT bucket SETs so reads are O(buckets) not O(keyspace).
 *
 * @param {string} str
 * @returns {number}
 */
function fnv1a32(str) {
  let hash = 0x811c9dc5; // FNV offset basis
  for (let i = 0; i < str.length; i++) {
    hash ^= str.charCodeAt(i);
    // FNV prime multiplication — keep in 32-bit range via >>> 0.
    hash = (Math.imul(hash, 0x01000193)) >>> 0;
  }
  return hash;
}

/**
 * Return the bucket key for a tapId.
 * @param {string} tapId
 * @returns {string}
 */
function tapBucketKey(tapId) {
  return `${TAP_BUCKET_KEY_PREFIX}${fnv1a32(tapId) % TAP_BUCKET_COUNT}`;
}

function findProducersForChannel({ roomManager, meshPipeManager }, arn, kinds) {
  const wanted = new Set(kinds);
  const out = { audio: null, video: null };
  const room = roomManager.getRoom(arn);
  if (room) {
    for (const part of room.participants.values()) {
      for (const p of part.producers.values()) {
        if (wanted.has(p.kind) && !out[p.kind]) out[p.kind] = p.id;
      }
    }
  }
  if (meshPipeManager) {
    for (const [id, info] of meshPipeManager.pipedProducers) {
      if (info.roomId !== arn) continue;
      if (wanted.has(info.kind) && !out[info.kind]) out[info.kind] = id;
    }
  }
  return out;
}

/**
 * Pure helper (per-participant webhook-pcm taps): given a room's participants
 * Map (participantId -> { producers: Map<producerId, { id, kind }> }), return
 * the desired audio-producer set as [{ producerId, participantId }].
 *
 * Screen-share sub-pids (participantId ending in ':screen') are excluded —
 * live captions want microphones, not system/tab audio.
 *
 * Exported (as a static on TapManager) so the churn-diffing logic is unit
 * testable without faking PlainTransports/ffmpeg.
 *
 * @param {Map<string, {producers: Map}>|null|undefined} participants
 * @returns {Array<{producerId: string, participantId: string}>}
 */
function _desiredAudioProducers(participants) {
  const out = [];
  if (!participants) return out;
  for (const [participantId, part] of participants) {
    if (typeof participantId === 'string' && participantId.endsWith(':screen')) continue;
    if (!part || !part.producers) continue;
    for (const p of part.producers.values()) {
      if (p && p.kind === 'audio') out.push({ producerId: p.id, participantId });
    }
  }
  return out;
}

/**
 * Pure helper: diff the currently-running child pipelines (iterable of
 * producerIds) against the desired producer set from _desiredAudioProducers().
 *
 * Returns { toStart, toStop }:
 *   toStart — desired entries with no running child (start a pipeline)
 *   toStop  — producerIds running a child but no longer desired (tear down)
 *
 * Re-arming is idempotent by construction: a producer that is both current
 * and desired appears in neither list.
 *
 * @param {Iterable<string>} current - producerIds with a running child
 * @param {Array<{producerId: string, participantId: string}>} desired
 * @returns {{toStart: Array<{producerId: string, participantId: string}>, toStop: string[]}}
 */
function _diffChildren(current, desired) {
  const currentSet = new Set(current);
  const desiredIds = new Set(desired.map(d => d.producerId));
  const toStart = desired.filter(d => !currentSet.has(d.producerId));
  const toStop = [...currentSet].filter(id => !desiredIds.has(id));
  return { toStart, toStop };
}

function codecToSdpRtpmap(codec) {
  const [, name] = codec.mimeType.split('/');
  const channels = codec.channels && codec.channels > 1 ? `/${codec.channels}` : '';
  return `${name.toUpperCase()}/${codec.clockRate}${channels}`;
}

function buildSdp({ consumers, ports }) {
  // consumers/ports are parallel arrays in m-line order.
  const lines = [
    'v=0',
    'o=- 0 0 IN IP4 127.0.0.1',
    's=mediasoup-tap',
    'c=IN IP4 127.0.0.1',
    't=0 0'
  ];
  for (let i = 0; i < consumers.length; i++) {
    const c = consumers[i];
    const codec = c.rtpParameters.codecs[0];
    const pt = codec.payloadType;
    const kind = c.kind;
    lines.push(`m=${kind} ${ports[i]} RTP/AVP ${pt}`);
    lines.push(`a=rtpmap:${pt} ${codecToSdpRtpmap(codec)}`);
    lines.push('a=recvonly');
  }
  return lines.join('\n') + '\n';
}

// URL origin (scheme://host[:port]) with default ports dropped and the host
// lower-cased (WHATWG URL does both); null when unparseable.
function urlOrigin(raw) {
  try {
    const u = new URL(raw);
    if (u.protocol !== 'http:' && u.protocol !== 'https:') return null;
    return u.origin;
  } catch (_) { return null; }
}

/**
 * Extra headers for a webhook-pcm POST to the live-captions sidecar, which
 * requires X-Live-Captions-Secret on every POST. Sent only when
 * LIVE_CAPTIONS_SHARED_SECRET and LIVE_CAPTIONS_ORIGIN are both set and the
 * tap URL's origin equals the configured origin exactly (after default-port
 * normalisation), so no other destination ever sees the secret. Read from
 * the environment per tap and kept out of the tap record.
 */
function liveCaptionsHeaders(url) {
  const secret = process.env.LIVE_CAPTIONS_SHARED_SECRET;
  const configured = process.env.LIVE_CAPTIONS_ORIGIN;
  if (!secret || !configured) return {};
  const want = urlOrigin(configured);
  const got = urlOrigin(url);
  if (!want || !got || want !== got) return {};
  return { 'X-Live-Captions-Secret': secret };
}

function postBinary(url, body, headers) {
  return new Promise((resolve, reject) => {
    const u = new URL(url);
    const lib = u.protocol === 'https:' ? https : http;
    const req = lib.request({
      method: 'POST',
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + u.search,
      headers: {
        'Content-Type': 'application/octet-stream',
        'Content-Length': body.length,
        ...headers
      },
      timeout: 5000
    }, (res) => {
      // drain
      res.on('data', () => {});
      res.on('end', () => resolve(res.statusCode));
    });
    req.on('error', reject);
    req.write(body);
    req.end();
  });
}

/**
 * Build an SDP offer for outbound WHIP — `a=sendonly` m-lines, one per
 * consumer, advertising our local UDP listen port + the producer's codec.
 *
 * The receiving WHIP endpoint will answer with its own ip:port + `a=recvonly`;
 * we then connect each PlainTransport to those.
 */
function buildWhipOfferSdp({ consumers, ports, announceIp }) {
  const lines = [
    'v=0',
    `o=- ${Date.now()} 0 IN IP4 ${announceIp}`,
    's=lvs-tap-whip',
    `c=IN IP4 ${announceIp}`,
    't=0 0',
  ];
  for (let i = 0; i < consumers.length; i++) {
    const c = consumers[i];
    const codec = c.rtpParameters.codecs[0];
    const pt = codec.payloadType;
    lines.push(`m=${c.kind} ${ports[i]} RTP/AVP ${pt}`);
    lines.push(`a=rtpmap:${pt} ${codecToSdpRtpmap(codec)}`);
    if (codec.parameters) {
      const fmtp = Object.entries(codec.parameters)
        .map(([k, v]) => `${k}=${v}`)
        .join(';');
      if (fmtp) lines.push(`a=fmtp:${pt} ${fmtp}`);
    }
    lines.push('a=sendonly');
  }
  return lines.join('\r\n') + '\r\n';
}

/**
 * Default WHIP offer/answer client. POSTs an SDP offer to the WHIP URL,
 * returns the SDP answer body + resolved Location URL (per RFC 9725 the
 * 201 Created carries the resource URL used for DELETE on teardown).
 *
 * Tests inject an alternate implementation via TapManager({ whipPost: ... }).
 */
function defaultWhipPost(url, offerSdp, bearer) {
  return new Promise((resolve, reject) => {
    let u;
    try { u = new URL(url); } catch (err) { return reject(err); }
    const lib = u.protocol === 'https:' ? https : http;
    const headers = {
      'Content-Type': 'application/sdp',
      'Accept': 'application/sdp',
      'Content-Length': Buffer.byteLength(offerSdp),
    };
    if (bearer) headers['Authorization'] = `Bearer ${bearer}`;
    const req = lib.request({
      method: 'POST',
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + (u.search || ''),
      headers,
      timeout: 8000,
    }, (res) => {
      let body = '';
      res.on('data', chunk => { body += chunk; });
      res.on('end', () => {
        if (res.statusCode !== 201) {
          return reject(new Error(`WHIP endpoint returned ${res.statusCode}: ${body.slice(0, 200)}`));
        }
        let locationUrl = res.headers && res.headers.location;
        if (locationUrl && !/^https?:/i.test(locationUrl)) {
          try { locationUrl = new URL(locationUrl, url).toString(); } catch (_) { /* keep raw */ }
        }
        resolve({ answerSdp: body, locationUrl: locationUrl || null });
      });
    });
    req.on('timeout', () => req.destroy(new Error('WHIP request timed out')));
    req.on('error', reject);
    req.write(offerSdp);
    req.end();
  });
}

function defaultWhipDelete(locationUrl, bearer) {
  return new Promise((resolve) => {
    let u;
    try { u = new URL(locationUrl); } catch (_) { return resolve(false); }
    const lib = u.protocol === 'https:' ? https : http;
    const headers = {};
    if (bearer) headers['Authorization'] = `Bearer ${bearer}`;
    const req = lib.request({
      method: 'DELETE',
      hostname: u.hostname,
      port: u.port || (u.protocol === 'https:' ? 443 : 80),
      path: u.pathname + (u.search || ''),
      headers,
      timeout: 4000,
    }, (res) => {
      res.on('data', () => {});
      res.on('end', () => resolve(res.statusCode >= 200 && res.statusCode < 300));
    });
    req.on('timeout', () => { try { req.destroy(); } catch (_) {} resolve(false); });
    req.on('error', () => resolve(false));
    req.end();
  });
}

class TapManager {
  constructor({
    router, routerFor, transportManager, channelStore, roomManager, meshPipeManager, redisMesh,
    defaultPcmSampleRate = 16000,
    // Injectable WHIP transport for tests. `whipPost(url, sdp, bearer)` returns
    // `{ answerSdp, locationUrl }`; `whipDelete(url, bearer)` returns boolean.
    whipPost = defaultWhipPost,
    whipDelete = defaultWhipDelete,
    // { nodeId, isLocalOwner(arn) -> boolean, ownerNodeIdOf?(arn) -> Promise<nodeId|null> }.
    // Optional: derived from meshPipeManager.nodeId + meshPipeManager.ownershipFence
    // (the ChannelRouter) when absent. See setOwnership().
    ownership = null,
    maxReattachFailures = DEFAULT_REATTACH_MAX_FAILURES,
    reattachSettleMs = DEFAULT_REATTACH_SETTLE_MS,
    ownerStaleMs = DEFAULT_OWNER_STALE_MS,
    now = () => Date.now(),
  }) {
    this.router = router;
    // Optional per-channel router resolver (app.js: transportManager.routerForRoom).
    this._routerResolver = routerFor || null;
    this.transportManager = transportManager;
    this.channelStore = channelStore;
    this.roomManager = roomManager;
    this.meshPipeManager = meshPipeManager;
    this.redisMesh = redisMesh;
    this.defaultPcmSampleRate = defaultPcmSampleRate;
    this._whipPost = whipPost;
    this._whipDelete = whipDelete;
    // tapId -> { tapId, arn, kinds, destination, transcode, createdAt,
    //            state, transports, consumers, ffmpegProc?, sdpPath?,
    //            whipLocation?, children? }
    this.taps = new Map();
    this._ownershipOpt = ownership;
    this._derivedOwnership = null;
    this.maxReattachFailures = maxReattachFailures;
    this.reattachSettleMs = reattachSettleMs;
    this.ownerStaleMs = ownerStaleMs;
    this._now = now;
    this._chain = Promise.resolve();
    this._pendingReconcile = new Map(); // arn -> timer
    this._stopped = false;
    this._unsubscribers = [];
    this._wireProducerEvents();
  }

  /**
   * Explicit ownership wiring: `{ nodeId, isLocalOwner(arn), ownerNodeIdOf?(arn) }`.
   * Takes precedence over the MeshPipeManager-derived default.
   */
  setOwnership(ownership) {
    this._ownershipOpt = ownership || null;
  }

  /** The ownership view, or null when unknown (single-node / not wired). */
  _ownership() {
    const o = this._ownershipOpt;
    if (o && o.nodeId && typeof o.isLocalOwner === 'function') return o;
    const mpm = this.meshPipeManager;
    const fence = mpm && mpm.ownershipFence;
    const nodeId = mpm && mpm.nodeId;
    if (!nodeId || !fence || typeof fence.fencingToken !== 'function') return null;
    const cached = this._derivedOwnership;
    if (cached && cached.fence === fence && cached.nodeId === nodeId) return cached;
    this._derivedOwnership = {
      fence,
      nodeId,
      // A live fenced channel lease held by this pod.
      isLocalOwner: (arn) => fence.fencingToken(arn) != null,
      ownerNodeIdOf: typeof fence.readLeaseOwner === 'function'
        ? async (arn) => { const row = await fence.readLeaseOwner(arn); return row ? row.nodeId : null; }
        : null,
    };
    return this._derivedOwnership;
  }

  _wireProducerEvents() {
    const sub = (emitter, event, fn) => {
      if (!emitter || typeof emitter.on !== 'function') return;
      emitter.on(event, fn);
      this._unsubscribers.push(() => {
        try {
          if (typeof emitter.off === 'function') emitter.off(event, fn);
          else if (typeof emitter.removeListener === 'function') emitter.removeListener(event, fn);
        } catch (_) { /* best-effort */ }
      });
    };
    const added = (ev) => { if (ev && ev.roomId) this._scheduleReconcile(ev.roomId); };
    const gone = (ev) => { if (ev && ev.producerId) this._onProducerGone(ev.producerId); };
    sub(this.roomManager, 'producerAdded', added);
    sub(this.roomManager, 'producerRemoved', gone);
    sub(this.meshPipeManager, 'producerPiped', added);
    sub(this.meshPipeManager, 'producerUnpiped', gone);
  }

  /** Run `fn` after every earlier reconcile/restore pass has settled. */
  _serialize(fn) {
    const run = this._chain.then(fn, fn);
    this._chain = run.catch(() => undefined);
    return run;
  }

  _scheduleReconcile(arn) {
    if (this._stopped || !arn || this._pendingReconcile.has(arn)) return;
    // Only channels with a tap on this pod; adopting persisted taps is the
    // poller's job (a Redis scan per producer event would be too costly).
    let any = false;
    for (const s of this.taps.values()) { if (s.arn === arn) { any = true; break; } }
    if (!any) return;
    const timer = setTimeout(() => {
      this._pendingReconcile.delete(arn);
      this._serialize(() => this._reconcileChannel(arn)).catch((err) => {
        log.warn({ arn, err: err.message }, 'tap reconcile failed');
      });
    }, this.reattachSettleMs);
    if (typeof timer.unref === 'function') timer.unref();
    this._pendingReconcile.set(arn, timer);
  }

  /** Converge and re-attach this pod's taps on one channel (event-driven). */
  async _reconcileChannel(arn) {
    if (this._stopped) return;
    await this._convergePerParticipantTaps(arn);
    await this._reattachWaitingTaps(arn);
  }

  _isPerParticipant(s) {
    return Boolean(s.destination && s.destination.type === 'webhook-pcm' && s.destination.perParticipant);
  }

  /** The kinds a tap's media can carry (webhook-pcm is audio-only). */
  _mediaKinds(s) {
    return s.destination && s.destination.type === 'webhook-pcm' ? ['audio'] : s.kinds;
  }

  _recordOf(s) {
    return {
      tapId: s.tapId, arn: s.arn, kinds: s.kinds, destination: s.destination,
      transcode: s.transcode || null, createdAt: s.createdAt,
      createdBy: tapCreator(s.createdBy),
    };
  }

  _newSession(record) {
    return {
      ...record,
      state: 'waiting',
      gen: 0,
      failures: 0,
      nextAttemptAt: 0,
      attachedAt: 0,
      transports: [],
      consumers: [],
      ...(this._isPerParticipant(record) ? { children: new Map(), childFailures: new Map() } : {}),
    };
  }

  _ffmpegExitHook(s) {
    return ({ producerId, proc, code, signal, error }) => {
      const info = { code, signal, err: error && error.message };
      if (producerId == null) {
        if (s.ffmpegProc === proc) this._legLost(s, s.gen, 'ffmpeg-exit', info);
        return;
      }
      const child = s.children && s.children.get(producerId);
      if (child && child.ffmpegProc === proc) this._childLost(s, child, 'ffmpeg-exit', info);
    };
  }

  /**
   * Build the tap's media (transports, consumers, ffmpeg / WHIP session) from
   * the channel's current producers and watch every leg. Throws NO_PRODUCERS
   * when nothing to consume exists.
   */
  async _attachMedia(s) {
    const gen = ++s.gen;
    const { tapId, arn, kinds, destination } = s;
    const onFfmpegExit = this._ffmpegExitHook(s);
    s.attaching = true;
    let media;
    try {
      if (destination.type === 'rtp') {
        media = await this._createRtpTap({ tapId, arn, kinds, destination });
      } else if (destination.type === 'webhook-pcm') {
        media = await this._createWebhookPcmTap({ tapId, arn, destination, onFfmpegExit });
      } else if (destination.type === 'whip') {
        media = await this._createWhipTap({ tapId, arn, kinds, destination });
      } else {
        throw new Error(`unsupported destination.type: ${destination.type}`);
      }
    } finally {
      s.attaching = false;
    }
    if (s.deleted || s.gen !== gen) {
      // Deleted (or drained) while negotiating: the media is nobody's.
      await this._detachMedia({ tapId, destination, ...media, deleted: true });
      const e = new Error('tap removed while attaching');
      e.code = 'TAP_REMOVED';
      throw e;
    }
    Object.assign(s, media);
    s.state = 'active';
    s.attachedAt = this._now();
    if (s.children) {
      if (!s.childFailures) s.childFailures = new Map();
      for (const child of s.children.values()) this._watchChild(s, child);
    } else {
      for (const c of s.consumers || []) {
        const lost = (reason) => () => this._legLost(s, gen, reason);
        if (typeof c.on === 'function') {
          c.on('producerclose', lost('producerclose'));
          c.on('transportclose', lost('transportclose'));
        }
      }
    }
  }

  _watchChild(s, child) {
    for (const c of child.consumers || []) {
      if (typeof c.on !== 'function') continue;
      c.on('producerclose', () => this._childLost(s, child, 'producerclose'));
      c.on('transportclose', () => this._childLost(s, child, 'transportclose'));
    }
  }

  /**
   * Tear down a tap's media: ffmpeg stopped (no orphan), consumers and
   * transports closed, SDP removed, WHIP resource DELETEd. A live session's
   * fields are reset for the next attach; a deleted one keeps them.
   */
  async _detachMedia(s) {
    if (!s.deleted) s.gen = (s.gen || 0) + 1; // invalidate the old legs' watchers
    stopFfmpeg(s.ffmpegProc);
    if (s.children) {
      for (const child of s.children.values()) {
        try { this._stopPcmChild(s.tapId, child); } catch (_) {}
      }
      s.children.clear();
    }
    for (const c of (s.consumers || [])) { try { c.close(); } catch (_) {} }
    for (const t of (s.transports || [])) {
      try { this.transportManager.transports.delete(t.id); } catch (_) {}
      try { t.close(); } catch (_) {}
    }
    if (s.sdpPath) { try { fs.unlinkSync(s.sdpPath); } catch (_) {} }
    const whipLocation = s.whipLocation;
    if (!s.deleted) {
      s.ffmpegProc = null;
      s.consumers = [];
      s.transports = [];
      s.sdpPath = null;
      s.whipLocation = null;
    }
    // RFC 9725: notify the WHIP endpoint of teardown via DELETE on the
    // resource Location. Best-effort — failures don't block local cleanup.
    if (whipLocation && this._whipDelete) {
      try {
        const ok = await this._whipDelete(whipLocation, s.destination && s.destination.bearer);
        log.info({ tapId: s.tapId, locationOrigin: locationForLog(whipLocation), ok }, 'WHIP resource DELETE');
      } catch (err) {
        log.warn({ tapId: s.tapId, err: err.message }, 'WHIP resource DELETE failed');
      }
    }
  }

  _noteFailure(s) {
    s.failures += 1;
    s.nextAttemptAt = this._now() + reattachBackoffMs(s.failures);
    if (s.failures >= this.maxReattachFailures) s.state = 'failed';
  }

  /** A leg of a single-pipeline tap lost its producer, transport or ffmpeg. */
  _legLost(s, gen, reason, info = {}) {
    if (s.deleted || s.gen !== gen || s.state !== 'active') return;
    s.state = 'waiting';
    if (reason === 'ffmpeg-exit') {
      if (this._now() - (s.attachedAt || 0) >= HEALTHY_RUN_MS) s.failures = 0;
      this._noteFailure(s);
    } else {
      s.failures = 0;
      s.nextAttemptAt = 0;
    }
    log.warn({ tapId: s.tapId, arn: s.arn, reason, ...info, state: s.state, failures: s.failures },
      'tap leg lost; media torn down');
    this._detachMedia(s).catch(() => undefined);
    if (s.state === 'waiting') this._scheduleReconcile(s.arn);
  }

  /** One per-participant child lost its producer, transport or ffmpeg. */
  _childLost(s, child, reason, info = {}) {
    if (s.deleted || !s.children || s.children.get(child.producerId) !== child) return;
    s.children.delete(child.producerId);
    try { this._stopPcmChild(s.tapId, child); } catch (_) {}
    if (!s.childFailures) s.childFailures = new Map();
    if (reason === 'ffmpeg-exit') {
      const healthy = Date.now() - (child.startedAt || 0) >= HEALTHY_RUN_MS;
      const n = healthy ? 0 : (s.childFailures.get(child.producerId) || 0);
      s.childFailures.set(child.producerId, n + 1);
    } else {
      s.childFailures.delete(child.producerId);
    }
    s.state = s.children.size > 0 ? 'active' : 'waiting';
    log.warn({ tapId: s.tapId, producerId: child.producerId, reason, ...info }, 'per-participant tap child lost');
    this._scheduleReconcile(s.arn);
  }

  /** Room/mesh said a producer is gone — covers legs whose consumer events did not fire. */
  _onProducerGone(producerId) {
    for (const s of [...this.taps.values()]) {
      if (s.children) {
        const child = s.children.get(producerId);
        if (child) this._childLost(s, child, 'producerclose');
      } else if (s.state === 'active' && (s.consumers || []).some((c) => c && c.producerId === producerId)) {
        this._legLost(s, s.gen, 'producerclose');
      }
    }
  }

  /**
   * Re-attach waiting single-pipeline taps whose channel has a producer of a
   * requested kind again, and rebuild active ones that are missing a kind
   * whose producer has since appeared. Bounded by failure backoff.
   */
  async _reattachWaitingTaps(arnFilter) {
    for (const s of [...this.taps.values()]) {
      if (s.children || s.deleted || s.attaching) continue;
      if (arnFilter && s.arn !== arnFilter) continue;
      if (this.taps.get(s.tapId) !== s) continue;
      // An ffmpeg that died without its exit being seen (e.g. a spawn
      // failure reported before the leg was recorded) counts as a crash.
      const proc = s.ffmpegProc;
      if (s.state === 'active' && proc && !proc._tapStopping
          && (proc.pid === undefined || proc.exitCode != null || proc.signalCode != null)) {
        this._legLost(s, s.gen, 'ffmpeg-exit');
      }
      const kinds = this._mediaKinds(s);
      const producers = findProducersForChannel(this, s.arn, kinds);
      if (s.state === 'active') {
        const attached = new Set((s.consumers || []).map((c) => c && c.kind));
        const missing = kinds.filter((k) => !attached.has(k) && producers[k]);
        if (missing.length === 0) continue;
        log.info({ tapId: s.tapId, arn: s.arn, missing }, 'tap missing a kind that is now published; re-attaching');
        await this._detachMedia(s);
        s.state = 'waiting';
        s.nextAttemptAt = 0;
      }
      if (s.state !== 'waiting') continue;
      if (this._now() < s.nextAttemptAt) continue;
      if (!kinds.some((k) => producers[k])) continue;
      try {
        await this._attachMedia(s);
        log.info({ tapId: s.tapId, arn: s.arn }, 'tap re-attached to replacement producer');
      } catch (err) {
        if (err.code === 'NO_PRODUCERS' || err.code === 'TAP_REMOVED') continue;
        this._noteFailure(s);
        log.warn({ tapId: s.tapId, arn: s.arn, err: err.message, failures: s.failures, state: s.state },
          'tap re-attach failed');
      }
    }
  }

  /** May this pod (which owns the channel) take over `rec`? */
  _canAdopt(rec, own) {
    if (!rec.owner || rec.owner === own.nodeId) return true;
    return this._now() - (rec.ownerSeenAt || 0) > this.ownerStaleMs;
  }

  /** Start the persisted taps this pod should run and is not running. */
  async _adoptRecords(recs, own) {
    let restored = 0;
    for (const rec of recs) {
      if (this._stopped) break;
      if (this.taps.has(rec.tapId)) continue;
      if (own) {
        if (!own.isLocalOwner(rec.arn)) continue;
        if (!this._canAdopt(rec, own)) continue;
      } else {
        // No ownership view (single node): only where a producer is present.
        const producers = findProducersForChannel(this, rec.arn, rec.kinds);
        if (!rec.kinds.some((k) => producers[k])) continue;
      }
      try {
        // Same tapId (and createdAt) as the persisted record: createTap
        // re-persists over the same key, and the id the client holds from
        // POST /taps still works for DELETE.
        await this.createTap({
          arn: rec.arn, kinds: rec.kinds,
          destination: rec.destination, transcode: rec.transcode,
          createdBy: rec.createdBy,
        }, { tapId: rec.tapId, createdAt: rec.createdAt, allowWaiting: Boolean(own) });
        restored += 1;
        if (own && rec.owner && rec.owner !== own.nodeId) {
          log.info({ tapId: rec.tapId, arn: rec.arn, previousOwner: rec.owner }, 'adopted tap from a departed owner');
        }
      } catch (err) {
        log.warn({ tapId: rec.tapId, err: err.message }, 'restore failed');
      }
    }
    return restored;
  }

  /**
   * Refresh `ownerSeenAt` on every tap this pod runs; stop the local copy of
   * any tap whose record another pod has since adopted.
   */
  async _heartbeat(own) {
    for (const s of [...this.taps.values()]) {
      if (s.deleted || this.taps.get(s.tapId) !== s) continue;
      let cur = null;
      try {
        const data = await this.redisMesh.client.hGetAll(`tap:${s.tapId}`);
        cur = data && data.tapId ? this._decodeRedis(data) : null;
      } catch (_) { continue; }
      if (cur && cur.owner && cur.owner !== own.nodeId) {
        if (this.taps.get(s.tapId) !== s) continue;
        this.taps.delete(s.tapId);
        s.deleted = true;
        await this._detachMedia(s);
        log.warn({ tapId: s.tapId, arn: s.arn, owner: cur.owner }, 'tap adopted by another pod; stopped local copy');
        continue;
      }
      await this._persist(this._recordOf(s));
    }
  }

  /**
   * A tap that is not delivering, for a channel another pod now owns, moves
   * there: stop it here and clear `owner` so the channel owner adopts it.
   */
  async _handOffForeignTaps(own) {
    if (typeof own.ownerNodeIdOf !== 'function') return;
    for (const s of [...this.taps.values()]) {
      if (s.deleted || s.attaching || s.state === 'active') continue;
      if (own.isLocalOwner(s.arn)) continue;
      let other;
      try { other = await own.ownerNodeIdOf(s.arn); } catch (_) { continue; }
      if (!other || other === own.nodeId) continue;
      if (this.taps.get(s.tapId) !== s || s.state === 'active' || s.attaching) continue;
      this.taps.delete(s.tapId);
      s.deleted = true;
      await this._detachMedia(s);
      await this._releaseRecord(s.tapId, own.nodeId);
      log.info({ tapId: s.tapId, arn: s.arn, channelOwner: other }, 'tap handed off to the channel owner');
    }
  }

  /** Clear `owner` on a persisted record this node owns (compare, then write). */
  async _releaseRecord(tapId, nodeId) {
    if (!this.redisMesh || !this.redisMesh.connected) return;
    try {
      const data = await this.redisMesh.client.hGetAll(`tap:${tapId}`);
      if (!data || !data.tapId) return;
      const cur = this._decodeRedis(data);
      if (cur.owner !== nodeId) return;
      await this.redisMesh.client.hSet(`tap:${tapId}`, this._encodeRedis(cur, { owner: '', ownerSeenAt: 0 }));
    } catch (err) {
      log.warn({ tapId, err: err.message }, 'tap ownership release failed');
    }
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

  _newTapId() {
    return 'tap_' + crypto.randomBytes(8).toString('hex');
  }

  /**
   * @param {object} spec  { arn, kinds, destination, transcode } (the API body)
   * @param {object} [restore]  restoreFromRedis() only: { tapId, createdAt }
   *   of the persisted record, so a re-armed tap keeps the id the client was
   *   given by POST /taps and can still DELETE it.
   */
  // `createdBy`: 'channel' when the channel's own stream key made the tap,
  // otherwise 'operator' (the admin token, or a record from before this field
  // existed). DELETE lets a stream key remove only 'channel' taps, so a
  // missing or unknown value fails closed to 'operator'.
  async createTap({ arn, kinds = ['audio'], destination, transcode, createdBy }, restore = null) {
    if (!arn) throw new Error('arn required');
    if (!destination || !destination.type) throw new Error('destination.type required');
    if (!Array.isArray(kinds) || kinds.length === 0) throw new Error('kinds[] required');
    for (const k of kinds) {
      if (k !== 'audio' && k !== 'video') throw new Error(`invalid kind: ${k}`);
    }

    const tapId = (restore && restore.tapId) || this._newTapId();
    const createdAt = (restore && restore.createdAt) || new Date().toISOString();
    if (!['rtp', 'webhook-pcm', 'whip'].includes(destination.type)) {
      throw new Error(`unsupported destination.type: ${destination.type}`);
    }

    const record = {
      tapId, arn, kinds, destination, transcode: transcode || null, createdAt,
      createdBy: tapCreator(createdBy),
    };
    const s = this._newSession(record);
    try {
      await this._attachMedia(s);
    } catch (err) {
      // An API create fails as before (NO_PRODUCERS -> 409). A restore that
      // adopts the tap keeps it, waiting for a producer (or backing off).
      if (!(restore && restore.allowWaiting) || err.code === 'TAP_REMOVED') throw err;
      if (err.code !== 'NO_PRODUCERS') this._noteFailure(s);
      log.info({ tapId, arn, err: err.message, state: s.state }, 'tap restored without media; waiting');
    }
    this.taps.set(tapId, s);
    await this._persist(record);
    log.info({ tapId, arn, kinds, destType: destination.type, state: s.state }, 'tap created');
    return record;
  }

  async _createRtpTap({ tapId, arn, kinds, destination }) {
    const [host, portStr] = String(destination.target || '').split(':');
    const port = Number(portStr);
    if (!host || !port) throw new Error('destination.target must be host:port');

    const producers = findProducersForChannel(this, arn, kinds);
    const transports = [];
    const consumers = [];
    try {
      for (const kind of kinds) {
        const producerId = producers[kind];
        if (!producerId) continue;
        const t = await this._routerFor(arn).createPlainTransport({
          listenInfo: { protocol: 'udp', ip: '0.0.0.0', announcedAddress: ANNOUNCED_IP },
          rtcpMux: true,
          comedia: false
        });
        await t.connect({ ip: host, port });
        const c = await t.consume({
          producerId,
          rtpCapabilities: this._routerFor(arn).rtpCapabilities,
          paused: false
        });
        this.transportManager.transports.set(t.id, {
          transport: t, type: 'plain-tap', createdAt: new Date(), roomId: arn, tapId
        });
        transports.push(t);
        consumers.push(c);
      }
      if (consumers.length === 0) {
        const e = new Error('no producers in channel for requested kinds');
        e.code = 'NO_PRODUCERS';
        throw e;
      }
      return { transports, consumers };
    } catch (err) {
      for (const c of consumers) { try { c.close(); } catch (_) {} }
      for (const t of transports) {
        try { this.transportManager.transports.delete(t.id); } catch (_) {}
        try { t.close(); } catch (_) {}
      }
      throw err;
    }
  }

  async _createWebhookPcmTap({ tapId, arn, destination, onFfmpegExit }) {
    if (!destination.url) throw new Error('destination.url required');
    // Per-participant mode: one PlainTransport+ffmpeg pipeline per non-screen
    // audio producer in the channel, all under this single tap record.
    if (destination.perParticipant) {
      return this._createPerParticipantPcmTap({ tapId, arn, destination, onFfmpegExit });
    }
    // Force audio-only for PCM webhook (video is meaningless for whisper-style consumers).
    const audioOnly = ['audio'];
    const sampleRate = this.defaultPcmSampleRate;
    const chunkMs = Math.max(20, Number(destination.chunkMs) || 200);
    const bytesPerChunk = Math.round(sampleRate * (chunkMs / 1000)) * 2; // mono s16le

    const producers = findProducersForChannel(this, arn, audioOnly);
    if (!producers.audio) {
      const e = new Error('no audio producer in channel');
      e.code = 'NO_PRODUCERS';
      throw e;
    }

    const transports = [];
    const consumers = [];
    const ports = [];
    let ffmpegProc = null;
    let sdpPath = null;
    try {
      const t = await this._routerFor(arn).createPlainTransport({
        listenInfo: { protocol: 'udp', ip: '127.0.0.1', announcedAddress: '127.0.0.1' },
        rtcpMux: true,
        comedia: false
      });
      const port = await pickFreeUdpPort();
      await t.connect({ ip: '127.0.0.1', port });
      const c = await t.consume({
        producerId: producers.audio,
        rtpCapabilities: this._routerFor(arn).rtpCapabilities,
        paused: false
      });
      this.transportManager.transports.set(t.id, {
        transport: t, type: 'plain-tap', createdAt: new Date(), roomId: arn, tapId
      });
      transports.push(t);
      consumers.push(c);
      ports.push(port);

      const sdp = buildSdp({ consumers, ports });
      const tmpDir = process.env.TAP_TMP_DIR || '/tmp/taps';
      try { fs.mkdirSync(tmpDir, { recursive: true }); } catch (_) {}
      sdpPath = path.join(tmpDir, `${tapId}.sdp`);
      fs.writeFileSync(sdpPath, sdp);

      const ffmpegArgs = [
        '-protocol_whitelist', 'file,udp,rtp',
        '-i', sdpPath,
        '-ac', '1',
        '-ar', String(sampleRate),
        '-f', 's16le',
        '-'
      ];
      ffmpegProc = spawn(FFMPEG, ffmpegArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
      // A failed spawn (bad FFMPEG_BIN, missing binary) must degrade THIS
      // tap, never crash the SFU via an unhandled 'error' event.
      ffmpegProc.on('error', (err) => {
        log.error({ tapId, err: err && err.message }, 'tap ffmpeg spawn failed');
      });
      ffmpegProc.stderr.on('data', d => {
        const s = d.toString().trim();
        if (s) log.debug({ tapId, output: s.split('\n').pop() }, 'ffmpeg output');
      });
      ffmpegProc.on('exit', (code, sig) => {
        log.info({ tapId, code, signal: sig }, 'ffmpeg exited');
      });
      {
        const proc = ffmpegProc;
        watchFfmpeg(proc, (info) => onFfmpegExit && onFfmpegExit({ producerId: null, proc, ...info }));
      }

      // Reassemble stdout into fixed-size chunks then POST each.
      let buf = Buffer.alloc(0);
      const headers = {
        'X-Tap-Id': tapId,
        'X-Channel-Arn': arn,
        'X-Sample-Rate': String(sampleRate),
        'X-Encoding': 'pcm_s16le',
        'X-Channels': '1',
        ...liveCaptionsHeaders(destination.url)
      };
      ffmpegProc.stdout.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= bytesPerChunk) {
          const out = buf.subarray(0, bytesPerChunk);
          buf = buf.subarray(bytesPerChunk);
          postBinary(destination.url, Buffer.from(out), headers).catch(err => {
            log.warn({ tapId, err: err.message }, 'webhook POST failed');
          });
        }
      });

      return { transports, consumers, ffmpegProc, sdpPath };
    } catch (err) {
      stopFfmpeg(ffmpegProc);
      if (sdpPath) { try { fs.unlinkSync(sdpPath); } catch (_) {} }
      for (const c of consumers) { try { c.close(); } catch (_) {} }
      for (const t of transports) {
        try { this.transportManager.transports.delete(t.id); } catch (_) {}
        try { t.close(); } catch (_) {}
      }
      throw err;
    }
  }

  /**
   * Collect the desired audio-producer set for a per-participant tap on `arn`:
   * every non-screen audio producer in the local room, plus mesh-piped audio
   * producers from remote pods (deduped by participantId, local wins).
   *
   * @param {string} arn
   * @returns {Array<{producerId: string, participantId: string|null}>}
   */
  _collectDesiredAudioProducers(arn) {
    const room = this.roomManager.getRoom(arn);
    const out = _desiredAudioProducers(room && room.participants);
    const seenProducers = new Set(out.map(d => d.producerId));
    const seenParticipants = new Set(out.map(d => d.participantId));
    if (this.meshPipeManager) {
      for (const [id, info] of this.meshPipeManager.pipedProducers) {
        if (!info || info.roomId !== arn || info.kind !== 'audio') continue;
        const pid = info.participantId;
        if (typeof pid === 'string' && pid.endsWith(':screen')) continue;
        if (seenProducers.has(id)) continue;
        if (pid != null && seenParticipants.has(pid)) continue; // local pipeline wins
        out.push({ producerId: id, participantId: pid != null ? pid : null });
      }
    }
    return out;
  }

  /**
   * Per-participant webhook-pcm tap: one PlainTransport+ffmpeg pipeline per
   * non-screen audio producer, all children keyed by producerId under ONE tap
   * record. Children re-derive from live producers on restore/churn — only
   * the tap record (arn + destination incl. perParticipant) is persisted.
   */
  async _createPerParticipantPcmTap({ tapId, arn, destination, onFfmpegExit }) {
    const sampleRate = this.defaultPcmSampleRate;
    const chunkMs = Math.max(20, Number(destination.chunkMs) || 200);

    const desired = this._collectDesiredAudioProducers(arn);
    if (desired.length === 0) {
      const e = new Error('no audio producer in channel');
      e.code = 'NO_PRODUCERS';
      throw e;
    }

    const children = new Map(); // producerId -> child pipeline
    let firstErr = null;
    for (const d of desired) {
      try {
        const child = await this._startPcmChild({
          tapId, arn, destination, sampleRate, chunkMs,
          producerId: d.producerId, participantId: d.participantId, onFfmpegExit,
        });
        children.set(d.producerId, child);
      } catch (err) {
        // Partial failure is tolerated — the churn poller retries missing
        // children on the next converge tick. Only fail the create if NO
        // child could start.
        if (!firstErr) firstErr = err;
        log.warn({ tapId, arn, producerId: d.producerId, err: err.message },
          'per-participant child pipeline failed to start');
      }
    }
    if (children.size === 0) throw firstErr || new Error('no child pipelines started');

    // transports/consumers stay empty at the session level — deleteTap walks
    // `children` for per-participant taps.
    return { perParticipant: true, children, transports: [], consumers: [] };
  }

  /**
   * Start one PCM pipeline (PlainTransport → ffmpeg → chunked POSTs) for a
   * single audio producer. Mirrors the single-producer webhook-pcm path but
   * adds X-Participant-Id / X-Producer-Id headers so the sink can demux
   * per-speaker streams.
   *
   * @returns {Promise<{producerId, participantId, transports, consumers, ffmpegProc, sdpPath}>}
   */
  async _startPcmChild({ tapId, arn, destination, sampleRate, chunkMs, producerId, participantId, onFfmpegExit }) {
    const bytesPerChunk = Math.round(sampleRate * (chunkMs / 1000)) * 2; // mono s16le
    const transports = [];
    const consumers = [];
    let ffmpegProc = null;
    let sdpPath = null;
    try {
      const t = await this._routerFor(arn).createPlainTransport({
        listenInfo: { protocol: 'udp', ip: '127.0.0.1', announcedAddress: '127.0.0.1' },
        rtcpMux: true,
        comedia: false
      });
      const port = await pickFreeUdpPort();
      await t.connect({ ip: '127.0.0.1', port });
      const c = await t.consume({
        producerId,
        rtpCapabilities: this._routerFor(arn).rtpCapabilities,
        paused: false
      });
      this.transportManager.transports.set(t.id, {
        transport: t, type: 'plain-tap', createdAt: new Date(), roomId: arn, tapId
      });
      transports.push(t);
      consumers.push(c);

      const sdp = buildSdp({ consumers: [c], ports: [port] });
      const tmpDir = process.env.TAP_TMP_DIR || '/tmp/taps';
      try { fs.mkdirSync(tmpDir, { recursive: true }); } catch (_) {}
      // producerId is a uuid in production; sanitize defensively for the path.
      const safeProducer = String(producerId).replace(/[^a-zA-Z0-9_-]/g, '_');
      sdpPath = path.join(tmpDir, `${tapId}_${safeProducer}.sdp`);
      fs.writeFileSync(sdpPath, sdp);

      const ffmpegArgs = [
        '-protocol_whitelist', 'file,udp,rtp',
        '-i', sdpPath,
        '-ac', '1',
        '-ar', String(sampleRate),
        '-f', 's16le',
        '-'
      ];
      ffmpegProc = spawn(FFMPEG, ffmpegArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
      ffmpegProc.on('error', (err) => {
        log.error({ tapId, producerId, err: err && err.message }, 'per-participant ffmpeg spawn failed');
      });
      ffmpegProc.stderr.on('data', d => {
        const s = d.toString().trim();
        if (s) log.debug({ tapId, producerId, output: s.split('\n').pop() }, 'ffmpeg output');
      });
      ffmpegProc.on('exit', (code, sig) => {
        log.info({ tapId, producerId, participantId, code, signal: sig }, 'per-participant ffmpeg exited');
      });
      {
        const proc = ffmpegProc;
        watchFfmpeg(proc, (info) => onFfmpegExit && onFfmpegExit({ producerId, proc, ...info }));
      }

      const headers = {
        'X-Tap-Id': tapId,
        'X-Channel-Arn': arn,
        'X-Sample-Rate': String(sampleRate),
        'X-Encoding': 'pcm_s16le',
        'X-Channels': '1',
        'X-Participant-Id': participantId != null ? String(participantId) : '',
        'X-Producer-Id': String(producerId),
        ...liveCaptionsHeaders(destination.url)
      };
      let buf = Buffer.alloc(0);
      ffmpegProc.stdout.on('data', (chunk) => {
        buf = Buffer.concat([buf, chunk]);
        while (buf.length >= bytesPerChunk) {
          const out = buf.subarray(0, bytesPerChunk);
          buf = buf.subarray(bytesPerChunk);
          postBinary(destination.url, Buffer.from(out), headers).catch(err => {
            log.warn({ tapId, producerId, err: err.message }, 'webhook POST failed');
          });
        }
      });

      log.info({ tapId, arn, producerId, participantId }, 'per-participant PCM child started');
      return { producerId, participantId, transports, consumers, ffmpegProc, sdpPath, startedAt: Date.now() };
    } catch (err) {
      stopFfmpeg(ffmpegProc);
      if (sdpPath) { try { fs.unlinkSync(sdpPath); } catch (_) {} }
      for (const c of consumers) { try { c.close(); } catch (_) {} }
      for (const t of transports) {
        try { this.transportManager.transports.delete(t.id); } catch (_) {}
        try { t.close(); } catch (_) {}
      }
      throw err;
    }
  }

  /** Tear down one per-participant child pipeline (idempotent, best-effort). */
  _stopPcmChild(tapId, child) {
    if (!child || child.stopped) return;
    child.stopped = true;
    stopFfmpeg(child.ffmpegProc);
    for (const c of (child.consumers || [])) { try { c.close(); } catch (_) {} }
    for (const t of (child.transports || [])) {
      try { this.transportManager.transports.delete(t.id); } catch (_) {}
      try { t.close(); } catch (_) {}
    }
    if (child.sdpPath) { try { fs.unlinkSync(child.sdpPath); } catch (_) {} }
    log.info({ tapId, producerId: child.producerId, participantId: child.participantId },
      'per-participant PCM child stopped');
  }

  /**
   * Converge every live per-participant tap onto the current producer set:
   * start children for new audio producers, tear down children whose producer
   * (or ffmpeg process) is gone. Driven by the existing tap churn poller
   * (restoreFromRedis every TAP_RESTORE_INTERVAL_MS). Idempotent — a child
   * whose producer is still live is left untouched.
   */
  async _convergePerParticipantTaps(arnFilter = null) {
    for (const s of [...this.taps.values()]) {
      if (!this._isPerParticipant(s) || s.deleted) continue;
      if (arnFilter && s.arn !== arnFilter) continue;
      if (!s.children) s.children = new Map();
      if (!s.childFailures) s.childFailures = new Map();

      // A child whose ffmpeg already exited is dead weight — remove it first
      // so the diff below restarts the pipeline while the producer is live.
      for (const [producerId, child] of [...s.children]) {
        const proc = child.ffmpegProc;
        const dead = proc && (proc.killed || (proc.exitCode !== undefined && proc.exitCode !== null));
        if (dead) {
          s.children.delete(producerId);
          try { this._stopPcmChild(s.tapId, child); } catch (_) {}
        }
      }

      const desired = this._collectDesiredAudioProducers(s.arn);
      const { toStart, toStop } = _diffChildren(s.children.keys(), desired);
      const desiredIds = new Set(desired.map((d) => d.producerId));
      for (const id of [...s.childFailures.keys()]) {
        if (!desiredIds.has(id)) s.childFailures.delete(id);
      }

      for (const producerId of toStop) {
        const child = s.children.get(producerId);
        s.children.delete(producerId);
        try { this._stopPcmChild(s.tapId, child); } catch (err) {
          log.warn({ tapId: s.tapId, producerId, err: err.message }, 'child teardown failed');
        }
      }
      for (const d of toStart) {
        // Bounded: a producer whose pipeline keeps failing is left alone.
        if ((s.childFailures.get(d.producerId) || 0) >= this.maxReattachFailures) continue;
        try {
          const chunkMs = Math.max(20, Number(s.destination.chunkMs) || 200);
          const child = await this._startPcmChild({
            tapId: s.tapId, arn: s.arn, destination: s.destination,
            sampleRate: this.defaultPcmSampleRate, chunkMs,
            producerId: d.producerId, participantId: d.participantId,
            onFfmpegExit: this._ffmpegExitHook(s),
          });
          if (s.deleted) { this._stopPcmChild(s.tapId, child); break; }
          s.children.set(d.producerId, child);
          this._watchChild(s, child);
        } catch (err) {
          s.childFailures.set(d.producerId, (s.childFailures.get(d.producerId) || 0) + 1);
          log.warn({ tapId: s.tapId, producerId: d.producerId, err: err.message },
            'child pipeline start failed (will retry next converge tick)');
        }
      }
      s.state = s.children.size > 0 ? 'active' : 'waiting';
    }
  }

  async _createWhipTap({ tapId, arn, kinds, destination }) {
    // RFC 9725 outbound WHIP push.
    //
    // Flow:
    //   1. Pick a free local UDP port per kind, create a PlainTransport (no
    //      connect yet — we don't know the remote ip:port).
    //   2. Consume the producer paused so we learn the negotiated rtpParameters
    //      (PT, clockRate, fmtp) without RTP yet flowing.
    //   3. Build an SDP offer with `a=sendonly` m-lines advertising our local
    //      port + codec; POST to the WHIP URL.
    //   4. Parse the 201 SDP answer; for each m-line, connect the matching
    //      PlainTransport to the answer's `c=`/`m=` ip:port.
    //   5. Resume each consumer — RTP starts flowing.
    //   6. Stash the Location URL so deleteTap() can DELETE the WHIP resource.
    if (!destination.url) throw new Error('destination.url required');

    const producers = findProducersForChannel(this, arn, kinds);
    const transports = [];
    const consumers = [];
    const localPorts = [];
    const orderedKinds = [];

    try {
      for (const kind of kinds) {
        const producerId = producers[kind];
        if (!producerId) continue;
        const t = await this._routerFor(arn).createPlainTransport({
          listenInfo: { protocol: 'udp', ip: '0.0.0.0', announcedAddress: ANNOUNCED_IP },
          rtcpMux: true,
          comedia: false,
        });
        const c = await t.consume({
          producerId,
          rtpCapabilities: this._routerFor(arn).rtpCapabilities,
          paused: true,
        });
        this.transportManager.transports.set(t.id, {
          transport: t, type: 'plain-tap', createdAt: new Date(), roomId: arn, tapId,
        });
        transports.push(t);
        consumers.push(c);
        // mediasoup exposes the actual listening port on transport.tuple.localPort
        // (RTCP shares it under rtcpMux:true). Fall back to listenInfo if the
        // mock under test didn't populate tuple.
        const localPort =
          (t.tuple && t.tuple.localPort) ||
          (t._listenInfo && t._listenInfo.port) ||
          0;
        if (!localPort) {
          throw new Error('PlainTransport did not expose a local UDP port');
        }
        localPorts.push(localPort);
        orderedKinds.push(kind);
      }

      if (consumers.length === 0) {
        const e = new Error('no producers in channel for requested kinds');
        e.code = 'NO_PRODUCERS';
        throw e;
      }

      const offerSdp = buildWhipOfferSdp({ consumers, ports: localPorts, announceIp: ANNOUNCED_IP });
      const { answerSdp, locationUrl } = await this._whipPost(destination.url, offerSdp, destination.bearer);

      const parsed = sdpTransform.parse(answerSdp);
      const globalConn = parsed && parsed.connection && parsed.connection.ip;
      const media = (parsed && parsed.media) || [];
      if (media.length < consumers.length) {
        throw new Error(`WHIP answer has ${media.length} m-line(s), expected ${consumers.length}`);
      }
      for (let i = 0; i < consumers.length; i++) {
        const m = media[i];
        const remoteIp = (m.connection && m.connection.ip) || globalConn;
        const remotePort = m.port;
        if (!remoteIp || !remotePort) {
          throw new Error(`WHIP answer m-line ${i} (${orderedKinds[i]}) missing ip/port`);
        }
        await transports[i].connect({ ip: remoteIp, port: remotePort });
      }
      for (const c of consumers) {
        try { await c.resume(); } catch (err) {
          log.warn({ tapId, err: err.message }, 'consumer resume failed');
        }
      }

      log.info({ tapId, arn, kinds: orderedKinds, locationOrigin: locationForLog(locationUrl) }, 'WHIP tap negotiated');
      return { transports, consumers, whipLocation: locationUrl };
    } catch (err) {
      for (const c of consumers) { try { c.close(); } catch (_) {} }
      for (const t of transports) {
        try { this.transportManager.transports.delete(t.id); } catch (_) {}
        try { t.close(); } catch (_) {}
      }
      throw err;
    }
  }

  async deleteTap(tapId) {
    const s = this.taps.get(tapId);
    if (!s) return false;
    this.taps.delete(tapId);
    s.deleted = true;
    await this._detachMedia(s);
    await this._unpersist(tapId);
    log.info({ tapId }, 'tap deleted');
    return true;
  }

  /**
   * Taps running on this pod. `state`: 'active' (media attached and
   * delivering), 'waiting' (its producer went away; re-attaches when a
   * replacement appears), 'failed' (re-attach kept failing; DELETE and
   * recreate).
   */
  listTaps(arn) {
    const out = [];
    for (const s of this.taps.values()) {
      if (arn && s.arn !== arn) continue;
      out.push({
        tapId: s.tapId, arn: s.arn, kinds: s.kinds,
        destination: s.destination, transcode: s.transcode || null,
        createdAt: s.createdAt,
        createdBy: tapCreator(s.createdBy),
        state: s.state || 'active',
      });
    }
    return out;
  }

  /**
   * List all persisted taps from Redis, optionally filtering by ARN.
   *
   * Read-path selection (Wave 8 Stream 8.2):
   *   - TAP_MANAGER_USE_BUCKET=true (default) → `_listBucket()`: SUNION across
   *     64 bucket SETs + N×HGETALL. No KEYS scan; O(taps + buckets).
   *   - TAP_MANAGER_USE_BUCKET=false → `_listLegacy()`: KEYS 'tap:*' fallback
   *     (preserved for operator rollback / debugging).
   *
   * @param {string} [arn] - optional ARN filter
   * @returns {Promise<object[]>}
   */
  async listAllFromRedis(arn) {
    if (!this.redisMesh || !this.redisMesh.connected) return [];
    const recs = TAP_MANAGER_USE_BUCKET
      ? await this._listBucket()
      : await this._listLegacy();
    if (!arn) return recs;
    return recs.filter(r => r.arn === arn);
  }

  /**
   * Legacy KEYS-scan list path (preserved for fallback / rollback).
   *
   * Issues `KEYS tap:*` — O(keyspace), blocking. Kept so operators can flip
   * TAP_MANAGER_USE_BUCKET=false during a migration window without losing
   * functionality.
   *
   * @returns {Promise<object[]>}
   */
  async _listLegacy() {
    const keys = await this.redisMesh.client.keys('tap:*');
    const out = [];
    for (const k of keys) {
      // Skip bucket-index keys that match the glob (tap:bucket:<N>).
      if (k.startsWith(TAP_BUCKET_KEY_PREFIX)) continue;
      const data = await this.redisMesh.client.hGetAll(k);
      if (!data || !data.tapId) continue;
      out.push(this._decodeRedis(data));
    }
    return out;
  }

  /**
   * Bucket-index list path (Wave 8 Stream 8.2).
   *
   * Reads all 64 bucket SETs via a single SUNION call, then fetches each
   * tap HASH individually. No KEYS scan — O(taps + buckets) with bounded
   * Redis blocking per individual command.
   *
   * Falls back to `_listLegacy()` on SUNION error (e.g. old Redis version
   * or network hiccup) to preserve correctness during degraded operation.
   *
   * @returns {Promise<object[]>}
   */
  async _listBucket() {
    const bucketKeys = [];
    for (let i = 0; i < TAP_BUCKET_COUNT; i++) {
      bucketKeys.push(`${TAP_BUCKET_KEY_PREFIX}${i}`);
    }
    let tapIds = [];
    try {
      const result = await this.redisMesh.client.sUnion(bucketKeys);
      if (Array.isArray(result)) tapIds = result;
    } catch (err) {
      log.warn({ err: err && err.message }, '_listBucket: SUNION failed; falling back to legacy KEYS scan');
      return this._listLegacy();
    }

    // Migration safety: if bucket result is empty, check whether legacy
    // KEYS would find taps (dual-write skew during a rolling deploy where
    // old pods haven't started writing buckets yet).
    if (tapIds.length === 0) {
      let legacyCount = 0;
      try {
        const legacyKeys = await this.redisMesh.client.keys('tap:*');
        legacyCount = legacyKeys.filter(k => !k.startsWith(TAP_BUCKET_KEY_PREFIX)).length;
      } catch (_) { /* best-effort */ }
      if (legacyCount > 0) {
        log.warn(
          { legacyCount },
          '_listBucket: bucket index is empty but legacy KEYS found taps — dual-write skew during rolling deploy'
        );
        return this._listLegacy();
      }
    }

    const out = [];
    for (const tapId of tapIds) {
      const data = await this.redisMesh.client.hGetAll(`tap:${tapId}`);
      if (!data || !data.tapId) continue;
      out.push(this._decodeRedis(data));
    }
    return out;
  }

  _encodeRedis(rec, { owner = '', ownerSeenAt = 0 } = {}) {
    return {
      tapId: rec.tapId,
      arn: rec.arn,
      kinds: JSON.stringify(rec.kinds),
      destination: JSON.stringify(rec.destination),
      transcode: JSON.stringify(rec.transcode || null),
      createdAt: rec.createdAt,
      createdBy: tapCreator(rec.createdBy),
      // The pod running this tap, and when it last said so (ms epoch).
      owner: owner || '',
      ownerSeenAt: String(ownerSeenAt || 0),
    };
  }

  _decodeRedis(data) {
    let kinds = ['audio'], destination = {}, transcode = null;
    try { kinds = JSON.parse(data.kinds); } catch (_) {}
    try { destination = JSON.parse(data.destination); } catch (_) {}
    try { transcode = JSON.parse(data.transcode); } catch (_) {}
    return {
      tapId: data.tapId, arn: data.arn,
      kinds, destination, transcode,
      createdAt: data.createdAt,
      createdBy: tapCreator(data.createdBy),
      owner: data.owner || '',
      ownerSeenAt: Number(data.ownerSeenAt) || 0,
    };
  }

  async _persist(rec) {
    if (!this.redisMesh || !this.redisMesh.connected) return;
    try {
      const own = this._ownership();
      await this.redisMesh.client.hSet(`tap:${rec.tapId}`, this._encodeRedis(rec, own
        ? { owner: own.nodeId, ownerSeenAt: this._now() }
        : {}));
    } catch (err) {
      log.warn({ tapId: rec.tapId, err: err.message }, 'persist failed');
    }
    // Bucket dual-write — always-on regardless of TAP_MANAGER_USE_BUCKET so
    // the bucket is warm before the flag is ever read. Best-effort — the tap
    // HASH is the source of truth; the bucket SET is the fast-path index.
    try { await this.redisMesh.client.sAdd(tapBucketKey(rec.tapId), rec.tapId); } catch (_) { /* best-effort */ }
  }

  async _unpersist(tapId) {
    if (!this.redisMesh || !this.redisMesh.connected) return;
    try { await this.redisMesh.client.del(`tap:${tapId}`); } catch (_) {}
    // Bucket dual-write — remove from bucket SET. Always-on, best-effort.
    try { await this.redisMesh.client.sRem(tapBucketKey(tapId), tapId); } catch (_) { /* best-effort */ }
  }

  /**
   * The restore / churn poller (app.js, every TAP_RESTORE_INTERVAL_MS):
   * converge per-participant taps, re-attach waiting taps, then — with an
   * ownership view — hand off taps for channels another pod owns, refresh
   * this pod's ownership of the taps it runs, and adopt persisted taps for
   * channels this pod owns. Returns how many taps were started from Redis.
   */
  async restoreFromRedis() {
    return this._serialize(async () => {
      if (this._stopped) return 0;
      try { await this._convergePerParticipantTaps(); } catch (err) {
        log.warn({ err: err.message }, 'per-participant converge failed');
      }
      const own = this._ownership();
      try { await this._reattachWaitingTaps(null); } catch (err) {
        log.warn({ err: err.message }, 'tap re-attach pass failed');
      }
      if (!this.redisMesh || !this.redisMesh.connected) return 0;
      if (own) {
        try { await this._handOffForeignTaps(own); } catch (err) {
          log.warn({ err: err.message }, 'tap hand-off pass failed');
        }
        try { await this._heartbeat(own); } catch (err) {
          log.warn({ err: err.message }, 'tap ownership refresh failed');
        }
      }
      // Use the flag-gated listAllFromRedis() so restoreFromRedis() also benefits
      // from the bucket read path (Wave 8 Stream 8.2 — eliminates KEYS scan here).
      const recs = await this.listAllFromRedis();
      const restored = await this._adoptRecords(recs, own);
      if (restored > 0) log.info({ count: restored }, 'restored taps from Redis');
      return restored;
    });
  }

  /**
   * Drain: tear down every tap's media (ffmpeg, transports, WHIP resource)
   * but keep the Redis records, releasing this pod's ownership so the pod
   * that next owns each channel adopts the tap immediately.
   */
  async stopAll() {
    this._stopped = true;
    for (const timer of this._pendingReconcile.values()) clearTimeout(timer);
    this._pendingReconcile.clear();
    for (const unsub of this._unsubscribers.splice(0)) unsub();
    const own = this._ownership();
    for (const s of [...this.taps.values()]) {
      this.taps.delete(s.tapId);
      s.deleted = true;
      try { await this._detachMedia(s); } catch (_) {}
      if (own) await this._releaseRecord(s.tapId, own.nodeId);
    }
  }
}

module.exports = TapManager;
// Pure helpers exported for unit tests (per-participant churn diffing).
module.exports._desiredAudioProducers = _desiredAudioProducers;
module.exports._diffChildren = _diffChildren;
module.exports._locationForLog = locationForLog;
module.exports._liveCaptionsHeaders = liveCaptionsHeaders;
