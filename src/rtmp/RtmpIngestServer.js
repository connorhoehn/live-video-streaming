// RTMP ingest: OBS / FFmpeg / hardware encoders publish to rtmp://host:1935/live/<streamKey>.
// On publish: resolve streamKey → channel via channelStore, spawn FFmpeg subprocess that
// re-muxes RTMP → RTP into mediasoup PlainTransports (one per kind), creates Producers,
// fans them out across the mesh — mirroring the WHIP flow but with FFmpeg as the bridge.

const { spawn } = require('child_process');
const NodeMediaServer = require('node-media-server');
const log = require('../log').child({ subsystem: 'rtmp' });

const VIDEO_PT = 100;
const VIDEO_SSRC = 11111111;
const AUDIO_PT = 111;
const AUDIO_SSRC = 22222222;

class RtmpIngestServer {
  constructor({ port = 1935, router, transportManager, channelStore, roomManager, meshPipeManager, nodeId, announcedIp, rtmpsEnabled, rtmpsPort, rtmpsCert, rtmpsKey }) {
    this.port = port;
    this.router = router;
    this.transportManager = transportManager;
    this.channelStore = channelStore;
    this.roomManager = roomManager;
    this.meshPipeManager = meshPipeManager;
    this.nodeId = nodeId;
    this.announcedIp = announcedIp || process.env.MEDIASOUP_ANNOUNCED_IP || '127.0.0.1';

    // RTMPS configuration (hub#797)
    this.rtmpsEnabled = rtmpsEnabled !== undefined ? rtmpsEnabled : (process.env.RTMPS_ENABLED === 'true');
    this.rtmpsPort = rtmpsPort || parseInt(process.env.RTMPS_PORT, 10) || 443;
    this.rtmpsCert = rtmpsCert || process.env.RTMPS_CERT;
    this.rtmpsKey = rtmpsKey || process.env.RTMPS_KEY;

    // streamPath -> { channel, participantId, ffmpeg, transports[], producers[] }
    this.sessions = new Map();
    this.nms = null;
  }

  start() {
    if (this.nms) return;

    const config = {
      rtmp: {
        port: this.port,
        chunk_size: 60000,
        gop_cache: true,
        ping: 30,
        ping_timeout: 60
      }
    };

    // Add RTMPS configuration if enabled (hub#797)
    if (this.rtmpsEnabled) {
      if (!this.rtmpsCert || !this.rtmpsKey) {
        log.warn('RTMPS_ENABLED=true but RTMPS_CERT or RTMPS_KEY not provided, skipping RTMPS');
      } else {
        config.rtmp.ssl = {
          port: this.rtmpsPort,
          key: this.rtmpsKey,
          cert: this.rtmpsCert
        };
        log.info({ rtmpsPort: this.rtmpsPort }, 'RTMPS enabled');
      }
    }

    this.nms = new NodeMediaServer(config);

    this.nms.on('prePublish', (id, streamPath) => this._onPrePublish(id, streamPath));
    this.nms.on('postPublish', (id, streamPath) => this._onPostPublish(id, streamPath));
    this.nms.on('donePublish', (id, streamPath) => this._onDonePublish(id, streamPath));

    this.nms.run();
    log.info({ port: this.port, rtmpsEnabled: this.rtmpsEnabled, rtmpsPort: this.rtmpsEnabled ? this.rtmpsPort : null }, 'RTMP ingest listening');
  }

  stop() {
    for (const [streamPath] of this.sessions) this._teardown(streamPath, 'shutdown');
    if (this.nms) {
      try { this.nms.stop(); } catch (_) {}
      this.nms = null;
    }
  }

  _parseStreamPath(streamPath) {
    // Expected: /live/<streamKey>
    const parts = (streamPath || '').split('/').filter(Boolean);
    if (parts.length < 2 || parts[0] !== 'live') return null;
    return { app: parts[0], streamKey: parts[1] };
  }

  async _onPrePublish(id, streamPath) {
    const parsed = this._parseStreamPath(streamPath);
    if (!parsed) {
      log.warn({ id, streamPath }, 'reject: bad path');
      return this._reject(id);
    }
    // Register the session SYNCHRONOUSLY with a pending promise so that
    // postPublish — which can fire before resolveByKey finishes — can await it.
    const pending = (async () => {
      const channel = await this.channelStore.resolveByKey(parsed.streamKey);
      if (!channel) throw new Error('unknown streamKey');
      return { channel, sessionId: id, participantId: `rtmp-${Date.now()}` };
    })();
    this.sessions.set(streamPath, { pending });
    try {
      const resolved = await pending;
      this.sessions.set(streamPath, resolved);
      log.info({ id, arn: resolved.channel.arn }, 'pre-publish OK');
    } catch (err) {
      log.warn({ id, err: err.message }, 'reject');
      this.sessions.delete(streamPath);
      this._reject(id);
    }
  }

  _reject(sessionId) {
    try {
      const session = this.nms.getSession(sessionId);
      if (session) session.reject();
    } catch (_) {}
  }

