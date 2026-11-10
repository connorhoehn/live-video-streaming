// Per-channel thumbnail pipeline manager.
// Mirrors HlsMuxer/RecordingManager pattern: Consumer → PlainTransport → FFmpeg,
// but FFmpeg writes a single overwriting JPEG (`-update 1`) at fps=1/intervalSeconds.
// Triggered by channel.thumbnailConfig.enabled when a producer is added.
// Stop-when-empty handled by tick() polling. tick() also fires
// `stream.thumbnail.updated` webhook every ~10s when the JPEG mtime changes.
//
// The same pipeline is the frame source for recording interval thumbnails
// (src/recording/RecordingThumbnailRecorder.js), so a recorded channel never
// runs a second decoder. A recording registers a capture demand
// (acquireCapture): the pipeline then runs even when the channel's live
// thumbnails are disabled, at the shorter of the live interval and the
// demanded one. releaseCapture puts it back to the live settings.

const fs = require('fs');
const path = require('path');
const { spawn } = require('child_process');
const log = require('../log').child({ subsystem: 'thumbnails' });
const { pickFreeUdpPort } = require('../utils/freeUdpPort');

// Accept common install locations; override with FFMPEG_BIN env var.
const FFMPEG_BIN = process.env.FFMPEG_BIN
  || ['/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg', '/usr/bin/ffmpeg']
      .find(p => { try { require('fs').accessSync(p, require('fs').constants.X_OK); return true; } catch { return false; } })
  || '/usr/local/bin/ffmpeg'; // fallback — will emit error if missing
const WEBHOOK_MIN_INTERVAL_MS = 10000;

function findVideoProducer({ roomManager, meshPipeManager }, arn) {
  const room = roomManager.getRoom(arn);
  if (room) {
    for (const part of room.participants.values()) {
      for (const p of part.producers.values()) {
        if (p.kind === 'video') return p.id;
      }
    }
  }
  if (meshPipeManager) {
    if (typeof meshPipeManager.pipedProducersForArn === 'function') {
      for (const { producerId: id, info } of meshPipeManager.pipedProducersForArn(arn)) {
        if (info.kind === 'video') return id;
      }
    } else {
      for (const [id, info] of meshPipeManager.pipedProducers) {
        if (info.roomId === arn && info.kind === 'video') return id;
      }
    }
  }
  return null;
}

