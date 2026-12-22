// Per-channel HLS pipeline manager.
// For each active channel, creates: PlainTransport → Consumer → FFmpeg subprocess
// FFmpeg consumes RTP (described by an SDP file) and writes playlist.m3u8 + .ts segments.
//
// ABR (Phase D5): when HLS_ABR_ENABLED=true, FFmpeg transcodes a ladder of N renditions
// (libx264 video + aac audio) and we write a master.m3u8 with #EXT-X-STREAM-INF entries.
// Default ladder is 1080p/720p/480p + audio-only; override via HLS_LADDER (JSON).
//
// Pattern mirrors src/api/test/egress.js — RTP egress to a local ffmpeg port instead
// of an external pod. Producer lookup mirrors src/api/channels/whep.js findProducerOfKind.

const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const { EventEmitter } = require('events');
const { spawn } = require('child_process');
const log = require('../log').child({ subsystem: 'hls' });
const metrics = require('../observability/metrics');

// Default ABR ladder. Heights/bitrates loosely match IVS basic-channel renditions.
const DEFAULT_LADDER = [
  { name: '1080p', height: 1080, width: 1920, bitrate: 4500000, codec: 'avc1.640028' },
  { name: '720p',  height: 720,  width: 1280, bitrate: 2500000, codec: 'avc1.4d401f' },
  { name: '480p',  height: 480,  width: 854,  bitrate: 1200000, codec: 'avc1.42c01e' },
  { name: 'audio', audioOnly: true, bitrate: 96000, codec: 'mp4a.40.2' }
];

function loadLadder() {
  const raw = process.env.HLS_LADDER;
  if (!raw) return DEFAULT_LADDER;
  try {
    const arr = JSON.parse(raw);
    if (!Array.isArray(arr) || arr.length === 0) throw new Error('ladder must be non-empty array');
    return arr;
  } catch (e) {
    log.warn({ err: e.message }, 'invalid HLS_LADDER, falling back to defaults');
    return DEFAULT_LADDER;
  }
}

// How long a stopped session's files stay on disk, so viewers can finish the
// last segments (the playlist window is 6 segments, 12 s by default).
const DEFAULT_RETENTION_MS = 60_000;
// At boot, session directories nothing has written to for this long are
// leftovers of a crashed process. A live ffmpeg rewrites its playlist every
// segment, so this never matches another node sharing the same HLS_DIR.
const STALE_SESSION_DIR_MS = 10 * 60_000;
// Every session writes to its own `<outputDir>/<channel>/s-<time>-<random>`.
// Only directories with this name are ever deleted.
const SESSION_DIR_RE = /^s-[0-9a-z]+-[0-9a-f]{8}$/;

function retentionMsFromEnv() {
  const n = parseInt(process.env.HLS_RETENTION_MS, 10);
  return Number.isFinite(n) && n >= 0 ? n : DEFAULT_RETENTION_MS;
}

/** HLS_TIME_SEC (whole seconds, at least 1), or `dflt` when unset or invalid. */
function segmentSeconds(dflt) {
  const n = parseInt(process.env.HLS_TIME_SEC, 10);
  return Number.isFinite(n) && n >= 1 ? n : dflt;
}

// Build per-rendition output args appended after the shared `-i sdp` input.
// `programDateTime` (a timed-metadata queue is wired) adds program_date_time
// to every rendition, as the single-rendition path does: the DATERANGE
// tags served on rendition playlists need #EXT-X-PROGRAM-DATE-TIME.
function buildAbrOutputs({ ladder, dir, hasVideo, hasAudio, programDateTime = false, segmentSec = 2 }) {
  const args = [];
  const hlsFlags = programDateTime
    ? 'delete_segments+independent_segments+program_date_time'
    : 'delete_segments+independent_segments';
  for (const r of ladder) {
    if (r.audioOnly) {
      if (!hasAudio) continue;
      args.push(
        '-map', '0:a',
        '-c:a', 'aac',
        '-b:a', `${Math.round((r.bitrate || 96000) / 1000)}k`,
        '-hls_time', String(segmentSec),
        '-hls_list_size', '6',
        '-hls_flags', hlsFlags,
        '-hls_segment_filename', path.join(dir, `${r.name}_%05d.ts`),
        '-f', 'hls',
        path.join(dir, `${r.name}.m3u8`)
      );
    } else {
      if (!hasVideo) continue;
      const vbk = Math.round(r.bitrate / 1000);
      const maxk = Math.round(vbk * 1.1);
      const bufk = vbk * 2;
      // hub#796: per-rendition codec choice (h264 default, hevc optional)
      const codec = r.videoCodec === 'hevc' ? 'libx265' : 'libx264';
      const useFmp4 = codec === 'libx265'; // HEVC requires fMP4 container
      args.push(
        '-map', '0:v',
        '-c:v', codec
      );
      if (codec === 'libx264') {
        args.push(
          '-preset', 'veryfast',
          '-tune', 'zerolatency',
          '-profile:v', r.height >= 1080 ? 'high' : (r.height >= 720 ? 'main' : 'baseline')
        );
      } else {
        // libx265 presets and tuning
        args.push(
          '-preset', 'veryfast',
          '-tune', 'zerolatency',
          '-tag:v', 'hvc1'
        );
      }
      args.push(
        '-b:v', `${vbk}k`,
        '-maxrate', `${maxk}k`,
        '-bufsize', `${bufk}k`,
        '-s', `${r.width}x${r.height}`,
        '-g', String(30 * segmentSec),
        '-keyint_min', String(30 * segmentSec),
        '-sc_threshold', '0'
      );
      if (hasAudio) {
        args.push('-map', '0:a', '-c:a', 'aac', '-b:a', '96k');
      }
      if (useFmp4) {
        args.push(
          '-hls_segment_type', 'fmp4',
          '-hls_fmp4_init_filename', `${r.name}_init.mp4`,
          '-hls_segment_filename', path.join(dir, `${r.name}_%05d.m4s`)
        );
      } else {
        args.push(
          '-hls_segment_filename', path.join(dir, `${r.name}_%05d.ts`)
        );
      }
      args.push(
        '-hls_time', String(segmentSec),
        '-hls_list_size', '6',
        '-hls_flags', hlsFlags,
        '-f', 'hls',
        path.join(dir, `${r.name}.m3u8`)
      );
    }
  }
  return args;
}

