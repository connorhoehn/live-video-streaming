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
    //            transports, consumers, ffmpegProc?, sdpPath?, whipLocation? }
    this.taps = new Map();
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
  async createTap({ arn, kinds = ['audio'], destination, transcode }, restore = null) {
    if (!arn) throw new Error('arn required');
    if (!destination || !destination.type) throw new Error('destination.type required');
    if (!Array.isArray(kinds) || kinds.length === 0) throw new Error('kinds[] required');
    for (const k of kinds) {
      if (k !== 'audio' && k !== 'video') throw new Error(`invalid kind: ${k}`);
    }

    const tapId = (restore && restore.tapId) || this._newTapId();
    const createdAt = (restore && restore.createdAt) || new Date().toISOString();

    let session;
    if (destination.type === 'rtp') {
      session = await this._createRtpTap({ tapId, arn, kinds, destination });
    } else if (destination.type === 'webhook-pcm') {
      session = await this._createWebhookPcmTap({ tapId, arn, kinds, destination });
    } else if (destination.type === 'whip') {
      session = await this._createWhipTap({ tapId, arn, kinds, destination });
    } else {
      throw new Error(`unsupported destination.type: ${destination.type}`);
    }

    const record = { tapId, arn, kinds, destination, transcode: transcode || null, createdAt };
    Object.assign(session, record);
    this.taps.set(tapId, session);
    await this._persist(record);
    log.info({ tapId, arn, kinds, destType: destination.type }, 'tap created');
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

  async _createWebhookPcmTap({ tapId, arn, kinds, destination }) {
    if (!destination.url) throw new Error('destination.url required');
    // Per-participant mode: one PlainTransport+ffmpeg pipeline per non-screen
    // audio producer in the channel, all under this single tap record.
    if (destination.perParticipant) {
      return this._createPerParticipantPcmTap({ tapId, arn, destination });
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
      if (ffmpegProc && !ffmpegProc.killed) { try { ffmpegProc.kill('SIGTERM'); } catch (_) {} }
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
  async _createPerParticipantPcmTap({ tapId, arn, destination }) {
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
          producerId: d.producerId, participantId: d.participantId,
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
  async _startPcmChild({ tapId, arn, destination, sampleRate, chunkMs, producerId, participantId }) {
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
      return { producerId, participantId, transports, consumers, ffmpegProc, sdpPath };
    } catch (err) {
      if (ffmpegProc && !ffmpegProc.killed) { try { ffmpegProc.kill('SIGTERM'); } catch (_) {} }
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
    if (!child) return;
    if (child.ffmpegProc && !child.ffmpegProc.killed) {
      try { child.ffmpegProc.kill('SIGTERM'); } catch (_) {}
    }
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
  async _convergePerParticipantTaps() {
    for (const s of this.taps.values()) {
      if (!s.children || !s.destination || s.destination.type !== 'webhook-pcm'
          || !s.destination.perParticipant) continue;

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

      for (const producerId of toStop) {
        const child = s.children.get(producerId);
        s.children.delete(producerId);
        try { this._stopPcmChild(s.tapId, child); } catch (err) {
          log.warn({ tapId: s.tapId, producerId, err: err.message }, 'child teardown failed');
        }
      }
      for (const d of toStart) {
        try {
          const chunkMs = Math.max(20, Number(s.destination.chunkMs) || 200);
          const child = await this._startPcmChild({
            tapId: s.tapId, arn: s.arn, destination: s.destination,
            sampleRate: this.defaultPcmSampleRate, chunkMs,
            producerId: d.producerId, participantId: d.participantId,
          });
          s.children.set(d.producerId, child);
        } catch (err) {
          log.warn({ tapId: s.tapId, producerId: d.producerId, err: err.message },
            'child pipeline start failed (will retry next converge tick)');
        }
      }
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

      log.info({ tapId, arn, kinds: orderedKinds, location: locationUrl }, 'WHIP tap negotiated');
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
    if (s.ffmpegProc && !s.ffmpegProc.killed) {
      try { s.ffmpegProc.kill('SIGTERM'); } catch (_) {}
    }
    // Per-participant taps: tear down every child pipeline.
    if (s.children) {
      for (const child of s.children.values()) {
        try { this._stopPcmChild(tapId, child); } catch (_) {}
      }
      s.children.clear();
    }
    for (const c of (s.consumers || [])) { try { c.close(); } catch (_) {} }
    for (const t of (s.transports || [])) {
      try { this.transportManager.transports.delete(t.id); } catch (_) {}
      try { t.close(); } catch (_) {}
    }
    if (s.sdpPath) { try { fs.unlinkSync(s.sdpPath); } catch (_) {} }
    // RFC 9725: notify the WHIP endpoint of teardown via DELETE on the
    // resource Location. Best-effort — failures don't block local cleanup.
    if (s.whipLocation && this._whipDelete) {
      try {
        const ok = await this._whipDelete(s.whipLocation, s.destination && s.destination.bearer);
        log.info({ tapId, location: s.whipLocation, ok }, 'WHIP resource DELETE');
      } catch (err) {
        log.warn({ tapId, err: err.message }, 'WHIP resource DELETE failed');
      }
    }
    await this._unpersist(tapId);
    log.info({ tapId }, 'tap deleted');
    return true;
  }

  listTaps(arn) {
    const out = [];
    for (const s of this.taps.values()) {
      if (arn && s.arn !== arn) continue;
      out.push({
        tapId: s.tapId, arn: s.arn, kinds: s.kinds,
        destination: s.destination, transcode: s.transcode || null,
        createdAt: s.createdAt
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

  _encodeRedis(rec) {
    return {
      tapId: rec.tapId,
      arn: rec.arn,
      kinds: JSON.stringify(rec.kinds),
      destination: JSON.stringify(rec.destination),
      transcode: JSON.stringify(rec.transcode || null),
      createdAt: rec.createdAt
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
      createdAt: data.createdAt
    };
  }

  async _persist(rec) {
    if (!this.redisMesh || !this.redisMesh.connected) return;
    try {
      await this.redisMesh.client.hSet(`tap:${rec.tapId}`, this._encodeRedis(rec));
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

  async restoreFromRedis() {
    // Converge live per-participant taps onto the current producer set first —
    // this is how the churn poller (app.js TAP_RESTORE_INTERVAL_MS) picks up
    // new speakers and reaps departed ones. No-op when no per-participant taps
    // exist, and independent of Redis availability.
    try { await this._convergePerParticipantTaps(); } catch (err) {
      log.warn({ err: err.message }, 'per-participant converge failed');
    }
    if (!this.redisMesh || !this.redisMesh.connected) return 0;
    // Use the flag-gated listAllFromRedis() so restoreFromRedis() also benefits
    // from the bucket read path (Wave 8 Stream 8.2 — eliminates KEYS scan here).
    const recs = await this.listAllFromRedis();
    let restored = 0;
    for (const rec of recs) {
      if (this.taps.has(rec.tapId)) continue;
      // Only re-establish if the channel has at least one producer of any
      // requested kind locally (or piped). Otherwise leave the record in Redis
      // for another pod or a future producer to pick up via polling.
      const producers = findProducersForChannel(this, rec.arn, rec.kinds);
      const hasAny = rec.kinds.some(k => producers[k]);
      if (!hasAny) continue;
      try {
        // Same tapId (and createdAt) as the persisted record: createTap
        // re-persists over the same key, and the id the client holds from
        // POST /taps still works for DELETE.
        await this.createTap({
          arn: rec.arn, kinds: rec.kinds,
          destination: rec.destination, transcode: rec.transcode
        }, { tapId: rec.tapId, createdAt: rec.createdAt });
        restored += 1;
      } catch (err) {
        log.warn({ tapId: rec.tapId, err: err.message }, 'restore failed');
      }
    }
    if (restored > 0) log.info({ count: restored }, 'restored taps from Redis');
    return restored;
  }

  async stopAll() {
    for (const tapId of [...this.taps.keys()]) {
      try { await this.deleteTap(tapId); } catch (_) {}
    }
  }
}

module.exports = TapManager;
// Pure helpers exported for unit tests (per-participant churn diffing).
module.exports._desiredAudioProducers = _desiredAudioProducers;
module.exports._diffChildren = _diffChildren;
module.exports._liveCaptionsHeaders = liveCaptionsHeaders;