  async _onPostPublish(id, streamPath) {
    let ctx = this.sessions.get(streamPath);
    // If prePublish is still resolving, wait for it.
    if (ctx && ctx.pending) {
      try {
        ctx = await ctx.pending;
        this.sessions.set(streamPath, ctx);
      } catch {
        return;
      }
    }
    if (!ctx) { log.warn({ streamPath }, 'post-publish: no session'); return; }
    const { channel, participantId } = ctx;
    const arn = channel.arn;

    try {
      log.info({ arn }, 'post-publish step 1: ensure room');
      // Ensure channel-as-room exists with a participant entry (mirror WHIP).
      let room = this.roomManager.getRoom(arn) || await this.roomManager.createRoom({ roomId: arn });
      if (!room.participants.has(participantId)) {
        room.participants.set(participantId, {
          id: participantId,
          transports: new Map(),
          producers: new Map(),
          consumers: new Map(),
          metadata: { isPiped: false, source: 'rtmp' }
        });
      }

      log.info('post-publish step 2: create video producer');
      const video = await this._createPlainProducer({
        kind: 'video',
        mimeType: 'video/VP8',
        clockRate: 90000,
        payloadType: VIDEO_PT,
        ssrc: VIDEO_SSRC,
        roomId: arn,
        participantId
      });
      log.info('post-publish step 3: create audio producer');
      const audio = await this._createPlainProducer({
        kind: 'audio',
        mimeType: 'audio/opus',
        clockRate: 48000,
        channels: 2,
        payloadType: AUDIO_PT,
        ssrc: AUDIO_SSRC,
        roomId: arn,
        participantId
      });

      log.info('post-publish step 4: spawn ffmpeg bridge');
      const ffmpeg = this._spawnFfmpeg({
        streamKey: streamPath.split('/').pop(),
        videoPort: video.rtpPort,
        audioPort: audio.rtpPort
      });

      ctx.transports = [video.transport, audio.transport];
      ctx.producers = [video.producer, audio.producer];
      ctx.ffmpeg = ffmpeg;

      if (this.meshPipeManager) {
        for (const producer of ctx.producers) {
          this.meshPipeManager.fanOutProducer({ producer, roomId: arn, participantId })
            .catch(err => log.error({ err: err.message }, 'fan-out failed'));
        }
      }

      log.info({ id, arn, videoProducerId: video.producer.id, audioProducerId: audio.producer.id }, 'post-publish OK');
    } catch (err) {
      log.error({ id, err: err.message }, 'post-publish failed');
      this._teardown(streamPath, 'post-publish error');
    }
  }

  async _createPlainProducer({ kind, mimeType, clockRate, channels, payloadType, ssrc, roomId, participantId }) {
    const transport = await this.router.createPlainTransport({
      listenInfo: {
        protocol: 'udp',
        ip: '0.0.0.0',
        announcedAddress: this.announcedIp
      },
      rtcpMux: true,
      comedia: true
    });

    const codec = { mimeType, payloadType, clockRate };
    if (channels) codec.channels = channels;

    const producer = await transport.produce({
      kind,
      rtpParameters: {
        codecs: [codec],
        encodings: [{ ssrc }]
      }
    });

    // Track in TransportManager so /api/channels/:arn/producers etc. see it.
    this.transportManager.transports.set(transport.id, {
      transport, type: 'plain-rtmp', createdAt: new Date(), roomId, participantId
    });
    if (!transport.appData) transport.appData = {};
    if (!transport.appData.producers) transport.appData.producers = new Map();
    transport.appData.producers.set(producer.id, producer);

    // Register on the room participant so channel-scoped /producers lists it.
    this.roomManager.getRoom(roomId).participants.get(participantId).producers.set(producer.id, {
      id: producer.id, kind, isPiped: false
    });

    return { transport, producer, rtpPort: transport.tuple.localPort };
  }

  _spawnFfmpeg({ streamKey, videoPort, audioPort }) {
    const args = [
      '-hide_banner', '-loglevel', 'warning',
      '-i', `rtmp://127.0.0.1:${this.port}/live/${streamKey}`,
      '-map', '0:v:0',
        '-c:v', 'libvpx', '-b:v', '1500k', '-deadline', 'realtime', '-cpu-used', '4',
        '-ssrc', String(VIDEO_SSRC), '-payload_type', String(VIDEO_PT),
        '-f', 'rtp', `rtp://127.0.0.1:${videoPort}?rtcpport=${videoPort}`,
      '-map', '0:a:0',
        '-c:a', 'libopus', '-b:a', '64k', '-ar', '48000', '-ac', '2',
        '-ssrc', String(AUDIO_SSRC), '-payload_type', String(AUDIO_PT),
        '-f', 'rtp', `rtp://127.0.0.1:${audioPort}?rtcpport=${audioPort}`
    ];

    const ff = spawn('ffmpeg', args, { stdio: ['ignore', 'pipe', 'pipe'] });
    ff.stderr.on('data', d => {
      const line = d.toString().trim();
      if (line) log.debug({ streamKey, output: line }, 'ffmpeg output');
    });
    ff.on('exit', (code, signal) => {
      log.info({ streamKey, code, signal }, 'ffmpeg exit');
    });
    return ff;
  }

  _onDonePublish(id, streamPath) {
    this._teardown(streamPath, 'donePublish');
  }

  _teardown(streamPath, reason) {
    const ctx = this.sessions.get(streamPath);
    if (!ctx) return;
    this.sessions.delete(streamPath);
    log.info({ streamPath, reason }, 'teardown');

    if (ctx.ffmpeg && !ctx.ffmpeg.killed) {
      try { ctx.ffmpeg.kill('SIGTERM'); } catch (_) {}
    }
    for (const producer of ctx.producers || []) {
      try { producer.close(); } catch (_) {}
    }
    for (const transport of ctx.transports || []) {
      try {
        this.transportManager.transports.delete(transport.id);
        transport.close();
      } catch (_) {}
    }
    if (ctx.channel && ctx.participantId) {
      const room = this.roomManager.getRoom(ctx.channel.arn);
      if (room) room.participants.delete(ctx.participantId);
    }
  }
}

module.exports = RtmpIngestServer;