function writeMasterPlaylist({ ladder, dir, hasVideo, hasAudio }) {
  const lines = ['#EXTM3U', '#EXT-X-VERSION:6'];
  for (const r of ladder) {
    if (r.audioOnly) {
      if (!hasAudio) continue;
      lines.push(`#EXT-X-STREAM-INF:BANDWIDTH=${r.bitrate || 96000},CODECS="${r.codec || 'mp4a.40.2'}"`);
      lines.push(`${r.name}.m3u8`);
    } else {
      if (!hasVideo) continue;
      // hub#796: HEVC codec string support
      let vCodec = r.codec || 'avc1.4d401f';
      if (r.videoCodec === 'hevc') {
        vCodec = r.codec || 'hvc1.1.6.L93.B0';
      }
      const aCodec = hasAudio ? ',mp4a.40.2' : '';
      lines.push(
        `#EXT-X-STREAM-INF:BANDWIDTH=${r.bitrate},RESOLUTION=${r.width}x${r.height},CODECS="${vCodec}${aCodec}"`
      );
      lines.push(`${r.name}.m3u8`);
    }
  }
  fs.writeFileSync(path.join(dir, 'master.m3u8'), lines.join('\n') + '\n');
}

// Use actual UDP binding (not TCP probing) to get a free port. The kernel
// picks it from the OS ephemeral range (loopback only); no range is reserved
// for HLS. The port is released before ffmpeg binds it, so another process
// could in principle take it in between.
function pickFreeUdpPortRange(_count) {
  const dgram = require('dgram');
  return new Promise((resolve, reject) => {
    const sock = dgram.createSocket('udp4');
    // Bind to 0 = let the kernel pick. Then immediately close and return the port.
    // The window between close and ffmpeg bind is <1ms in the same event-loop tick.
    sock.bind(0, '127.0.0.1', () => {
      const { port } = sock.address();
      sock.close(() => resolve(port));
    });
    sock.on('error', reject);
  });
}

function findProducersForChannel({ roomManager, meshPipeManager, transportManager }, arn) {
  const out = { video: null, audio: null };
  const skipped = [];
  const room = roomManager.getRoom(arn);
  if (room) {
    for (const part of room.participants.values()) {
      for (const p of part.producers.values()) {
        if (out.video && out.audio) break;
        if (p.kind === 'video' && !out.video) {
          const live = transportManager && transportManager.getProducer(p.id);
          if (live && !live.closed) {
            const tInfo = transportManager.getTransportForProducer(p.id);
            if (tInfo && tInfo.transport && tInfo.transport.dtlsState !== 'connected') {
              skipped.push({ id: p.id, kind: p.kind, reason: 'transport-not-connected' });
            } else {
              out.video = p.id;
            }
          } else {
            skipped.push({ id: p.id, kind: p.kind, reason: live ? 'closed' : 'not-in-transport-manager' });
          }
        }
        if (p.kind === 'audio' && !out.audio) {
          const live = transportManager && transportManager.getProducer(p.id);
          if (live && !live.closed) {
            const tInfo = transportManager.getTransportForProducer(p.id);
            if (tInfo && tInfo.transport && tInfo.transport.dtlsState !== 'connected') {
              skipped.push({ id: p.id, kind: p.kind, reason: 'transport-not-connected' });
            } else {
              out.audio = p.id;
            }
          } else {
            skipped.push({ id: p.id, kind: p.kind, reason: live ? 'closed' : 'not-in-transport-manager' });
          }
        }
      }
    }
  }
  if (meshPipeManager) {
    for (const [id, info] of meshPipeManager.pipedProducers) {
      if (info.roomId !== arn) continue;
      if (info.kind === 'video' && !out.video) out.video = id;
      if (info.kind === 'audio' && !out.audio) out.audio = id;
    }
  }
  log.info({ arn, videoProducerId: out.video || null, audioProducerId: out.audio || null, skippedCount: skipped.length }, 'HLS findProducersForChannel result');
  if (skipped.length > 0) {
    log.warn({ arn, skipped }, 'HLS producers skipped as dead');
  }
  return out;
}

function codecToSdpRtpmap(codec) {
  // codec.mimeType like "video/VP8", "audio/opus"
  const [, name] = codec.mimeType.split('/');
  const channels = codec.channels && codec.channels > 1 ? `/${codec.channels}` : '';
  return `${name.toUpperCase()}/${codec.clockRate}${channels}`;
}