function countProducersForChannel({ roomManager, meshPipeManager }, arn) {
  let n = 0;
  const room = roomManager.getRoom(arn);
  if (room) {
    for (const part of room.participants.values()) n += part.producers.size;
  }
  if (meshPipeManager) {
    if (typeof meshPipeManager.pipedProducersForArn === 'function') {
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

function buildSdp({ videoConsumer, videoPort }) {
  const lines = [
    'v=0',
    'o=- 0 0 IN IP4 127.0.0.1',
    's=mediasoup-thumbnail',
    'c=IN IP4 127.0.0.1',
    't=0 0'
  ];
  const codec = videoConsumer.rtpParameters.codecs[0];
  const pt = codec.payloadType;
  lines.push(`m=video ${videoPort} RTP/AVP ${pt}`);
  lines.push(`a=rtpmap:${pt} ${codecToSdpRtpmap(codec)}`);
  lines.push('a=recvonly');
  return lines.join('\n') + '\n';
}

function arnSafe(arn) {
  return arn.replace(/[^a-zA-Z0-9._-]/g, '_');
}

class ThumbnailManager {
  constructor({ router, routerFor, transportManager, channelStore, roomManager, meshPipeManager, webhookDispatcher, outputDir = '/tmp/thumbnails' }) {
    this.router = router;
    // Optional per-channel router resolver (app.js: transportManager.routerForRoom).
    this._routerResolver = routerFor || null;
    this.transportManager = transportManager;
    this.channelStore = channelStore;
    this.roomManager = roomManager;
    this.meshPipeManager = meshPipeManager;
    this.webhookDispatcher = webhookDispatcher;
    this.outputDir = outputDir;
    // arn -> { transport, consumer, ffmpegProc, path, intervalSeconds, lastEmitted, lastMtimeMs, sdpPath, startedAt }
    this.sessions = new Map();
    this.pending = new Map();
    // arn -> Map<ownerId, intervalSeconds>: capture demands from recordings.
    this.demands = new Map();
    this._tickTimer = null;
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

  thumbnailPath(arn) {
    return path.join(this.outputDir, `${arnSafe(arn)}.jpg`);
  }

  isRunning(arn) {
    const s = this.sessions.get(arn);
    return !!(s && s.ffmpegProc && !s.ffmpegProc.killed);
  }

  /** Shortest interval any capture demand on `arn` asks for, or null. */
  _demandedInterval(arn) {
    const d = this.demands.get(arn);
    if (!d || d.size === 0) return null;
    return Math.min(...d.values());
  }

  /**
   * Register a capture demand: keep the pipeline for `arn` running (live
   * thumbnails enabled or not) and writing a frame at least every
   * `intervalSeconds`. Takes effect at the next ensureChannel(), which the
   * caller drives. Idempotent per ownerId.
   */
  acquireCapture(arn, ownerId, intervalSeconds) {
    const n = Math.max(1, Math.floor(Number(intervalSeconds)) || 1);
    if (!this.demands.has(arn)) this.demands.set(arn, new Map());
    this.demands.get(arn).set(ownerId, n);
  }

  /**
   * Drop a capture demand. When the running pipeline was only there for
   * demands (live thumbnails disabled) it stops; when a demand had made it
   * faster than the live interval it restarts at the live interval.
   */
  releaseCapture(arn, ownerId) {
    const d = this.demands.get(arn);
    if (!d || !d.delete(ownerId)) return;
    if (d.size === 0) this.demands.delete(arn);
    const s = this.sessions.get(arn);
    if (!s) return;
    const still = this._demandedInterval(arn);
    if (still != null && s.intervalSeconds >= still) return;
    (async () => {
      const ch = await this.channelStore.get(arn);
      const cfg = (ch && ch.thumbnailConfig) || {};
      const liveEnabled = !!ch && cfg.enabled !== false;
      const wanted = this._intervalFor(cfg, liveEnabled, this._demandedInterval(arn));
      const cur = this.sessions.get(arn);
      if (!cur || this.pending.has(arn)) return;
      if (wanted == null) { await this.stop(arn); return; }
      if (cur.intervalSeconds === wanted) return;
      await this.stop(arn);
      if (countProducersForChannel(this, arn) > 0) await this.ensureChannel(arn);
    })().catch((err) => log.warn({ arn, err: err && err.message }, 'thumbnail pipeline reset after capture release failed'));
  }

  // The interval the pipeline should run at, or null when nothing wants it.
  _intervalFor(cfg, liveEnabled, demanded) {
    const live = liveEnabled ? Math.max(1, parseInt(cfg.intervalSeconds, 10) || 10) : null;
    if (live == null) return demanded;
    return demanded == null ? live : Math.min(live, demanded);
  }

  /**
   * The newest frame the pipeline wrote for `arn`: { path, mtimeMs, size },
   * or null when no pipeline runs here or it has not written one yet.
   */
  latestFrame(arn) {
    if (!this.isRunning(arn)) return null;
    const s = this.sessions.get(arn);
    try {
      const st = fs.statSync(s.path);
      return { path: s.path, mtimeMs: st.mtimeMs, size: st.size };
    } catch (_) {
      return null;
    }
  }

  // Idempotent. Returns the session or null when no producers / disabled.
  // A running pipeline slower than a capture demand is restarted faster.
  async ensureChannel(arn) {
    if (this.pending.has(arn)) return this.pending.get(arn);
    if (this.isRunning(arn)) {
      const running = this.sessions.get(arn);
      const demanded = this._demandedInterval(arn);
      if (demanded == null || running.intervalSeconds <= demanded) return running;
    }

    const promise = (async () => {
      const ch = await this.channelStore.get(arn);
      if (!ch) return null;
      const cfg = ch.thumbnailConfig || {};
      const intervalSeconds = this._intervalFor(cfg, cfg.enabled !== false, this._demandedInterval(arn));
      if (intervalSeconds == null) return null;
      if (this.isRunning(arn)) {
        const running = this.sessions.get(arn);
        if (running.intervalSeconds <= intervalSeconds) return running;
        await this.stop(arn);
      }

      const producerId = findVideoProducer(this, arn);
      if (!producerId) {
        const err = new Error('no video producer in channel');
        err.code = 'NO_PRODUCERS';
        throw err;
      }

      fs.mkdirSync(this.outputDir, { recursive: true });
      const outPath = this.thumbnailPath(arn);

      let transport = null;
      let consumer = null;
      try {
        transport = await this._routerFor(arn).createPlainTransport({
          listenInfo: { protocol: 'udp', ip: '127.0.0.1', announcedAddress: '127.0.0.1' },
          rtcpMux: true,
          comedia: false
        });
        const videoPort = await pickFreeUdpPort();
        await transport.connect({ ip: '127.0.0.1', port: videoPort });
        consumer = await transport.consume({
          producerId,
          rtpCapabilities: this._routerFor(arn).rtpCapabilities,
          paused: false
        });
        this.transportManager.transports.set(transport.id, {
          transport, type: 'plain-thumbnail', createdAt: new Date(), roomId: arn
        });

        const sdp = buildSdp({ videoConsumer: consumer, videoPort });
        const sdpPath = path.join(this.outputDir, `${arnSafe(arn)}.sdp`);
        fs.writeFileSync(sdpPath, sdp);

        const ffmpegArgs = [
          '-protocol_whitelist', 'file,udp,rtp',
          '-i', sdpPath,
          '-vf', `fps=1/${intervalSeconds}`,
          '-update', '1',
          '-y', outPath
        ];
        const ffmpegProc = spawn(FFMPEG_BIN, ffmpegArgs, { stdio: ['ignore', 'pipe', 'pipe'] });
        ffmpegProc.on('error', (err) => {
          // ENOENT = ffmpeg not installed; other errors = transient issue.
          // Either way, log + clean up gracefully — never crash the server.
          log.warn({ arn, err: err.message, bin: FFMPEG_BIN },
            err.code === 'ENOENT'
              ? 'ffmpeg not found — thumbnails unavailable (install ffmpeg or set FFMPEG_BIN)'
              : 'ffmpeg process error — thumbnail session ending');
          this._cleanup(arn).catch(() => {});
        });
        ffmpegProc.stderr.on('data', d => {
          const s = d.toString().trim();
          if (s) log.debug({ arn, output: s.split('\n').pop() }, 'ffmpeg output');
        });
        ffmpegProc.on('exit', (code, sig) => {
          log.info({ arn, code, signal: sig }, 'ffmpeg exited');
          const s = this.sessions.get(arn);
          if (s && s.ffmpegProc === ffmpegProc) {
            this._cleanup(arn).catch(e => log.error({ arn, err: e.message }, 'cleanup failed'));
          }
        });

        // Request keyframe after FFmpeg has time to bind UDP port.
        setTimeout(() => {
          try { consumer.requestKeyFrame(); } catch (_) {}
        }, 500);

        // The snapshotted producer went away (that publisher left) while
        // others may still publish: stop, and pick another video producer,
        // instead of leaving ffmpeg waiting on a stream that ended.
        if (typeof consumer.on === 'function') {
          consumer.on('producerclose', () => {
            const cur = this.sessions.get(arn);
            if (!cur || cur.consumer !== consumer) return;
            this.stop(arn)
              .then(() => (findVideoProducer(this, arn) ? this.ensureChannel(arn) : null))
              .catch((err) => log.debug({ arn, err: err && err.message }, 'thumbnail source switch failed'));
          });
        }

        const session = {
          transport, consumer, ffmpegProc,
          path: outPath, intervalSeconds,
          lastEmitted: 0, lastMtimeMs: 0,
          sdpPath, startedAt: new Date()
        };
        this.sessions.set(arn, session);
        log.info({ arn, path: outPath, intervalSeconds }, 'thumbnail started');
        return session;
      } catch (err) {
        if (consumer) { try { consumer.close(); } catch (_) {} }
        if (transport) {
          try { this.transportManager.transports.delete(transport.id); } catch (_) {}
          try { transport.close(); } catch (_) {}
        }
        throw err;
      }
    })().finally(() => {
      this.pending.delete(arn);
    });

    this.pending.set(arn, promise);
    return promise;
  }

  async _cleanup(arn) {
    const s = this.sessions.get(arn);
    if (!s) return;
    this.sessions.delete(arn);
    if (s.consumer) { try { s.consumer.close(); } catch (_) {} }
    if (s.transport) {
      try { this.transportManager.transports.delete(s.transport.id); } catch (_) {}
      try { s.transport.close(); } catch (_) {}
    }
    try { fs.unlinkSync(s.sdpPath); } catch (_) {}
  }

  async stop(arn) {
    const s = this.sessions.get(arn);
    if (!s) return false;
    if (s.ffmpegProc && !s.ffmpegProc.killed) {
      try { s.ffmpegProc.kill('SIGTERM'); } catch (_) {}
    }
    await this._cleanup(arn);
    log.info({ arn }, 'thumbnail stopped');
    return true;
  }

  async stopAll() {
    if (this._tickTimer) { clearInterval(this._tickTimer); this._tickTimer = null; }
    for (const arn of [...this.sessions.keys()]) {
      await this.stop(arn).catch(() => {});
    }
  }

  // Stop pipelines for channels with no producers; emit webhook for fresh JPEGs.
  async tick() {
    for (const arn of [...this.sessions.keys()]) {
      const s = this.sessions.get(arn);
      if (!s) continue;
      const n = countProducersForChannel(this, arn);
      if (n === 0) {
        await this.stop(arn).catch(e => log.error({ arn, err: e.message }, 'tick stop failed'));
        continue;
      }
      try {
        const st = fs.statSync(s.path);
        const sizeBytes = st.size;
        const mtimeMs = st.mtimeMs;
        const now = Date.now();
        if (mtimeMs > s.lastMtimeMs && (now - s.lastEmitted) >= WEBHOOK_MIN_INTERVAL_MS) {
          s.lastMtimeMs = mtimeMs;
          s.lastEmitted = now;
          if (this.webhookDispatcher) {
            this.webhookDispatcher.emit(arn, 'stream.thumbnail.updated', {
              path: s.path, sizeBytes
            }).catch(() => {});
          }
        }
      } catch (_) {
        // file not yet present — ignore.
      }
    }
  }

  startTickLoop(intervalMs = 3000) {
    if (this._tickTimer) return;
    this._tickTimer = setInterval(() => this.tick().catch(() => {}), intervalMs);
  }

  stopTickLoop() {
    if (this._tickTimer) { clearInterval(this._tickTimer); this._tickTimer = null; }
  }
}

module.exports = ThumbnailManager;