function buildSdp({ videoConsumer, videoPort, audioConsumer, audioPort }) {
  const lines = [
    'v=0',
    'o=- 0 0 IN IP4 127.0.0.1',
    's=mediasoup-hls',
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

// Emits 'hlsStarted' and 'hlsStopped' with { channelArn } (read by
// services/clusterEventStream.js).
class HlsMuxer extends EventEmitter {
  constructor({ router, routerFor, transportManager, channelStore, roomManager, meshPipeManager, timedMetadataQueue = null, outputDir = '/tmp/hls' }) {
    super();
    this.timedMetadataQueue = timedMetadataQueue;
    this.router = router;
    // Optional per-channel router resolver (app.js: transportManager.routerForRoom).
    this._routerResolver = routerFor || null;
    this.transportManager = transportManager;
    this.channelStore = channelStore;
    this.roomManager = roomManager;
    this.meshPipeManager = meshPipeManager;
    this.outputDir = outputDir;
    this.abrEnabled = String(process.env.HLS_ABR_ENABLED || '').toLowerCase() === 'true';
    this.ladder = loadLadder();
    // arn -> { dir, transports:[], consumers:[], ffmpegProc, startedAt }
    this.sessions = new Map();
    this.pending = new Map(); // arn -> Promise (dedupe concurrent ensureChannel)
    // arn -> true: WHIP handler asked us to start HLS but the publisher's
    // DTLS wasn't connected yet. tickLoop retries until success or until
    // the producer goes away. K11 fix 2026-05-13.
    this._wantedChannels = new Set();
    this._tickTimer = null;
    // arn -> timestamp of last failed ensureChannel attempt. Prevents retry
    // storms where each 503 on playlist.m3u8 immediately triggers a new start.
    this._failedAt = new Map();
    // arn -> { count, lastError, at } for consecutive ffmpeg spawn failures
    // (missing / non-executable binary). Lengthens the start cooldown
    // exponentially so playlist polls and the tick loop do not rebuild
    // transports + consumers every 3s against a binary that is not there.
    // Cleared when a session for the channel produces its first ffmpeg
    // output.
    this._spawnFailures = new Map();
    // arn -> directory of the channel's latest session, live or within its
    // retention window.
    this._currentDirs = new Map();
    // session dir -> { arn, timer }: stopped sessions waiting to be deleted.
    this._retiredDirs = new Map();
    this.retentionMs = retentionMsFromEnv();
    try { fs.mkdirSync(this.outputDir, { recursive: true }); } catch (_) {}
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

  isAbrEnabled() { return this.abrEnabled; }

  /** The channel's own directory under outputDir; holds one directory per session. */
  _channelRoot(arn) {
    // sanitize arn for filesystem use; '', '.' and '..' would leave outputDir
    const safe = String(arn).replace(/[^a-zA-Z0-9._-]/g, '_');
    return path.join(this.outputDir, /^\.{0,2}$/.test(safe) ? `_${safe.length}` : safe);
  }

  /**
   * Where the channel's segments are served from: the directory of its latest
   * session (kept for retentionMs after it stops), else the empty channel root.
   */
  channelDir(arn) {
    return this._currentDirs.get(arn) || this._channelRoot(arn);
  }

  /** True only for `<outputDir>/<channel>/<session>`: the one thing we delete. */
  _isSessionDir(dir) {
    const parts = path.relative(path.resolve(this.outputDir), path.resolve(dir)).split(path.sep);
    return parts.length === 2 && parts[0] !== '..' && SESSION_DIR_RE.test(parts[1]);
  }

  /**
   * A directory no earlier session has written to. A previous ffmpeg may
   * still be flushing its trailer after SIGTERM, so a shared directory could
   * serve the old playlist (with ENDLIST) to viewers of the new stream.
   */
  _createSessionDir(arn) {
    const name = `s-${Date.now().toString(36)}-${crypto.randomBytes(4).toString('hex')}`;
    const dir = path.join(this._channelRoot(arn), name);
    fs.mkdirSync(dir, { recursive: true });
    this._currentDirs.set(arn, dir);
    return dir;
  }

  /** Delete a stopped session's directory after `delayMs`. */
  _retireDir(arn, dir, delayMs = this.retentionMs) {
    if (!dir || !this._isSessionDir(dir) || this._retiredDirs.has(dir)) return;
    const timer = setTimeout(() => { this._removeSessionDir(arn, dir); }, delayMs);
    if (typeof timer.unref === 'function') timer.unref();
    this._retiredDirs.set(dir, { arn, timer });
  }

  /** Delete one session directory, and the channel's when that leaves it empty. Never throws. */
  async _removeSessionDir(arn, dir) {
    const retired = this._retiredDirs.get(dir);
    if (retired) { clearTimeout(retired.timer); this._retiredDirs.delete(dir); }
    if (!this._isSessionDir(dir)) return;
    if (this._currentDirs.get(arn) === dir) this._currentDirs.delete(arn);
    try {
      await fs.promises.rm(dir, { recursive: true, force: true, maxRetries: 3 });
    } catch (err) {
      log.warn({ arn, dir, err: err.message }, 'HLS session directory not removed');
      return;
    }
    // rmdir refuses a non-empty directory, so a newer session is safe.
    await fs.promises.rmdir(path.dirname(dir)).catch(() => {});
  }

  /** Delete session directories a crashed process left behind. Returns how many. */
  async sweepStaleDirs(maxAgeMs = STALE_SESSION_DIR_MS) {
    const list = (d) => fs.promises.readdir(d, { withFileTypes: true }).catch(() => []);
    const live = new Set([...this.sessions.values()].map((s) => s.dir));
    let removed = 0;
    for (const channel of await list(this.outputDir)) {
      if (!channel.isDirectory()) continue;
      const root = path.join(this.outputDir, channel.name);
      for (const entry of await list(root)) {
        if (!entry.isDirectory() || !SESSION_DIR_RE.test(entry.name)) continue;
        const dir = path.join(root, entry.name);
        if (live.has(dir) || this._retiredDirs.has(dir)) continue;
        const st = await fs.promises.stat(dir).catch(() => null);
        if (!st || Date.now() - st.mtimeMs < maxAgeMs) continue;
        await this._removeSessionDir(null, dir);
        removed += 1;
      }
    }
    if (removed > 0) log.info({ removed }, 'HLS leftover session directories removed');
    return removed;
  }

  _emitSafe(event, arn) {
    try { this.emit(event, { channelArn: arn }); } catch (err) {
      log.warn({ arn, event, err: err.message }, 'HLS event listener threw');
    }
  }

  isRunning(arn) {
    const s = this.sessions.get(arn);
    return !!(s && !s.failed && s.ffmpegProc && !s.ffmpegProc.killed
      && s.ffmpegProc.exitCode == null && s.ffmpegProc.signalCode == null);
  }

  /**
   * How long after a failed start ensureChannel refuses to try again: 3s,
   * doubling per consecutive ffmpeg spawn failure up to
   * HLS_SPAWN_FAILURE_MAX_COOLDOWN_MS (default 300000).
   */
  _cooldownMs(arn) {
    const f = this._spawnFailures.get(arn);
    if (!f || f.count <= 0) return 3000;
    const cap = parseInt(process.env.HLS_SPAWN_FAILURE_MAX_COOLDOWN_MS, 10) || 300000;
    return Math.min(cap, 3000 * 2 ** Math.min(f.count, 20));
  }

  /** Last ffmpeg spawn failure for a channel ({ count, lastError, at }), or null. */
  spawnFailure(arn) {
    return this._spawnFailures.get(arn) || null;
  }

  /**
   * ffmpeg could not be started for this channel (emitted 'error': binary
   * missing, not executable, EAGAIN). Mark the session failed, tear it down
   * and start the cooldown. Never throws.
   */
  _onFfmpegSpawnError(arn, ffmpegProc, err) {
    const prev = this._spawnFailures.get(arn);
    const failure = {
      count: (prev ? prev.count : 0) + 1,
      lastError: (err && (err.code || err.message)) || 'spawn failed',
      at: Date.now(),
    };
    this._spawnFailures.set(arn, failure);
    this._failedAt.set(arn, Date.now());
    log.error({ arn, err: err && err.message, code: err && err.code, consecutiveFailures: failure.count,
                cooldownMs: this._cooldownMs(arn) }, 'HLS ffmpeg failed to start — session marked failed');
    const s = this.sessions.get(arn);
    if (s && s.ffmpegProc === ffmpegProc) {
      s.failed = true;
      s.failure = failure;
      this._cleanupSession(arn).catch((e) => log.error({ arn, err: e.message }, 'cleanup failed'));
    }
  }

  async ensureChannel(arn) {
    // Cooldown: if the last start attempt failed recently, reject immediately
    // to avoid a retry storm where each playlist.m3u8 poll triggers a new
    // attempt. 3s, longer after repeated ffmpeg spawn failures.
    const lastFailed = this._failedAt.get(arn);
    if (lastFailed && (Date.now() - lastFailed) < this._cooldownMs(arn)) {
      const err = new Error('HLS session start on cooldown — too many failed attempts');
      err.code = 'HLS_COOLDOWN';
      throw err;
    }

    if (this.isRunning(arn)) {
      const s = this.sessions.get(arn);
      const consumerStates = s.consumers.map(c => ({
        id: c.id,
        kind: c.kind,
        closed: c.closed,
        producerPaused: c.producerPaused
      }));
      const allDead = s.consumers.every(c => c.closed || c.producerPaused);
      if (!allDead) {
        log.info({ arn }, 'HLS ensureChannel — session already running');
        return s.dir;
      }
      log.warn({ arn, consumerStates }, 'HLS dead consumers detected, restarting session');
      await this.stop(arn);
    } else if (this.sessions.has(arn)) {
      log.info({ arn }, 'HLS ensureChannel — session exists but not running, will recreate');
    } else {
      log.info({ arn }, 'HLS ensureChannel — no existing session, creating new');
    }
    if (this.pending.has(arn)) {
      log.info({ arn }, 'HLS ensureChannel — creation already pending, deduplicating');
      return this.pending.get(arn);
    }

    const promise = (async () => {
      const producers = findProducersForChannel(this, arn);
      if (!producers.video && !producers.audio) {
        const err = new Error('no producers in channel');
        err.code = 'NO_PRODUCERS';
        throw err;
      }

      const dir = this._createSessionDir(arn);

      const transports = [];
      const consumers = [];
      let videoConsumer = null, videoPort = null;
      let audioConsumer = null, audioPort = null;

      try {
        if (producers.video) {
          const t = await this._routerFor(arn).createPlainTransport({
            listenInfo: { protocol: 'udp', ip: '127.0.0.1', announcedAddress: '127.0.0.1' },
            rtcpMux: true,
            comedia: false
          });
          // Tracked before the awaits below, so the catch closes it if one throws.
          transports.push(t);
          log.info({ arn, transportId: t.id, kind: 'video' }, 'HLS PlainTransport created');
          videoPort = await pickFreeUdpPortRange(1);
          await t.connect({ ip: '127.0.0.1', port: videoPort });
          // K15 (mirrored from RecordingManager): create consumer PAUSED so
          // ffmpeg can bind its UDP socket BEFORE RTP starts flowing.
          // Otherwise the first ~hundreds-of-ms of RTP — including the
          // initial keyframe — is sent to a closed port and dropped. The
          // decoder then waits for the next IDR, which under encoder back-off
          // doesn't arrive for ~5-10s, leaving the first HLS segment
          // un-renderable. Consumer is resumed below after ffmpeg spawn.
          const c = await t.consume({
            producerId: producers.video,
            rtpCapabilities: this._routerFor(arn).rtpCapabilities,
            paused: true
          });
          log.info({ arn, consumerId: c.id, producerId: producers.video, kind: 'video', transportId: t.id }, 'HLS consumer created');
          this.transportManager.transports.set(t.id, {
            transport: t, type: 'plain-hls', createdAt: new Date(), roomId: arn
          });
          consumers.push(c);
          videoConsumer = c;
        }
        if (producers.audio) {
          const t = await this._routerFor(arn).createPlainTransport({
            listenInfo: { protocol: 'udp', ip: '127.0.0.1', announcedAddress: '127.0.0.1' },
            rtcpMux: true,
            comedia: false
          });
          transports.push(t);
          log.info({ arn, transportId: t.id, kind: 'audio' }, 'HLS PlainTransport created');
          audioPort = await pickFreeUdpPortRange(1);
          await t.connect({ ip: '127.0.0.1', port: audioPort });
          const c = await t.consume({
            producerId: producers.audio,
            rtpCapabilities: this._routerFor(arn).rtpCapabilities,
            paused: true  // K15 — see video consumer above
          });
          log.info({ arn, consumerId: c.id, producerId: producers.audio, kind: 'audio', transportId: t.id }, 'HLS consumer created');
          this.transportManager.transports.set(t.id, {
            transport: t, type: 'plain-hls', createdAt: new Date(), roomId: arn
          });
          consumers.push(c);
          audioConsumer = c;
        }

        const sdp = buildSdp({ videoConsumer, videoPort, audioConsumer, audioPort });
        const sdpPath = path.join(dir, 'input.sdp');
        fs.writeFileSync(sdpPath, sdp);

        const lowLatency = String(process.env.HLS_LOW_LATENCY || '').toLowerCase() === 'true';
        const abr = this.abrEnabled;
        const segmentSec = segmentSeconds(lowLatency && !abr ? 1 : 2);
        const ffmpegArgs = [
          '-protocol_whitelist', 'file,udp,rtp',
          '-i', sdpPath
        ];
        if (abr) {
          // Multi-rendition transcode (CPU-heavy). Ladder is env-tunable.
          ffmpegArgs.push(...buildAbrOutputs({
            ladder: this.ladder,
            dir,
            hasVideo: !!videoConsumer,
            hasAudio: !!audioConsumer,
            programDateTime: !!this.timedMetadataQueue,
            segmentSec
          }));
          writeMasterPlaylist({
            ladder: this.ladder,
            dir,
            hasVideo: !!videoConsumer,
            hasAudio: !!audioConsumer
          });
        } else if (lowLatency) {
          // LL-HLS with CMAF partial segments for sub-2s latency (hub#814).
          // Uses FFmpeg 7.1+ features: -ldash 1 enables partial segments,
          // -seg_duration 200ms splits each 1s segment into 5 parts.
          // #EXT-X-PART tags appear in the playlist; clients can block-request
          // via ?_HLS_msn=N&_HLS_part=M (handled in hls.js playlist route).
          // #EXT-X-SERVER-CONTROL:CAN-SKIP-UNTIL=6.0 enables delta playlists.
          // hub#796: supports HLS_CODEC=hevc for LL-HLS
          const codec = (process.env.HLS_CODEC || 'h264').toLowerCase();
          const useHevc = codec === 'hevc';
          ffmpegArgs.push(
            '-c:v', useHevc ? 'libx265' : 'libx264',
            '-preset', 'veryfast', '-tune', 'zerolatency'
          );
          if (useHevc) {
            ffmpegArgs.push('-tag:v', 'hvc1');
          } else {
            ffmpegArgs.push('-pix_fmt', 'yuv420p', '-profile:v', 'baseline');
          }
          ffmpegArgs.push(
            '-g', String(30 * segmentSec),
            '-c:a', 'aac', '-b:a', '96k',
            '-f', 'hls',
            '-hls_time', String(segmentSec),
            '-hls_list_size', '6',
            '-hls_segment_type', 'fmp4',
            '-hls_fmp4_init_filename', 'init.mp4',
            '-ldash', '1',
            '-seg_duration', '0.2',
            '-hls_flags', 'delete_segments+program_date_time+independent_segments+omit_endlist',
            '-hls_playlist_type', 'event',
            '-http_persistent', '1',
            '-hls_segment_filename', path.join(dir, 'seg_%05d.m4s'),
            path.join(dir, 'playlist.m3u8')
          );
        } else {
          // Single-rendition HLS (hub#796: supports HLS_CODEC=hevc)
          const codec = (process.env.HLS_CODEC || 'h264').toLowerCase();
          const useHevc = codec === 'hevc';
          // HEVC requires fMP4 container for HLS
          const useFmp4 = useHevc;
          ffmpegArgs.push(
            '-c:v', useHevc ? 'libx265' : 'libx264',
            '-preset', 'veryfast', '-tune', 'zerolatency'
          );
          if (useHevc) {
            ffmpegArgs.push('-tag:v', 'hvc1');
          } else {
            ffmpegArgs.push('-pix_fmt', 'yuv420p', '-profile:v', 'baseline');
          }
          ffmpegArgs.push(
            '-g', String(30 * segmentSec),
            '-c:a', 'aac', '-b:a', '96k',
            '-f', 'hls',
            '-hls_time', String(segmentSec),
            '-hls_list_size', '6'
          );
          if (useFmp4) {
            ffmpegArgs.push(
              '-hls_segment_type', 'fmp4',
              '-hls_fmp4_init_filename', 'init.mp4',
              '-hls_segment_filename', path.join(dir, 'seg_%05d.m4s')
            );
          } else {
            ffmpegArgs.push(
              '-hls_segment_filename', path.join(dir, 'seg_%05d.ts')
            );
          }
          // Timed metadata is served as EXT-X-DATERANGE, which a playlist
          // may only carry together with EXT-X-PROGRAM-DATE-TIME (RFC 8216
          // §4.4.5.1); players place the tag on the media timeline through
          // it. (The LL-HLS branch above always sets program_date_time.)
          ffmpegArgs.push(
            '-hls_flags', this.timedMetadataQueue
              ? 'delete_segments+independent_segments+program_date_time'
              : 'delete_segments+independent_segments',
            path.join(dir, 'playlist.m3u8')
          );
        }
        const ffmpegProc = spawn('ffmpeg', ffmpegArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
        // A missing or non-executable ffmpeg emits 'error' on the next tick
        // (and never 'exit'). Without a listener it reaches
        // uncaughtException and takes the whole SFU down.
        ffmpegProc.on('error', (err) => this._onFfmpegSpawnError(arn, ffmpegProc, err));
        if (ffmpegProc.stdout) ffmpegProc.stdout.on('error', () => {});
        if (ffmpegProc.stderr) ffmpegProc.stderr.on('error', () => {});
        log.info({ arn, pid: ffmpegProc.pid, outputDir: dir, codecArgs: ffmpegArgs.slice(0, 12).join(' ') }, 'HLS ffmpeg spawned');
        let stderrFirstLine = true;
        ffmpegProc.stderr.on('data', d => {
          // ffmpeg is running: a previous spawn failure no longer applies.
          if (this._spawnFailures.has(arn)) this._spawnFailures.delete(arn);
          const s = d.toString().trim();
          if (!s) return;
          const lastLine = s.split('\n').pop();
          // Log first stderr line at info level for visibility, subsequent at debug
          if (stderrFirstLine) {
            log.info({ arn, pid: ffmpegProc.pid, output: lastLine }, 'HLS ffmpeg first stderr');
            stderrFirstLine = false;
          } else {
            log.debug({ arn, output: lastLine }, 'ffmpeg output');
          }
          // Detect segment file writes from ffmpeg output
          if (lastLine.includes('.ts') || lastLine.includes('.m4s')) {
            const segMatch = lastLine.match(/(seg_\d+\.\w+|[a-z0-9]+_\d+\.\w+)/);
            if (segMatch) {
              log.info({ arn, segment: segMatch[1] }, 'HLS segment written');
            }
          }
          // Surface error-level lines from ffmpeg
          if (/error|failed|unable/i.test(lastLine) && !/hide_banner/.test(lastLine)) {
            log.warn({ arn, pid: ffmpegProc.pid, ffmpegError: lastLine }, 'HLS ffmpeg error output');
          }
        });
        ffmpegProc.on('exit', (code, sig) => {
          log.info({ arn, pid: ffmpegProc.pid, code, signal: sig }, 'HLS ffmpeg exited');
          if (code !== 0 && code !== null) {
            log.error({ arn, pid: ffmpegProc.pid, exitCode: code, signal: sig }, 'HLS ffmpeg exited with error');
          }
          // Auto-cleanup if not already stopped.
          const s = this.sessions.get(arn);
          if (s && s.ffmpegProc === ffmpegProc) {
            this._cleanupSession(arn).catch(e => log.error({ arn, err: e.message }, 'cleanup failed'));
          }
        });

        // K15 (mirrored from RecordingManager): give ffmpeg ~200ms to bind
        // its UDP sockets, THEN resume the (paused) consumers + immediately
        // request a keyframe. Without this ordering, RTP raced ahead of
        // ffmpeg's listen and the first keyframe got dropped — leaving the
        // decoder stuck waiting ~5-10s for the next IDR, so the first HLS
        // segment was un-renderable. Belt-and-suspenders PLIs at 700/1500ms
        // cover any RTCP-not-yet-up race within mediasoup itself.
        setTimeout(async () => {
          try { if (videoConsumer) await videoConsumer.resume(); } catch (_) {}
          try { if (audioConsumer) await audioConsumer.resume(); } catch (_) {}
          try { if (videoConsumer) videoConsumer.requestKeyFrame(); } catch (_) {}
        }, 200);

        let pliTimer = null;
        if (videoConsumer) {
          setTimeout(() => {
            try { videoConsumer.requestKeyFrame(); } catch (_) {}
          }, 700);
          setTimeout(() => {
            try { videoConsumer.requestKeyFrame(); } catch (_) {}
          }, 1500);

          // hub#1354: sustained PLI loop so ffmpeg can keep closing HLS
          // segments on IDR boundaries (-hls_flags independent_segments ties
          // segment rolls to IDRs). Without this, the browser publisher's
          // encoder back-off raises its idle keyframe interval past
          // `-hls_time`, ffmpeg writes into seg_00000.ts forever, and the
          // playlist never advances past MEDIA-SEQUENCE:0. Interval matches
          // `-hls_time` so every requested IDR gives ffmpeg a fresh segment
          // boundary within ~1 RTT.
          const pliIntervalMs = parseInt(process.env.HLS_PLI_INTERVAL_MS, 10) || 2000;
          pliTimer = setInterval(() => {
            if (!videoConsumer || videoConsumer.closed || videoConsumer.producerPaused) return;
            try { videoConsumer.requestKeyFrame(); } catch (_) {}
          }, pliIntervalMs);
          if (typeof pliTimer.unref === 'function') pliTimer.unref();
        }

        // Optional in-band ID3 injection (hub#148) — operator opts in via
        // HLS_INBAND_METADATA_ENABLED. Watcher attaches per-channel and runs
        // a post-segment ffmpeg remux when entries are pending in the queue.
        // Read from the central flags registry (hub#156).
        //
        // K12 (2026-05-13): Id3SegmentInjector only understands MPEG-TS
        // segments (its file glob is `seg_*.ts`). When HLS_LOW_LATENCY=true
        // the muxer emits fMP4 (.m4s) instead, and ID3 injection silently
        // no-ops. Log a startup warning so operators know to disable one or
        // the other.
        let id3Injector = null;
        if (this.timedMetadataQueue && require('../config/flags').HLS_INBAND_METADATA_ENABLED) {
          if (lowLatency) {
            log.warn(
              { arn, hint: 'set HLS_LOW_LATENCY=false to enable ID3 injection' },
              'HLS_INBAND_METADATA_ENABLED is on but HLS_LOW_LATENCY=true — ID3 remix will be a no-op (K12)'
            );
          } else {
            try {
              const Id3SegmentInjector = require('./Id3SegmentInjector');
              id3Injector = new Id3SegmentInjector({
                segmentDir: dir,
                arn,
                queue: this.timedMetadataQueue,
              });
              id3Injector.start();
            } catch (err) {
              log.warn({ arn, err: err && err.message }, 'id3 injector start failed');
            }
          }
        }

        this.sessions.set(arn, {
          dir, transports, consumers, ffmpegProc, startedAt: new Date(),
          sdpPath, videoPort, audioPort, abr, id3Injector, pliTimer,
        });
        // Session started successfully — clear any previous failure timestamp.
        this._failedAt.delete(arn);
        log.info({ arn, dir, hasVideo: !!videoConsumer, hasAudio: !!audioConsumer, llhls: lowLatency, abr, id3: id3Injector ? 'on' : 'off' }, 'HLS started');
        this._emitSafe('hlsStarted', arn);
        return dir;
      } catch (err) {
        // Best-effort cleanup on partial init failure.
        const consumerIds = consumers.map(c => c.id);
        const transportIds = transports.map(t => t.id);
        log.error({ arn, err: err.message, stack: err.stack, consumerIds, transportIds }, 'HLS session creation failed, cleaning up');
        for (const c of consumers) { try { c.close(); } catch (_) {} }
        for (const t of transports) {
          try { this.transportManager.transports.delete(t.id); } catch (_) {}
          try { t.close(); } catch (_) {}
        }
        await this._removeSessionDir(arn, dir);
        // Record failure timestamp so ensureChannel is gated for 3s.
        // Skip cooldown for NO_PRODUCERS — that's expected while waiting for
        // a publisher; the tickLoop already debounces those retries.
        if (err.code !== 'NO_PRODUCERS') {
          this._failedAt.set(arn, Date.now());
        }
        throw err;
      }
    })().finally(() => {
      this.pending.delete(arn);
    });

    this.pending.set(arn, promise);
    return promise;
  }

  async _cleanupSession(arn) {
    const s = this.sessions.get(arn);
    if (!s) return;
    this.sessions.delete(arn);
    if (s.pliTimer) {
      try { clearInterval(s.pliTimer); } catch (_) {}
    }
    if (s.id3Injector) {
      try { s.id3Injector.stop(); } catch (_) {}
    }
    for (const c of s.consumers) { try { c.close(); } catch (_) {} }
    for (const t of s.transports) {
      try { this.transportManager.transports.delete(t.id); } catch (_) {}
      try { t.close(); } catch (_) {}
    }
    // hub#1356 — remove this arn's gauge so the SfuHlsSegmentsNotRolling
    // alert doesn't latch on a closed session.
    metrics.clearHlsSession(arn);
    this._retireDir(arn, s.dir);
    this._emitSafe('hlsStopped', arn);
  }

  /**
   * Mark a channel as "we want HLS for this" without waiting for DTLS.
   * Called by the WHIP handler at producer-add time. The actual session is
   * started by the next tickLoop pass once a producer's transport reaches
   * dtlsState='connected'. Idempotent; safe to call repeatedly.
   *
   * Pre-K11 behavior: WHIP handler called ensureChannel() directly which
   * would fail with NO_PRODUCERS during the DTLS handshake window, then
   * never retry — the channel never got an HLS session. Surfaced by
   * scripts/validate-inband-metadata.sh failing with "no segment after Ns".
   */
  requestChannel(arn) {
    if (!arn) return;
    this._wantedChannels.add(arn);
  }

  /**
   * Periodic tick (started by app.js via startTickLoop). Two passes:
   *   1. For every "wanted" channel without a running session, try
   *      ensureChannel(); swallow NO_PRODUCERS (will retry next tick).
   *   2. For every running session, stop it if all consumers are dead OR
   *      no producers remain — keeps state from going stale.
   */
  async _tick() {
    // Pass 1: start wanted sessions that aren't running yet.
    for (const arn of [...this._wantedChannels]) {
      if (this.isRunning(arn)) {
        // Already running; the request is satisfied.
        continue;
      }
      if (this.pending.has(arn)) {
        // ensureChannel is already in flight from a previous tick.
        continue;
      }
      try {
        await this.ensureChannel(arn);
      } catch (err) {
        // NO_PRODUCERS means DTLS hasn't connected yet — retry next tick.
        // Anything else is genuinely bad; clear wanted so we don't loop
        // forever on a permanently-broken channel.
        if (err && err.code !== 'NO_PRODUCERS') {
          log.warn({ arn, err: err.message }, 'HLS tick — clearing wanted (non-retryable)');
          this._wantedChannels.delete(arn);
        }
      }
    }

    // Pass 2: stop running sessions whose producers are all gone, AND
    // observe segment-roll cadence for the rest (hub#1356 SLI).
    const hlsTimeSec = segmentSeconds(2);
    const stallThresholdSec = hlsTimeSec * 3;
    for (const arn of [...this.sessions.keys()]) {
      const s = this.sessions.get(arn);
      if (!s || !s.ffmpegProc || s.ffmpegProc.killed) continue;
      const allDead = s.consumers.every(c => c.closed || c.producerPaused);
      if (allDead) {
        await this.stop(arn).catch(() => undefined);
        // Once stopped, drop the wanted bit too — re-WHIP creates a fresh
        // producer which will re-request via the WHIP handler.
        this._wantedChannels.delete(arn);
        continue;
      }
      // hub#1356 — segment-roll watchdog. Observes mtime of playlist.m3u8
      // (rewritten each segment roll) and reports seconds-since-last-roll.
      // If stalled past 3x hls_time, increments the watchdog counter — the
      // SfuHlsSegmentsNotRolling alert (followup) keys off this signal.
      try {
        const playlistPath = path.join(s.dir, 'playlist.m3u8');
        const st = fs.statSync(playlistPath);
        const secondsSinceRoll = Math.max(0, (Date.now() - st.mtimeMs) / 1000);
        metrics.setHlsSecondsSinceRoll(arn, secondsSinceRoll);
        if (secondsSinceRoll > stallThresholdSec) {
          metrics.incHlsSegmentWatchdog(arn);
          if (!s._stallWarned) {
            log.warn({ arn, secondsSinceRoll, stallThresholdSec }, 'HLS segment-roll stalled');
            s._stallWarned = true;
          }
        } else if (s._stallWarned && secondsSinceRoll < hlsTimeSec) {
          log.info({ arn, secondsSinceRoll }, 'HLS segment-roll recovered');
          s._stallWarned = false;
        }
      } catch (_) { /* playlist not yet written — first tick, no problem */ }
    }
  }

  startTickLoop(intervalMs = 3000) {
    if (this._tickTimer) return;
    this.sweepStaleDirs().catch((err) => log.warn({ err: err.message }, 'HLS leftover sweep failed'));
    this._tickTimer = setInterval(() => this._tick().catch(() => undefined), intervalMs);
    if (typeof this._tickTimer.unref === 'function') this._tickTimer.unref();
  }

  stopTickLoop() {
    if (this._tickTimer) { clearInterval(this._tickTimer); this._tickTimer = null; }
  }

  async stop(arn) {
    const s = this.sessions.get(arn);
    if (!s) return false;
    const consumerIds = s.consumers.map(c => c.id);
    const transportIds = s.transports.map(t => t.id);
    log.info({ arn, consumerIds, transportIds, pid: s.ffmpegProc && s.ffmpegProc.pid }, 'HLS stop called — tearing down session');
    if (s.ffmpegProc && !s.ffmpegProc.killed) {
      try { s.ffmpegProc.kill('SIGTERM'); } catch (_) {}
    }
    await this._cleanupSession(arn);
    log.info({ arn }, 'HLS stopped');
    return true;
  }

  /** Shutdown: stop every session and delete all their files now. */
  async stopAll() {
    for (const arn of [...this.sessions.keys()]) {
      await this.stop(arn);
    }
    for (const [dir, { arn }] of [...this._retiredDirs]) {
      await this._removeSessionDir(arn, dir);
    }
  }
}

module.exports = HlsMuxer;
module.exports._internal = { buildAbrOutputs };
